/**
 * Wire vocabulary for streamed upstream responses.
 *
 * These names describe the bytes on the wire, not the machinery that reads
 * them, and both layers that handle a stream speak in them: the conversion
 * layer in `core/convert/` and the parser/relay layer in `streaming/`.
 *
 * Declared next to the parser, they made every converter import
 * `streaming/sse.ts` while `streaming/` imports those same converters back — so
 * the two directories depended on each other for nothing more than a pair of
 * type names. Keeping them here is what stops that: `types/` imports nothing,
 * so either layer can name the shapes without reaching for the other.
 *
 * `streaming/sse.ts` re-exports `SseEvent` and `StreamFraming`, so code already
 * working with the parser keeps importing them from there; `StreamConverter` is
 * re-exported by `core/convert/types.ts` for the same reason.
 */

/** The byte-stream framing used by a streaming upstream. */
export type StreamFraming = "sse" | "sse-single-line" | "ndjson"

export interface SseEvent {
	event?: string
	data: string
	id?: string
}

/**
 * The contract every streaming converter implements: consume parsed upstream
 * SSE events, emit already-encoded client SSE frames.
 *
 * Declared here rather than beside the implementations in `stream.ts`, because
 * `responses.ts` implements it too and `stream.ts` constructs that
 * implementation — with the interface owned by one of its own implementors, the
 * two files had to import each other. `stream.ts` re-exports it for callers
 * that reach for the converters and their contract together.
 *
 * It sits in `types/` for the same reason `SseEvent` does. Owned by
 * `core/convert/`, it was the last type name pulling `streaming/convert.ts` into
 * `core/` while `core/convert/` reaches into `streaming/sse.ts` for the encoders
 * — a directory cycle for one interface. `core/convert/types.ts` re-exports it,
 * so `core/convert/index.ts`'s public surface is unchanged.
 */
export interface StreamConverter {
	/** Transform one upstream SSE event into zero or more client SSE frames. */
	transform(event: SseEvent): string[]
	/** Emit any closing frames if the upstream ended without a terminal event. */
	flush(): string[]
}
