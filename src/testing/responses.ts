/**
 * Upstream response bodies for unit tests.
 *
 * The framing is the part worth centralizing. A stream response is only treated
 * as a stream if its `content-type` says so — `attempt.ts` decides between
 * relaying and buffering on that header alone — and an SSE body only parses if
 * every frame ends with a blank line. Both are easy to get subtly wrong inline:
 * a missing `\n\n` on the last frame, or `application/json` on a body full of
 * `data:` lines, produces a test that exercises the buffered path while reading
 * as a streaming one.
 *
 * Library code only: no `Deno.test` lives here, because `deno task test` runs
 * over `src`.
 */

/** A JSON body with the header that makes the gateway parse it as JSON. */
export function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	})
}

/** A plain-text body, for WAF pages, bare `503 busy`, and other non-JSON replies. */
export function text(body: string, status = 200): Response {
	return new Response(body, { status, headers: { "content-type": "text/plain" } })
}

/**
 * An SSE body carrying `frames` as JSON, terminated by `data: [DONE]`.
 *
 * `[DONE]` is appended because OpenAI-compatible upstreams always send it and the
 * relay uses it to distinguish a finished stream from a connection that died
 * mid-flight. Pass `done: false` to reproduce that truncated case deliberately.
 */
export function sse(frames: readonly unknown[], opts: { done?: boolean } = {}): Response {
	const body = frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") +
		(opts.done === false ? "" : "data: [DONE]\n\n")
	return sseRaw(body)
}

/**
 * An SSE body handed over verbatim.
 *
 * For the malformed cases `sse()` cannot express — unparseable JSON after
 * `data:`, a comment-only keepalive, a frame with no trailing blank line — which
 * are exactly the bodies that must not take down a relay.
 */
export function sseRaw(body: string, status = 200): Response {
	return new Response(body, {
		status,
		headers: { "content-type": "text/event-stream" },
	})
}

/**
 * A newline-delimited JSON stream, the framing some Azure-style upstreams use.
 *
 * Separate from `sse` rather than a flag on it: the media type is what the relay
 * switches on, and the frames carry no `data:` prefix or `[DONE]` terminator.
 */
export function ndjson(lines: readonly unknown[], status = 200): Response {
	const body = lines.map((line) => `${JSON.stringify(line)}\n`).join("")
	return new Response(body, {
		status,
		headers: { "content-type": "application/x-ndjson" },
	})
}
