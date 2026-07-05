import type { Usage } from "../types/stats.ts"
import { STREAM_IDLE_TIMEOUT_MS } from "../config/constants.ts"
import { SseUsageTracker } from "./usage.ts"

export interface RelayCallbacks {
	/** Called exactly once when the stream finishes (or aborts) with final usage. */
	onComplete: (usage: Usage | undefined) => void | Promise<void>
	/** Called when the upstream relay errors or times out. */
	onError?: (err: unknown) => void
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
): ReadableStream<Uint8Array> {
	const reader = upstream.getReader()
	const decoder = new TextDecoder()
	const tracker = new SseUsageTracker()
	let finalized = false
	let closed = false

	const finalize = async () => {
		if (finalized) return
		finalized = true
		const tail = decoder.decode() // flush any partial multibyte sequence
		if (tail) tracker.feed(tail)
		tracker.finish() // FIX: process residual SSE frame for final usage
		await callbacks.onComplete(tracker.usage)
	}

	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				const { done, value } = await readWithIdle(reader, idleMs)
				if (closed) return
				if (done) {
					await finalize()
					closed = true
					controller.close()
					return
				}
				if (value) {
					tracker.feed(decoder.decode(value, { stream: true }))
					controller.enqueue(value)
				}
			} catch (err) {
				if (closed) return
				closed = true
				callbacks.onError?.(err)
				try {
					await finalize()
				} finally {
					controller.error(err)
				}
			}
		},
		async cancel(reason) {
			closed = true
			try {
				await reader.cancel(reason)
			} finally {
				await finalize()
			}
		},
	})
}
