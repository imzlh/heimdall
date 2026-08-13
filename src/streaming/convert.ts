import {
	type ProviderStreamTerminal,
	type SseEvent,
	StreamEventParser,
	type StreamFraming,
} from "./sse.ts"
import type { StreamConverter } from "../types/sse.ts"
import type { RelayCallbacks } from "./pump.ts"
import { STREAM_IDLE_TIMEOUT_MS } from "../config/constants.ts"
import { SseUsageTracker } from "./usage.ts"
import { cancelReader, StreamIdleGuard } from "./pump.ts"

/**
 * Cross-protocol streaming relay.
 *
 * Counterpart to `relayWithUsage` (which forwards bytes verbatim for same-
 * protocol passthrough). Here we PARSE the upstream SSE stream, feed each event
 * to a stateful `StreamConverter` that emits client-protocol frames, and feed
 * the same events to the `SseUsageTracker` the two passthrough relays use. On
 * end we flush the parser's residual frame (tail-frame fix) and the converter's
 * closing frames.
 *
 * Sharing that tracker is what keeps the terminal verdict identical across the
 * three relays. The hand-rolled copy this file used to carry knew about usage
 * and the terminal marker but not about whether generation had actually
 * finished, so a converted stream cut off mid-answer finalized as `complete`:
 * it cleared the channel's consecutive-failure count and booked a success for a
 * response the client received truncated.
 *
 * Cancellation drains whatever the upstream already sent before reporting, so a
 * client that hangs up mid-stream is billed the same as the passthrough relays
 * would bill it. Conversion changes the wire format, never the token count.
 */

