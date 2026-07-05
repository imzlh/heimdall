import type { Usage } from "../types/stats.ts"
import type { SseEvent } from "./sse.ts"
import type { StreamConverter } from "../core/convert/stream.ts"
import type { RelayCallbacks } from "./pump.ts"
import { STREAM_IDLE_TIMEOUT_MS } from "../config/constants.ts"
import { SseParser } from "./sse.ts"
import { extractUsageFromPayload, mergeUsage } from "./usage.ts"
import { readWithIdle } from "./pump.ts"

/**
 * Cross-protocol streaming relay.
 *
 * Counterpart to `relayWithUsage` (which forwards bytes verbatim for same-
 * protocol passthrough). Here we PARSE the upstream SSE stream, feed each event
 * to a stateful `StreamConverter` that emits client-protocol frames, and sniff
 * token usage from the upstream events along the way. On end we flush the
 * parser's residual frame (tail-frame fix) and the converter's closing frames.
 */

function safeJson(data: string): unknown {
	const trimmed = data.trim()
	if (!trimmed || trimmed === "[DONE]") return undefined
	try {
		return JSON.parse(trimmed)
	} catch {
		return undefined
	}
}

export function convertStream(
	upstream: ReadableStream<Uint8Array>,
	converter: StreamConverter,
	callbacks: RelayCallbacks,
	idleMs = STREAM_IDLE_TIMEOUT_MS,
): ReadableStream<Uint8Array> {
	const reader = upstream.getReader()
	const decoder = new TextDecoder()
	const encoder = new TextEncoder()
	const parser = new SseParser()
	let usage: Usage | undefined
	let finalized = false

	const sniff = (ev: SseEvent): void => {
		const found = extractUsageFromPayload(safeJson(ev.data))
		if (found) usage = mergeUsage(usage, found)
	}

	const emit = (controller: ReadableStreamDefaultController<Uint8Array>, ev: SseEvent): void => {
		sniff(ev)
		for (const frame of converter.transform(ev)) controller.enqueue(encoder.encode(frame))
	}

	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				const { value, done } = await readWithIdle(reader, idleMs)
				if (done) {
					const tail = decoder.decode()
					if (tail) for (const ev of parser.push(tail)) emit(controller, ev)
					const residual = parser.flush() // tail-frame fix
					if (residual) emit(controller, residual)
					for (const frame of converter.flush()) controller.enqueue(encoder.encode(frame))
					if (!finalized) {
						finalized = true
						await callbacks.onComplete(usage)
					}
					controller.close()
					return
				}
				for (const ev of parser.push(decoder.decode(value, { stream: true }))) {
					emit(controller, ev)
				}
			} catch (err) {
				if (!finalized) finalized = true
				callbacks.onError?.(err)
				try {
					controller.error(err)
				} catch {
					// already errored
				}
				try {
					await reader.cancel()
				} catch {
					// ignore
				}
			}
		},
		async cancel() {
			try {
				await reader.cancel()
			} catch {
				// ignore
			}
		},
	})
}
