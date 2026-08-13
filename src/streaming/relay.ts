/**
 * The one stream-relay driver.
 *
 * `driveRelay` owns everything a relay does that is not protocol-specific: the
 * upstream reader and its single memoised cancellation, the idle guard, the
 * pending output queue and its backpressure, abort/cancel wiring, the zero-data
 * and truncation guards, and the one `finalize` that picks a terminal reason and
 * reports usage exactly once. A `RelayStrategy` owns only framing, emission and
 * usage sniffing.
 *
 * It does NOT decide which strategy a request gets: `pump.ts` holds the public
 * passthrough entry points and `convert.ts` the cross-protocol one.
 */
import type { Usage } from "../types/stats.ts"
import { MAX_SSE_FRAME_CHARS, STREAM_CANCEL_TIMEOUT_MS } from "../config/constants.ts"
import {
	encodeSseFrame,
	type SseEvent,
	SseParser,
	StreamEventParser,
	type StreamFraming,
} from "./sse.ts"
import { SseUsageTracker } from "./usage.ts"

export interface RelayCallbacks {
	/** Called exactly once for every terminal path with final usage. */
	onComplete: (usage: Usage | undefined, reason: RelayEndReason) => void | Promise<void>
	/** Called when the upstream relay errors or times out. */
	onError?: (err: unknown) => void
}

export type RelayEndReason = "complete" | "error" | "cancel"

/** Cancel an upstream reader without allowing a broken source to stall teardown. */
export async function cancelReader<T>(
	reader: ReadableStreamDefaultReader<T>,
	reason?: unknown,
	timeoutMs = STREAM_CANCEL_TIMEOUT_MS,
): Promise<void> {
	if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
		throw new RangeError("cancellation timeout must be non-negative")
	}
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		let cancellation: Promise<void>
		try {
			cancellation = Promise.resolve(reader.cancel(reason)).then(() => undefined).catch(() =>
				undefined
			)
		} catch {
			return
		}
		await Promise.race([
			cancellation,
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, timeoutMs)
			}),
		])
	} finally {
		if (timer) clearTimeout(timer)
	}
}

function reportError(callback: RelayCallbacks["onError"], err: unknown): void {
	try {
		callback?.(err)
	} catch {
		// Observability callbacks must never alter stream delivery.
	}
}

export async function readWithIdle<T>(
	reader: ReadableStreamDefaultReader<T>,
	idleMs: number,
): Promise<ReadableStreamReadResult<T>> {
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		return await Promise.race([
			reader.read(),
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error(`stream idle timeout after ${idleMs}ms`)),
					idleMs,
				)
			}),
		])
	} finally {
		if (timer) clearTimeout(timer)
	}
}

/**
 * Bound both the gap between reads and the time spent assembling one logical
 * event. A source that drips one byte before every per-read timeout must not be
 * able to hold an incomplete SSE frame forever. The clock is paused while the
 * relay drains output under client backpressure and reset only on framing
 * progress.
 */
export class StreamIdleGuard {
	private startedAt: number | undefined

	constructor(private readonly idleMs: number) {
		if (!Number.isFinite(idleMs) || idleMs <= 0) {
			throw new RangeError("stream idle timeout must be positive")
		}
	}

	progress(): void {
		this.startedAt = undefined
	}

	async read<T>(reader: ReadableStreamDefaultReader<T>): Promise<ReadableStreamReadResult<T>> {
		const now = performance.now()
		this.startedAt ??= now
		const remaining = this.idleMs - (now - this.startedAt)
		if (remaining <= 0) {
			throw new Error(`stream idle timeout after ${this.idleMs}ms`)
		}
		return await readWithIdle(reader, Math.max(1, Math.ceil(remaining)))
	}
}

