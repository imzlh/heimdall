import type { Usage } from "../types/stats.ts"
import {
	MAX_SSE_FRAME_CHARS,
	STREAM_CANCEL_TIMEOUT_MS,
	STREAM_IDLE_TIMEOUT_MS,
} from "../config/constants.ts"
import { encodeSseFrame, SseParser, StreamEventParser, type StreamFraming } from "./sse.ts"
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
 * Relay an upstream SSE byte stream to the client UNCHANGED while sniffing
 * token usage out of the frames. The original bytes are forwarded verbatim;
 * only a decoded copy is fed to the usage tracker. On completion we process the
 * residual buffer (tail-frame fix) before invoking `onComplete`.
 *
 * Use this for same-protocol passthrough. For cross-protocol streaming use
 * `convertStream` (which transforms bytes) instead.
 */
export function relayWithUsage(
	upstream: ReadableStream<Uint8Array>,
	callbacks: RelayCallbacks,
	idleMs = STREAM_IDLE_TIMEOUT_MS,
	signal?: AbortSignal,
): ReadableStream<Uint8Array> {
	const reader = upstream.getReader()
	const idleGuard = new StreamIdleGuard(idleMs)
	const tracker = new SseUsageTracker()
	let finalized = false
	let closed = false
	let upstreamDone = false
	let inputFinished = false
	let pendingRaw = new Uint8Array()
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
		if (!tracker.providerError || providerErrorReported) return
		providerErrorReported = true
		reportError(callbacks.onError, tracker.providerError)
	}
	const reportStreamFailure = (err: unknown) => {
		if (streamFailureReported) return
		streamFailureReported = true
		reportError(callbacks.onError, err)
	}
	const stopAtTerminal = () => {
		if (terminalPending || !tracker.terminal) return
		terminalPending = tracker.terminal
		// A logical terminal is authoritative even when a broken upstream leaves its
		// HTTP body open. Start cancellation immediately, but keep the terminal frame
		// queued so the client observes a complete protocol sequence.
		terminalCancellation ??= cancelUpstream(
			tracker.providerError ?? new Error("provider stream reached its terminal event"),
		)
	}
	const processRaw = () => {
		while (!terminalPending) {
			const end = sseFrameEnd(pendingRaw)
			if (end < 0) {
				// Match the parser's logical character limit before EOF. Parsing a fresh
				// copy avoids counting CRLF bytes or the first half of a blank delimiter
				// as payload, which previously rejected an exact-limit frame split just
				// before its final newline.
				new SseParser(MAX_SSE_FRAME_CHARS).push(new TextDecoder().decode(pendingRaw))
				return
			}
			const frame = pendingRaw.slice(0, end)
			pendingRaw = pendingRaw.slice(end)
			tracker.feed(new TextDecoder().decode(frame))
			if (tracker.protocolError) throw tracker.protocolError
			pendingFrames.push(frame)
			idleGuard.progress()
			stopAtTerminal()
		}
		// Bytes after the first terminal frame belong to no logical response.
		pendingRaw = new Uint8Array()
	}
	const finishInput = () => {
		if (inputFinished) return
		inputFinished = true
		if (pendingRaw.byteLength > 0) {
			const residual = pendingRaw
			pendingRaw = new Uint8Array()
			tracker.feed(new TextDecoder().decode(residual))
			tracker.finish()
			if (tracker.protocolError) throw tracker.protocolError
			pendingFrames.push(residual)
			stopAtTerminal()
		} else {
			tracker.finish()
			if (tracker.protocolError) throw tracker.protocolError
			stopAtTerminal()
		}
	}

	const finalize = async (reason: RelayEndReason) => {
		if (finalized) return
		finalized = true
		disposeAbort()
		try {
			// On cancellation/read failure the raw tail has not passed through the
			// normal EOF path, but it may still contain final usage or an error event.
			if (!inputFinished) {
				inputFinished = true
				if (pendingRaw.byteLength > 0) {
					tracker.feed(new TextDecoder().decode(pendingRaw))
					pendingRaw = new Uint8Array()
				}
			}
			// `finishInput` may already have flushed the parser; a second flush is
			// harmless and keeps every terminal path self-contained.
			tracker.finish()
		} catch (err) {
			reason = "error"
			reportStreamFailure(err)
		}
		if (tracker.providerError) reason = "error"
		else if (tracker.protocolError) {
			reason = "error"
			reportStreamFailure(tracker.protocolError)
		} else if (tracker.terminal && reason !== "error") {
			// A caller that already decided "error" wins. A `[DONE]` seen earlier in a
			// stream that then produced nothing usable must not relabel the outcome as
			// a clean completion, which would clear the channel's failure count and
			// book a success for a response the client never received.
			reason = tracker.terminal
		}
		reportProviderError()
		try {
			await callbacks.onComplete(tracker.usage, reason)
		} catch (err) {
			reportError(callbacks.onError, err)
		}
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
						return
					}
					if (terminalPending) {
						closed = true
						reportProviderError()
						await (terminalCancellation ?? cancelUpstream(tracker.providerError))
						// A terminal marker with no content before it is not a completed
						// response. This branch runs before the EOF guard below, so without
						// checking here a stream of nothing but `data: [DONE]` was booked as
						// a success — clearing the channel's failure count and keeping it
						// selectable while it served empty replies.
						if (tracker.dataEventCount === 0) {
							reportStreamFailure(
								new Error("upstream stream ended without data events"),
							)
							await finalize("error")
						} else {
							await finalize(terminalPending)
						}
						controller.close()
						return
					}
					if (upstreamDone) {
						finishInput()
						if (tracker.dataEventCount === 0) {
							pendingFrames.length = 0
							pendingFrameIndex = 0
							const err = new Error("upstream stream ended without data events")
							reportStreamFailure(err)
							await finalize("error")
							closed = true
							controller.close()
							return
						}
						if (pendingFrameIndex < pendingFrames.length || terminalPending) continue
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
						if (
							tracker.sawChatChunk && !tracker.sawCompletionSignal && !tracker.usage
						) {
							reportStreamFailure(
								new Error("upstream stream ended before completing"),
							)
							await finalize("error")
							closed = true
							controller.close()
							return
						}
						await finalize("complete")
						closed = true
						controller.close()
						return
					}
					const { done, value } = await idleGuard.read(reader)
					if (closed) return
					if (done) {
						upstreamDone = true
						continue
					}
					if (value?.byteLength) {
						pendingRaw = appendBytes(pendingRaw, value)
						processRaw()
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

/**
 * Relay a stream with an explicitly selected framing. Standard SSE is kept
 * byte-for-byte compatible by delegating to `relayWithUsage`; non-standard
 * line framings are parsed and emitted as normalized SSE frames.
 */
export function relayFramedWithUsage(
	upstream: ReadableStream<Uint8Array>,
	callbacks: RelayCallbacks,
	framing: StreamFraming,
	idleMs = STREAM_IDLE_TIMEOUT_MS,
	signal?: AbortSignal,
): ReadableStream<Uint8Array> {
	if (framing === "sse") return relayWithUsage(upstream, callbacks, idleMs, signal)

	const reader = upstream.getReader()
	const idleGuard = new StreamIdleGuard(idleMs)
	const decoder = new TextDecoder()
	const encoder = new TextEncoder()
	const parser = new StreamEventParser(framing)
	const tracker = new SseUsageTracker()
	let finalized = false
	let closed = false
	let providerErrorReported = false
	let streamFailureReported = false
	let parserFinished = false
	let pendingIndex = 0
	const pendingEvents: ReturnType<StreamEventParser["push"]> = []
	let disposeAbort = () => {}
	let abortTask: Promise<void> | undefined
	let upstreamCancellation: Promise<void> | undefined
	const cancelUpstream = (reason?: unknown): Promise<void> =>
		upstreamCancellation ??= cancelReader(reader, reason)

	const reportProviderError = () => {
		if (!tracker.providerError || providerErrorReported) return
		providerErrorReported = true
		reportError(callbacks.onError, tracker.providerError)
	}
	const reportStreamFailure = (err: unknown) => {
		if (streamFailureReported) return
		streamFailureReported = true
		reportError(callbacks.onError, err)
	}
	const queue = (events: ReturnType<StreamEventParser["push"]>) => {
		for (const event of events) pendingEvents.push(event)
	}
	const takePending = () => {
		const event = pendingEvents[pendingIndex++]
		if (pendingIndex >= pendingEvents.length) {
			pendingEvents.length = 0
			pendingIndex = 0
		}
		return event
	}
	const finishParser = (): void => {
		if (parserFinished) return
		parserFinished = true
		const tail = decoder.decode()
		if (tail) {
			const events = parser.push(tail)
			if (events.length > 0) idleGuard.progress()
			queue(events)
		}
		const residual = parser.flush()
		if (residual) pendingEvents.push(residual)
	}

	const finalize = async (reason: RelayEndReason) => {
		if (finalized) return
		finalized = true
		disposeAbort()
		if (reason === "cancel") {
			try {
				while (
					pendingIndex < pendingEvents.length && !tracker.terminal &&
					!tracker.protocolError
				) {
					tracker.consumeEvent(takePending())
				}
				if (!tracker.terminal && !tracker.protocolError) {
					finishParser()
					while (
						pendingIndex < pendingEvents.length && !tracker.terminal &&
						!tracker.protocolError
					) {
						tracker.consumeEvent(takePending())
					}
				}
			} catch (err) {
				reportStreamFailure(err)
				reason = "error"
			}
		}
		if (tracker.providerError) reason = "error"
		else if (tracker.protocolError) {
			reason = "error"
			reportStreamFailure(tracker.protocolError)
		} else if (tracker.terminal && reason !== "error") {
			// A caller that already decided "error" wins. A `[DONE]` seen earlier in a
			// stream that then produced nothing usable must not relabel the outcome as
			// a clean completion, which would clear the channel's failure count and
			// book a success for a response the client never received.
			reason = tracker.terminal
		}
		reportProviderError()
		try {
			await callbacks.onComplete(tracker.usage, reason)
		} catch (err) {
			reportError(callbacks.onError, err)
		}
	}

	const stopOnTerminal = async (
		controller: ReadableStreamDefaultController<Uint8Array>,
	): Promise<boolean> => {
		if (!tracker.terminal) return false
		closed = true
		reportProviderError()
		// Discard already-parsed events after the first terminal marker.
		pendingEvents.length = 0
		pendingIndex = 0
		await cancelUpstream(
			tracker.providerError ?? new Error("provider stream reached its terminal event"),
		)
		await finalize(tracker.terminal)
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
					if (pendingIndex < pendingEvents.length) {
						const event = takePending()
						tracker.consumeEvent(event)
						if (tracker.protocolError) throw tracker.protocolError
						controller.enqueue(encoder.encode(encodeSseFrame(event)))
						if (await stopOnTerminal(controller)) return
						// One normalized frame per pull keeps the output queue under the
						// consumer's backpressure instead of bursting a whole input chunk.
						return
					}
					if (parserFinished) {
						if (tracker.dataEventCount === 0) {
							const err = new Error("upstream stream ended without data events")
							reportStreamFailure(err)
							await finalize("error")
							closed = true
							controller.close()
							return
						}
						// Same reasoning as the passthrough relay: no terminal marker, no finish
						// reason, and no usage means the answer was truncated rather than that
						// the provider simply omits the sentinel.
						if (
							tracker.sawChatChunk && !tracker.sawCompletionSignal && !tracker.usage
						) {
							reportStreamFailure(
								new Error("upstream stream ended before completing"),
							)
							await finalize("error")
							closed = true
							controller.close()
							return
						}
						await finalize("complete")
						closed = true
						controller.close()
						return
					}
					const { done, value } = await idleGuard.read(reader)
					if (closed) return
					if (done) {
						finishParser()
						continue
					}
					if (value?.byteLength) {
						const text = decoder.decode(value, { stream: true })
						const events = parser.push(text)
						if (events.length > 0 || (framing !== "ndjson" && /[\r\n]/.test(text))) {
							idleGuard.progress()
						}
						queue(events)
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
				await finalize("cancel")
			}
		},
	})
}
