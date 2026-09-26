/**
 * Worker entry point for page extraction.
 *
 * This file exists so `readable-markdown.ts` never runs on the main thread. It
 * is deliberately the thinnest possible shell: receive markup, return Markdown,
 * hold no state between requests beyond what the module graph itself caches.
 *
 * Two constraints on anything added here:
 *
 * 1. **No gateway imports.** The host spawns this with every permission denied,
 *    so a transitive import that reads a file, an environment variable or the
 *    network fails at startup — and it fails as a cold start on somebody's tool
 *    call, not in a test. `readable-markdown.ts` and its two libraries do no I/O,
 *    which is what makes zero permissions viable.
 * 2. **Never throw out of the handler.** A throw here becomes an `error` event on
 *    the host with no correlation id, so the host cannot tell which request died
 *    and the caller waits for its deadline instead. Failures are replied, not
 *    raised.
 *
 * The id is echoed on every reply because the host matches responses to pending
 * requests by it. A reply with no id, or an unknown one, is a bug that would
 * otherwise present as a request that hangs until the deadline.
 */

import { htmlToReadableMarkdown } from "./readable-markdown.ts"

/** A request from the host: markup to extract, with the id to answer under. */
export interface ExtractRequest {
	id: number
	html: string
	maxChars: number
	/** Base for resolving relative links. Grants no network access. */
	pageUrl?: string
}

/** A reply to the host. `ok: false` is a refusal, not a crash. */
export type ExtractReply =
	| {
		id: number
		ok: true
		title?: string
		text: string
		truncated: boolean
		method: string
		/** Time inside extraction, so the host can log a slow page. */
		elapsedMs: number
	}
	| { id: number; ok: false; note: string }

/** Signals the module graph is loaded and the WASM parser is initialised. */
export interface ExtractReady {
	ready: true
}

function reply(message: ExtractReply): void {
	;(self as unknown as { postMessage(value: unknown): void }).postMessage(message)
}

self.onmessage = (event: MessageEvent) => {
	const request = event.data as ExtractRequest | undefined
	const id = typeof request?.id === "number" ? request.id : -1
	if (!request || id < 0 || typeof request.html !== "string") {
		reply({ id, ok: false, note: "malformed extract request" })
		return
	}
	const started = performance.now()
	try {
		const page = htmlToReadableMarkdown(request.html, request.maxChars, request.pageUrl)
		reply({
			id,
			ok: true,
			...(page.title ? { title: page.title } : {}),
			text: page.text,
			truncated: page.truncated,
			method: page.method,
			elapsedMs: Math.round(performance.now() - started),
		})
	} catch (error) {
		// `htmlToReadableMarkdown` is documented not to throw. If it ever does, the
		// host must still get an answer it can turn into a tool failure.
		reply({
			id,
			ok: false,
			note: error instanceof Error
				? error.message.slice(0, 200)
				: String(error).slice(0, 200),
		})
	}
} // Sent once the graph is evaluated. The host waits for this before its first
 // request so a cold start is not mistaken for a slow page.
;(self as unknown as { postMessage(value: unknown): void }).postMessage({ ready: true })