/**
 * The protocol-specific half of a relay.
 *
 * A strategy decides three things and nothing else: how the byte stream splits
 * into logical units (`ingest` + `next` + `finishInput`), what each unit says
 * about usage and terminal state (`observe`, read back through the sniffing
 * state below), and which bytes the client receives for it (`emit`). Reads,
 * cancellation, idle bounding, backpressure, the end-of-stream guards and the
 * terminal-reason precedence all belong to `driveRelay`.
 *
 * `flushOutput` and `sawOutput` exist for the cross-protocol converter
 * strategy: it owes the client closing frames after the last input unit, and it
 * can legitimately consume input events that produce no output frame at all,
 * which is its own kind of failed response. The two passthrough strategies have
 * neither concern — they emit exactly what they observe — so they return `[]`
 * and `true`.
 */
export interface RelayStrategy<TUnit> {
	/** Accept one transport chunk. Completed units are drained with `next`. */
	ingest(chunk: Uint8Array): void
	/** Take the next complete unit, or `undefined` while more input is needed. */
	next(): TUnit | undefined
	/**
	 * Drop buffered input that has not been observed yet. Called once a logical
	 * terminal is seen: bytes after the first terminal frame belong to no logical
	 * response, even if a broken upstream bundled them into the same chunk.
	 */
	discardPending(): void
	/**
	 * Close the input side and return whatever the residual buffer still holds.
	 * This is the tail-frame fix: an upstream that omits the blank line after its
	 * last frame still carries final usage or an error event in it.
	 */
	finishInput(): TUnit[]
	/** Sniff usage and terminal state off one unit. May record a protocol error. */
	observe(unit: TUnit): void
	/** The frames the client receives for one unit; `[]` emits nothing. */
	emit(unit: TUnit): Uint8Array[]
	/** Closing frames owed to the client once no unit will follow. */
	flushOutput(): Uint8Array[]
	/**
	 * Flush the sniffing parser once no more units will be observed. Idempotent:
	 * every terminal path calls it, so no path has to know whether another
	 * already did.
	 */
	finishObserve(): void
	/** True when the last `ingest` advanced framing without completing a unit. */
	readonly framingProgress: boolean
	readonly terminal: Exclude<RelayEndReason, "cancel"> | undefined
	readonly providerError: unknown
	readonly protocolError: unknown
	readonly usage: Usage | undefined
	/** At least one unit carried content; the terminal sentinel is framing, not content. */
	readonly sawData: boolean
	/** At least one output frame was produced for the client. */
	readonly sawOutput: boolean
	readonly sawChatChunk: boolean
	readonly sawCompletionSignal: boolean
}

