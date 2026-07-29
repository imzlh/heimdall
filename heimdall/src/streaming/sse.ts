/**
 * Minimal Server-Sent Events codec.
 *
 * Used both to inspect a passthrough stream (for usage) and to drive protocol
 * conversion. The parser is incremental: feed it decoded text chunks and it
 * yields complete events. CRITICALLY, `flush()` returns any residual buffered
 * frame that arrived without a trailing blank line — the legacy code dropped
 * this, losing the final usage frame on some upstreams.
 */

export interface SseEvent {
	event?: string
	data: string
	id?: string
}

function parseBlock(raw: string): SseEvent | null {
	let event: string | undefined
	let id: string | undefined
	const dataLines: string[] = []
	for (const line of raw.split("\n")) {
		if (line === "" || line.startsWith(":")) continue // blank or comment
		const colon = line.indexOf(":")
		const field = colon === -1 ? line : line.slice(0, colon)
		let value = colon === -1 ? "" : line.slice(colon + 1)
		if (value.startsWith(" ")) value = value.slice(1)
		if (field === "data") dataLines.push(value)
		else if (field === "event") event = value
		else if (field === "id") id = value
	}
	if (dataLines.length === 0 && event === undefined) return null
	return { event, id, data: dataLines.join("\n") }
}

export class SseParser {
	private buffer = ""

	/** Feed a decoded text chunk; returns any newly-completed events. */
	push(chunk: string): SseEvent[] {
		this.buffer += chunk.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
		const events: SseEvent[] = []
		let idx: number
		while ((idx = this.buffer.indexOf("\n\n")) !== -1) {
			const raw = this.buffer.slice(0, idx)
			this.buffer = this.buffer.slice(idx + 2)
			const ev = parseBlock(raw)
			if (ev) events.push(ev)
		}
		return events
	}

	/** Return (and clear) any residual buffered frame lacking a trailing blank line. */
	flush(): SseEvent | null {
		const raw = this.buffer
		this.buffer = ""
		if (raw.trim() === "") return null
		return parseBlock(raw)
	}
}

/** Encode an Anthropic-style named SSE event. */
export function encodeSseEvent(event: string, data: unknown): string {
	const payload = typeof data === "string" ? data : JSON.stringify(data)
	let out = `event: ${event}\n`
	for (const line of payload.split("\n")) out += `data: ${line}\n`
	return out + "\n"
}

/** Encode an OpenAI-style unnamed data event. */
export function encodeSseData(data: unknown): string {
	const payload = typeof data === "string" ? data : JSON.stringify(data)
	return `data: ${payload}\n\n`
}

export const SSE_DONE = "data: [DONE]\n\n"