export function convertStream(
	upstream: ReadableStream<Uint8Array>,
	converter: StreamConverter,
	callbacks: RelayCallbacks,
	idleMs = STREAM_IDLE_TIMEOUT_MS,
	framing: StreamFraming = "sse",
	signal?: AbortSignal,
): ReadableStream<Uint8Array> {
	const reader = upstream.getReader()
	const idleGuard = new StreamIdleGuard(idleMs)
	const decoder = new TextDecoder()
	const encoder = new TextEncoder()
	const parser = new StreamEventParser(framing)
	// The tracker's own parser stays unused: bytes are parsed here once, then each
	// event goes to both the converter and the tracker, so the frames the client
	// receives and the frames accounting sees can never diverge.
	const tracker = new SseUsageTracker()
	let finalized = false
	let closed = false
	let parserFinished = false
	let converterFlushed = false
	let sawOutputFrame = false
	let pendingEventIndex = 0
	let pendingFrameIndex = 0
	let terminalPending: ProviderStreamTerminal | undefined
	let cancellation: Promise<void> | undefined
	let upstreamCancellation: Promise<void> | undefined
	let relayErrorReported = false
	let disposeAbort = () => {}
	let abortTask: Promise<void> | undefined
	const pendingEvents: SseEvent[] = []
	const pendingFrames: Uint8Array[] = []
	const cancelUpstream = (reason?: unknown): Promise<void> =>
		upstreamCancellation ??= cancelReader(reader, reason)

	const reportRelayError = (err: unknown): void => {
		if (relayErrorReported) return
		relayErrorReported = true
		try {
			callbacks.onError?.(err)
		} catch {
			// Observability callbacks must never alter stream delivery.
		}
	}

	const queueEvents = (events: SseEvent[]): void => {
		for (const event of events) pendingEvents.push(event)
	}
	const takeEvent = (): SseEvent => {
		const event = pendingEvents[pendingEventIndex++]
		if (pendingEventIndex >= pendingEvents.length) {
			pendingEvents.length = 0
			pendingEventIndex = 0
		}
		return event
	}
	const queueFrames = (frames: string[]): void => {
		for (const frame of frames) {
			sawOutputFrame = true
			pendingFrames.push(encoder.encode(frame))
		}
	}
	const takeFrame = (): Uint8Array => {
		const frame = pendingFrames[pendingFrameIndex++]
		if (pendingFrameIndex >= pendingFrames.length) {
			pendingFrames.length = 0
			pendingFrameIndex = 0
		}
		return frame
	}
	const finishParser = (): void => {
		if (parserFinished) return
		parserFinished = true
		const tail = decoder.decode()
		if (tail) {
			const events = parser.push(tail)
			if (events.length > 0) idleGuard.progress()
			queueEvents(events)
		}
		const residual = parser.flush()
		if (residual) pendingEvents.push(residual)
	}

	const stopAtTerminal = (): void => {
		if (terminalPending || !tracker.terminal) return
		terminalPending = tracker.terminal
		if (tracker.providerError) reportRelayError(tracker.providerError)
		cancellation = cancelUpstream(
			tracker.providerError ?? new Error("provider stream reached its terminal event"),
		)
		// Events after a logical terminal are not part of the response, even if a
		// broken upstream bundled them in the same transport chunk.
		pendingEvents.length = 0
		pendingEventIndex = 0
	}

	const processEvent = (ev: SseEvent): void => {
		tracker.consumeEvent(ev)
		if (tracker.protocolError) throw tracker.protocolError
		queueFrames(converter.transform(ev))
		stopAtTerminal()
	}

	/**
	 * Account for events that were parsed but never handed to a `pull`.
	 *
	 * Output frames are produced one per `pull`, so a client that reads a single
	 * frame and hangs up leaves the rest of the upstream's chunk queued — usage
	 * and terminal markers included. Those tokens were generated and charged by
	 * the provider whether or not the client stayed to read them, so the billing
	 * record has to reflect what arrived rather than what was delivered. The
	 * converter is deliberately not run here: its frames have nowhere to go, and
	 * only usage and the terminal state affect accounting.
	 */
	const drainUndelivered = (): void => {
		while (pendingEventIndex < pendingEvents.length) {
			if (tracker.terminal || tracker.protocolError) return
			tracker.consumeEvent(takeEvent())
		}
	}

	const finalize = async (reason: "complete" | "error" | "cancel") => {
		if (finalized) return
		finalized = true
		disposeAbort()
		if (reason === "cancel") {
			try {
				drainUndelivered()
				if (!tracker.terminal && !tracker.protocolError) {
					// Bytes still buffered in the parser can hold the usage frame when the
					// upstream omitted the trailing blank line of its last event.
					finishParser()
					drainUndelivered()
				}
			} catch (err) {
				reportRelayError(err)
				reason = "error"
			}
		}
		if (tracker.providerError) {
			reason = "error"
			reportRelayError(tracker.providerError)
		} else if (tracker.protocolError) {
			reason = "error"
			reportRelayError(tracker.protocolError)
		} else if (tracker.terminal && reason !== "error") {
			// An already-decided "error" wins. A `[DONE]` parsed earlier in a stream
			// that then produced nothing usable must not relabel the outcome as a clean
			// completion, which would book a success for a response that failed.
			reason = tracker.terminal
		}
		try {
			await callbacks.onComplete(tracker.usage, reason)
		} catch (err) {
			try {
				callbacks.onError?.(err)
			} catch {
				// Observability callbacks must never alter stream delivery.
			}
		}
	}

	const finishTerminal = async (
		controller: ReadableStreamDefaultController<Uint8Array>,
	): Promise<void> => {
		closed = true
		await cancellation
		await finalize(terminalPending ?? "error")
		controller.close()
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
						controller.enqueue(takeFrame())
						if (terminalPending && pendingFrameIndex >= pendingFrames.length) {
							await finishTerminal(controller)
						}
						return
					}
					if (terminalPending) {
						await finishTerminal(controller)
						return
					}
					if (pendingEventIndex < pendingEvents.length) {
						processEvent(takeEvent())
						continue
					}
					if (parserFinished) {
						if (tracker.dataEventCount === 0) {
							const err = new Error("upstream stream ended without data events")
							reportRelayError(err)
							await finalize("error")
							closed = true
							controller.close()
							return
						}
						// Same reasoning as both passthrough relays: no terminal marker, no
						// finish reason and no usage means the answer was cut off mid-generation
						// rather than that the provider simply omits the sentinel. Booking that
						// as a success credited the channel and overstated its success rate for
						// an inference the client received truncated.
						//
						// The test is deliberately narrow, because a false positive benches a
						// working channel while a false negative only overstates a success rate.
						// It applies only to a stream whose frames claim to be chat chunks, since
						// that is the contract promising a finish reason; a provider that omits
						// the sentinel still reports one, and one that reports neither still
						// emits usage once generation is done.
						//
						// Checked BEFORE the converter is flushed, because those closing frames
						// invent the client protocol's terminal marker. Emitting one here would
						// tell the client a truncated answer had finished, where the passthrough
						// relays leave the truncation plainly visible.
						if (tracker.sawChatChunk && !tracker.sawCompletionSignal && !tracker.usage) {
							reportRelayError(new Error("upstream stream ended before completing"))
							await finalize("error")
							closed = true
							controller.close()
							return
						}
						if (!converterFlushed) {
							converterFlushed = true
							queueFrames(converter.flush())
							continue
						}
						if (!sawOutputFrame) {
							const err = new Error("upstream stream produced no convertible events")
							reportRelayError(err)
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
					const { value, done } = await idleGuard.read(reader)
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
						queueEvents(events)
					}
				}
			} catch (err) {
				if (closed) return
				closed = true
				reportRelayError(err)
				await cancelUpstream(err)
				await finalize("error")
				try {
					controller.error(err)
				} catch {
					// already errored
				}
			}
		},
		async cancel(reason) {
			closed = true
			try {
				await (cancellation ?? cancelUpstream(reason))
			} finally {
				// `finalize` decides whether an already-parsed terminal outranks the
				// client's hang-up; this only reports the transport-level fact.
				await finalize("cancel")
			}
		},
	})
}