export function driveRelay<T>(
	upstream: ReadableStream<Uint8Array>,
	strategy: RelayStrategy<T>,
	callbacks: RelayCallbacks,
	idleMs: number,
	signal?: AbortSignal,
): ReadableStream<Uint8Array> {
	const reader = upstream.getReader()
	const idleGuard = new StreamIdleGuard(idleMs)
	let finalized = false
	let closed = false
	let upstreamDone = false
	let inputFinished = false
	let outputFlushed = false
	const pendingFrames: Uint8Array[] = []
	let pendingFrameIndex = 0
	let terminalPending: Exclude<RelayEndReason, "cancel"> | undefined
	let terminalCancellation: Promise<void> | undefined
	let upstreamCancellation: Promise<void> | undefined
	let providerErrorReported = false
	let streamFailureReported = false
	let disposeAbort = () => {}
	let abortTask: Promise<void> | undefined
	const cancelUpstream = (reason?: unknown): Promise<void> =>
		upstreamCancellation ??= cancelReader(reader, reason)

	const reportProviderError = () => {
		if (!strategy.providerError || providerErrorReported) return
		providerErrorReported = true
		reportError(callbacks.onError, strategy.providerError)
	}
	const reportStreamFailure = (err: unknown) => {
		if (streamFailureReported) return
		streamFailureReported = true
		reportError(callbacks.onError, err)
	}
	const queue = (frames: Uint8Array[]) => {
		for (const frame of frames) pendingFrames.push(frame)
	}
	const stopAtTerminal = () => {
		if (terminalPending || !strategy.terminal) return
		terminalPending = strategy.terminal
		// Input after the first terminal unit belongs to no logical response, even if
		// a broken upstream bundled it into the same transport chunk.
		strategy.discardPending()
		// A logical terminal is authoritative even when a broken upstream leaves its
		// HTTP body open. Start cancellation immediately, but keep the terminal frame
		// queued so the client observes a complete protocol sequence.
		terminalCancellation ??= cancelUpstream(
			strategy.providerError ?? new Error("provider stream reached its terminal event"),
		)
	}
	/** Observe and emit the next complete unit; false when input is needed. */
	const advance = (): boolean => {
		const unit = strategy.next()
		if (unit === undefined) return false
		strategy.observe(unit)
		if (strategy.protocolError) throw strategy.protocolError
		queue(strategy.emit(unit))
		stopAtTerminal()
		return true
	}
	const finishInput = () => {
		if (inputFinished) return
		inputFinished = true
		const tail: T[] = []
		for (const unit of strategy.finishInput()) {
			strategy.observe(unit)
			tail.push(unit)
			if (strategy.terminal) break
		}
		// The sniffing parser is flushed before the residual reaches the client: a
		// tail frame carrying a protocol error must not be forwarded at all.
		strategy.finishObserve()
		if (strategy.protocolError) throw strategy.protocolError
		for (const unit of tail) queue(strategy.emit(unit))
		stopAtTerminal()
	}

	const finalize = async (reason: RelayEndReason) => {
		if (finalized) return
		finalized = true
		disposeAbort()
		try {
			// On cancellation/read failure the input tail has not passed through the
			// normal EOF path, but it may still contain final usage or an error event.
			// Undelivered units count too: the provider generated and charged for those
			// tokens whether or not the client stayed to read them.
			if (!inputFinished) {
				inputFinished = true
				while (!terminalPending && strategy.protocolError === undefined) {
					const unit = strategy.next()
					if (unit === undefined) break
					strategy.observe(unit)
					if (strategy.terminal) terminalPending = strategy.terminal
				}
				for (const unit of strategy.finishInput()) {
					if (terminalPending || strategy.protocolError !== undefined) break
					strategy.observe(unit)
					if (strategy.terminal) terminalPending = strategy.terminal
				}
			}
			// `finishInput` may already have flushed the parser; a second flush is
			// harmless and keeps every terminal path self-contained.
			strategy.finishObserve()
		} catch (err) {
			reason = "error"
			reportStreamFailure(err)
		}
		if (strategy.providerError) reason = "error"
		else if (strategy.protocolError) {
			reason = "error"
			reportStreamFailure(strategy.protocolError)
		} else if (strategy.terminal && reason !== "error") {
			// A caller that already decided "error" wins. A `[DONE]` seen earlier in a
			// stream that then produced nothing usable must not relabel the outcome as
			// a clean completion, which would clear the channel's failure count and
			// book a success for a response the client never received.
			reason = strategy.terminal
		}
		reportProviderError()
		try {
			await callbacks.onComplete(strategy.usage, reason)
		} catch (err) {
			reportError(callbacks.onError, err)
		}
	}

	const failAndClose = async (
		controller: ReadableStreamDefaultController<Uint8Array>,
		err: Error,
	): Promise<void> => {
		reportStreamFailure(err)
		await finalize("error")
		closed = true
		controller.close()
	}

	/** Close on a logical terminal, whether or not the upstream body ended. */
	const closeAtTerminal = async (
		controller: ReadableStreamDefaultController<Uint8Array>,
		terminal: Exclude<RelayEndReason, "cancel">,
	): Promise<void> => {
		closed = true
		reportProviderError()
		await (terminalCancellation ?? cancelUpstream(strategy.providerError))
		// A terminal marker with no content before it is not a completed response.
		// This runs before the EOF guards, so without checking here a stream of
		// nothing but `data: [DONE]` was booked as a success — clearing the
		// channel's failure count and keeping it selectable while it served empty
		// replies.
		if (!strategy.sawData) {
			reportStreamFailure(new Error("upstream stream ended without data events"))
			await finalize("error")
		} else {
			await finalize(terminal)
		}
		controller.close()
	}

	/**
	 * Decide the outcome of an upstream that ended without a logical terminal.
	 * Returns true once the relay is finished; false means there is more queued
	 * output (or a converter flush) to hand over first.
	 */
	const finishAtEof = async (
		controller: ReadableStreamDefaultController<Uint8Array>,
	): Promise<boolean> => {
		finishInput()
		if (!strategy.sawData) {
			pendingFrames.length = 0
			pendingFrameIndex = 0
			await failAndClose(controller, new Error("upstream stream ended without data events"))
			return true
		}
		if (pendingFrameIndex < pendingFrames.length || terminalPending) return false
		// A stream that stops with no terminal marker, no finish reason, and no
		// usage was cut off mid-answer. The client receives a truncated response
		// and can tell, because the sentinel is never invented for it; booking
		// that as a success would credit the channel and overstate the success
		// rate for a failed inference.
		//
		// The test is deliberately narrow, because a false positive benches a
		// working channel while a false negative only overstates a success rate.
		// It applies only to a stream whose frames claim to be chat chunks, since
		// that is the contract promising a finish reason; a provider that omits
		// the sentinel still reports one, and one that reports neither still
		// emits usage once generation is done.
		if (strategy.sawChatChunk && !strategy.sawCompletionSignal && !strategy.usage) {
			await failAndClose(controller, new Error("upstream stream ended before completing"))
			return true
		}
		if (!outputFlushed) {
			outputFlushed = true
			queue(strategy.flushOutput())
			return false
		}
		if (!strategy.sawOutput) {
			await failAndClose(controller, new Error("upstream stream produced no convertible events"))
			return true
		}
		await finalize("complete")
		closed = true
		controller.close()
		return true
	}

	const abortRelay = (
		controller: ReadableStreamDefaultController<Uint8Array>,
		reason: unknown,
	): void => {
		if (closed) return
		closed = true
		abortTask ??= (async () => {
			await cancelUpstream(reason)
			await finalize("cancel")
			try {
				controller.error(reason)
			} catch {
				// The downstream may already have cancelled/closed the body.
			}
		})()
	}

	return new ReadableStream<Uint8Array>({
		start(controller) {
			if (!signal) return
			const onAbort = () =>
				abortRelay(
					controller,
					signal.reason ?? new DOMException("Aborted", "AbortError"),
				)
			disposeAbort = () => signal.removeEventListener("abort", onAbort)
			signal.addEventListener("abort", onAbort, { once: true })
			if (signal.aborted) onAbort()
		},
		async pull(controller) {
			try {
				while (!closed) {
					if (pendingFrameIndex < pendingFrames.length) {
						controller.enqueue(pendingFrames[pendingFrameIndex++])
						if (pendingFrameIndex >= pendingFrames.length) {
							pendingFrames.length = 0
							pendingFrameIndex = 0
						}
						// One output frame per pull keeps the queue under the consumer's
						// backpressure instead of bursting a whole input chunk. This is
						// flow control, not formatting.
						return
					}
					if (terminalPending) {
						await closeAtTerminal(controller, terminalPending)
						return
					}
					if (advance()) {
						idleGuard.progress()
						continue
					}
					if (upstreamDone) {
						if (await finishAtEof(controller)) return
						continue
					}
					const { done, value } = await idleGuard.read(reader)
					if (closed) return
					if (done) {
						upstreamDone = true
						continue
					}
					if (value?.byteLength) {
						strategy.ingest(value)
						// Framing that advanced without completing a unit still counts as
						// progress, or a source dripping one byte per read could hold an
						// incomplete frame open forever.
						if (strategy.framingProgress) idleGuard.progress()
					}
				}
			} catch (err) {
				if (closed) return
				closed = true
				reportStreamFailure(err)
				try {
					await cancelUpstream(err)
					await finalize("error")
				} finally {
					controller.error(err)
				}
			}
		},
		async cancel(reason) {
			closed = true
			try {
				await cancelUpstream(reason)
			} finally {
				await finalize(terminalPending ?? "cancel")
			}
		},
	})
}

