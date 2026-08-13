/**
 * Same-protocol streaming relays.
 *
 * Both entry points here are thin: `relay.ts` owns the relay lifecycle (reads,
 * cancellation, idle bounding, backpressure, terminal accounting) and this file
 * only chooses which framing strategy drives it. Cross-protocol streaming lives
 * in `convert.ts`, which drives the same lifecycle with a converting strategy.
 *
 * The shared pieces (`cancelReader`, `readWithIdle`, `StreamIdleGuard`,
 * `RelayCallbacks`, `RelayEndReason`) are re-exported so importers keep a single
 * module to depend on.
 */
import { STREAM_IDLE_TIMEOUT_MS } from "../config/constants.ts"
import type { StreamFraming } from "./sse.ts"
import { driveRelay, FramedStrategy, RawSseStrategy, type RelayCallbacks } from "./relay.ts"

export {
	cancelReader,
	readWithIdle,
	type RelayCallbacks,
	type RelayEndReason,
	StreamIdleGuard,
} from "./relay.ts"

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
	return driveRelay(upstream, new RawSseStrategy(), callbacks, idleMs, signal)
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
	return driveRelay(upstream, new FramedStrategy(framing), callbacks, idleMs, signal)
}