function appendBytes(left: Uint8Array, right: Uint8Array): Uint8Array<ArrayBuffer> {
	const joined = new Uint8Array(left.byteLength + right.byteLength)
	joined.set(left)
	joined.set(right, left.byteLength)
	return joined
}

/**
 * Return the byte offset immediately after the second SSE line terminator.
 * A CR at the end of a chunk is left pending because the next byte may be its
 * LF partner. Returning an offset instead of decoded text lets the relay keep
 * the original bytes intact while still finding an error-frame boundary.
 */
function sseFrameEnd(bytes: Uint8Array): number {
	for (let i = 0; i < bytes.length; i++) {
		const first = bytes[i]
		let firstLength: number
		if (first === 0x0d) {
			if (i + 1 >= bytes.length) return -1
			firstLength = bytes[i + 1] === 0x0a ? 2 : 1
		} else if (first === 0x0a) {
			firstLength = 1
		} else {
			continue
		}
		const second = i + firstLength
		if (second >= bytes.length) return -1
		if (bytes[second] === 0x0a) return second + 1
		if (bytes[second] === 0x0d) {
			if (second + 1 >= bytes.length) return -1
			return second + (bytes[second + 1] === 0x0a ? 2 : 1)
		}
		// The first line ending terminated a non-empty line; continue scanning
		// after that line rather than treating it as an event boundary.
		i = second - 1
	}
	return -1
}

/**
 * Standard-SSE passthrough: the unit of work is a slice of the original bytes
 * and `emit` hands that exact slice back, so a same-protocol relay is
 * byte-for-byte faithful. Only a decoded copy reaches the usage tracker.
 */
export class RawSseStrategy implements RelayStrategy<Uint8Array> {
	private pendingRaw = new Uint8Array()
	private readonly decoder = new TextDecoder()
	private readonly tracker = new SseUsageTracker()
	/** Byte framing never advances without completing a frame. */
	readonly framingProgress = false
	/** Every observed frame is forwarded, so there is no separate output failure. */
	readonly sawOutput = true

	ingest(chunk: Uint8Array): void {
		this.pendingRaw = appendBytes(this.pendingRaw, chunk)
	}

	next(): Uint8Array | undefined {
		const end = sseFrameEnd(this.pendingRaw)
		if (end < 0) {
			// Match the parser's logical character limit before EOF. Parsing a fresh
			// copy avoids counting CRLF bytes or the first half of a blank delimiter
			// as payload, which previously rejected an exact-limit frame split just
			// before its final newline.
			new SseParser(MAX_SSE_FRAME_CHARS).push(this.decoder.decode(this.pendingRaw))
			return undefined
		}
		const frame = this.pendingRaw.slice(0, end)
		this.pendingRaw = this.pendingRaw.slice(end)
		return frame
	}

	discardPending(): void {
		this.pendingRaw = new Uint8Array()
	}

	finishInput(): Uint8Array[] {
		if (this.pendingRaw.byteLength === 0) return []
		const residual = this.pendingRaw
		this.pendingRaw = new Uint8Array()
		return [residual]
	}

	observe(frame: Uint8Array): void {
		this.tracker.feed(this.decoder.decode(frame))
	}

	emit(frame: Uint8Array): Uint8Array[] {
		return [frame]
	}

	flushOutput(): Uint8Array[] {
		return []
	}

	finishObserve(): void {
		this.tracker.finish()
	}

	get terminal(): Exclude<RelayEndReason, "cancel"> | undefined {
		return this.tracker.terminal
	}
	get providerError(): unknown {
		return this.tracker.providerError
	}
	get protocolError(): unknown {
		return this.tracker.protocolError
	}
	get usage(): Usage | undefined {
		return this.tracker.usage
	}
	get sawData(): boolean {
		return this.tracker.dataEventCount > 0
	}
	get sawChatChunk(): boolean {
		return this.tracker.sawChatChunk
	}
	get sawCompletionSignal(): boolean {
		return this.tracker.sawCompletionSignal
	}
}

/**
 * Non-standard line framings (`sse-single-line`, `ndjson`) parsed into logical
 * events and re-emitted as standard SSE frames. The client protocol is unchanged
 * — only the framing is normalized — so the unit of work is a parsed event and
 * `emit` re-encodes it.
 */
export class FramedStrategy implements RelayStrategy<SseEvent> {
	private readonly decoder = new TextDecoder()
	private readonly encoder = new TextEncoder()
	private readonly parser: StreamEventParser
	private readonly tracker = new SseUsageTracker()
	private readonly pending: SseEvent[] = []
	private pendingIndex = 0
	private inputClosed = false
	private sawFramingProgress = false
	/** Re-encoding is 1:1 with observation, so there is no separate output failure. */
	readonly sawOutput = true

	constructor(private readonly framing: StreamFraming) {
		this.parser = new StreamEventParser(framing)
	}

	ingest(chunk: Uint8Array): void {
		const text = this.decoder.decode(chunk, { stream: true })
		const events = this.parser.push(text)
		// A line ending is framing progress even when it completes no event, so a
		// source dripping bytes cannot hold a frame open forever. NDJSON is excluded:
		// there every line ending completes an event, so a bare newline is not
		// evidence of progress toward one.
		this.sawFramingProgress = this.framing !== "ndjson" && /[\r\n]/.test(text)
		for (const event of events) this.pending.push(event)
	}

	next(): SseEvent | undefined {
		if (this.pendingIndex >= this.pending.length) return undefined
		const event = this.pending[this.pendingIndex++]
		if (this.pendingIndex >= this.pending.length) this.discardPending()
		return event
	}

	discardPending(): void {
		this.pending.length = 0
		this.pendingIndex = 0
	}

	finishInput(): SseEvent[] {
		if (this.inputClosed) return []
		this.inputClosed = true
		const tail: SseEvent[] = []
		// The final `decode()` flushes a multi-byte character split across the last
		// two transport chunks; without it a UTF-8 sequence at EOF is lost.
		const rest = this.decoder.decode()
		if (rest) {
			for (const event of this.parser.push(rest)) tail.push(event)
		}
		const residual = this.parser.flush()
		if (residual) tail.push(residual)
		return tail
	}

	observe(event: SseEvent): void {
		this.tracker.consumeEvent(event)
	}

	emit(event: SseEvent): Uint8Array[] {
		return [this.encoder.encode(encodeSseFrame(event))]
	}

	flushOutput(): Uint8Array[] {
		return []
	}

	finishObserve(): void {
		// Events are handed to the tracker already parsed, so its own parser holds
		// nothing to flush; `finishInput` owns this strategy's residual frame.
	}

	get framingProgress(): boolean {
		return this.sawFramingProgress
	}
	get terminal(): Exclude<RelayEndReason, "cancel"> | undefined {
		return this.tracker.terminal
	}
	get providerError(): unknown {
		return this.tracker.providerError
	}
	get protocolError(): unknown {
		return this.tracker.protocolError
	}
	get usage(): Usage | undefined {
		return this.tracker.usage
	}
	get sawData(): boolean {
		return this.tracker.dataEventCount > 0
	}
	get sawChatChunk(): boolean {
		return this.tracker.sawChatChunk
	}
	get sawCompletionSignal(): boolean {
		return this.tracker.sawCompletionSignal
	}
}
