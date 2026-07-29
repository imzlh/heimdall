import { MAX_SSE_FRAME_CHARS } from "../config/constants.ts"

/** The byte-stream framing used by a streaming upstream. */
export type StreamFraming = "sse" | "sse-single-line" | "ndjson"

export interface SseEvent {
	event?: string
	data: string
	id?: string
}

export class ProviderStreamError extends Error {
	constructor(
		readonly providerMessage: string,
		readonly payload: Record<string, unknown>,
	) {
		super(`upstream stream error: ${providerMessage}`)
		this.name = "ProviderStreamError"
	}
}

export class ProviderStreamProtocolError extends Error {
	constructor(message: string) {
		super(`invalid upstream stream event: ${message}`)
		this.name = "ProviderStreamProtocolError"
	}
}

/**
 * Logical terminal state carried by a provider stream.
 *
 * `[DONE]` is the OpenAI chat sentinel. Anthropic and the Responses API carry
 * their terminal state in a typed JSON event instead. Keeping this classifier
 * next to error detection lets all relay variants agree on when an upstream
 * has completed, even if that upstream forgets to close its HTTP body.
 */
export type ProviderStreamTerminal = "complete" | "error"

/** Recognize terminal error frames used by OpenAI- and Anthropic-style streams. */
export function providerErrorFromSseEvent(event: SseEvent): ProviderStreamError | undefined {
	const raw = event.data.trim()
	if (!raw || raw === "[DONE]") return undefined
	let payload: unknown
	try {
		payload = JSON.parse(raw)
	} catch {
		return event.event === "error"
			? new ProviderStreamError("provider returned a malformed error event", {})
			: undefined
	}
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined
	const record = payload as Record<string, unknown>
	const response = record.response && typeof record.response === "object" &&
			!Array.isArray(record.response)
		? record.response as Record<string, unknown>
		: undefined
	const detail = record.error ?? response?.error
	const hasErrorDetail = typeof detail === "string"
		? detail.trim().length > 0
		: !!detail && typeof detail === "object" && !Array.isArray(detail)
	const type = typeof record.type === "string" ? record.type : event.event
	const responseFailed = type === "response.failed" || type === "response.cancelled"
	if (event.event !== "error" && record.type !== "error" && !responseFailed && !hasErrorDetail) {
		return undefined
	}
	const detailRecord = detail && typeof detail === "object" && !Array.isArray(detail)
		? detail as Record<string, unknown>
		: undefined
	const message = typeof detailRecord?.message === "string"
		? detailRecord.message
		: typeof detail === "string"
		? detail
		: typeof record.message === "string"
		? record.message
		: typeof response?.error === "string"
		? response.error
		: "provider reported an error"
	return new ProviderStreamError(message, record)
}

/**
 * Return a provider's terminal marker, if an event carries one.
 * Error is returned before completion so a malformed/failed terminal event
 * cannot be mistaken for a successful close by a relay.
 */
export function providerTerminalFromSseEvent(event: SseEvent): ProviderStreamTerminal | undefined {
	if (providerErrorFromSseEvent(event)) return "error"
	const raw = event.data.trim()
	if (raw === "[DONE]") return "complete"
	if (!raw) return undefined
	let payload: unknown
	try {
		payload = JSON.parse(raw)
	} catch {
		return undefined
	}
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined
	const record = payload as Record<string, unknown>
	const type = typeof record.type === "string" ? record.type : event.event
	switch (type) {
		case "message_stop":
		case "response.completed":
		case "response.incomplete":
			return "complete"
		case "response.failed":
		case "response.cancelled":
			return "error"
		default:
			return undefined
	}
}

/**
 * Validate the JSON envelope shared by the supported OpenAI and Anthropic
 * streaming protocols. Explicit error events have their own tolerant handling
 * so even a malformed provider error can still reach the client as an error.
 */
export function providerProtocolErrorFromSseEvent(
	event: SseEvent,
): ProviderStreamProtocolError | undefined {
	if (providerErrorFromSseEvent(event)) return undefined
	const raw = event.data.trim()
	if (!raw || raw === "[DONE]") return undefined
	let payload: unknown
	try {
		payload = JSON.parse(raw)
	} catch {
		return new ProviderStreamProtocolError("data is not valid JSON")
	}
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
		return new ProviderStreamProtocolError("data must be a JSON object")
	}
	return undefined
}

interface SseField {
	name: string
	value: string
}

function parseField(line: string): SseField {
	const colon = line.indexOf(":")
	const name = colon === -1 ? line : line.slice(0, colon)
	let value = colon === -1 ? "" : line.slice(colon + 1)
	if (value.startsWith(" ")) value = value.slice(1)
	return { name, value }
}

function parseBlock(lines: string[]): SseEvent | null {
	let event: string | undefined
	let id: string | undefined
	const dataLines: string[] = []
	for (const line of lines) {
		if (line === "" || line.startsWith(":")) continue
		const field = parseField(line)
		if (field.name === "data") dataLines.push(field.value)
		else if (field.name === "event") event = field.value
		else if (field.name === "id") id = field.value
	}
	if (dataLines.length === 0 && event === undefined) return null
	return { event, id, data: dataLines.join("\n") }
}

/**
 * Incremental parser for standard SSE and explicitly configured non-standard
 * line framings. `flush()` emits a final unterminated frame/line at EOF.
 */
export class StreamEventParser {
	private lineBuffer = ""
	private swallowLeadingLf = false
	private sseLines: string[] = []
	private sseChars = 0
	private singleEvent: string | undefined
	private singleId: string | undefined
	private singleChars = 0
	private failed = false

	constructor(
		readonly framing: StreamFraming = "sse",
		private readonly maxBufferedChars = MAX_SSE_FRAME_CHARS,
	) {}

	/** Feed a decoded text chunk and return newly completed logical events. */
	push(chunk: string): SseEvent[] {
		if (this.failed) throw new Error("stream parser is unusable after a buffer limit error")
		const events: SseEvent[] = []
		let offset = 0
		if (this.swallowLeadingLf && chunk.length > 0) {
			this.swallowLeadingLf = false
			if (chunk[0] === "\n") offset = 1
		}

		let segmentStart = offset
		for (let i = offset; i < chunk.length; i++) {
			const char = chunk[i]
			if (char !== "\n" && char !== "\r") continue
			this.appendLineFragment(chunk.slice(segmentStart, i))
			this.consumeLine(this.lineBuffer, events)
			this.lineBuffer = ""
			if (char === "\r") {
				if (chunk[i + 1] === "\n") i++
				else if (i === chunk.length - 1) this.swallowLeadingLf = true
			}
			segmentStart = i + 1
		}
		this.appendLineFragment(chunk.slice(segmentStart))
		return events
	}

	/** Return (and clear) a residual event lacking its usual terminator. */
	flush(): SseEvent | null {
		// A size-limit failure is terminal. Discarding its partial frame makes
		// cleanup/finalization idempotent without re-reporting the same error.
		if (this.failed) return null
		const events: SseEvent[] = []
		if (this.lineBuffer !== "") {
			this.consumeLine(this.lineBuffer, events)
			this.lineBuffer = ""
		}
		this.swallowLeadingLf = false

		if (this.framing === "sse" && this.sseLines.length > 0) {
			const event = parseBlock(this.sseLines)
			this.resetSseFrame()
			if (event) events.push(event)
		} else if (this.framing === "sse-single-line") {
			this.resetSingleFrame()
		}
		return events[0] ?? null
	}

	private appendLineFragment(fragment: string): void {
		this.lineBuffer += fragment
		let buffered = this.lineBuffer.length
		if (this.framing === "sse") {
			// The blank line terminating an SSE event is a delimiter, not part of
			// the buffered frame. Do not reject a payload exactly at the limit just
			// because its final separator arrives in a later chunk.
			buffered += this.sseChars +
				(this.sseLines.length > 0 && this.lineBuffer.length > 0 ? 1 : 0)
		} else if (this.framing === "sse-single-line") {
			buffered += this.singleChars +
				(this.singleChars > 0 && this.lineBuffer.length > 0 ? 1 : 0)
		}
		this.assertWithinLimit(buffered)
	}

	private consumeLine(line: string, events: SseEvent[]): void {
		if (this.framing === "ndjson") {
			this.assertWithinLimit(line.length)
			if (line.trim() !== "") events.push({ data: line })
			return
		}
		if (this.framing === "sse-single-line") {
			this.consumeSingleLine(line, events)
			return
		}
		if (line === "") {
			const event = parseBlock(this.sseLines)
			this.resetSseFrame()
			if (event) events.push(event)
			return
		}
		const nextChars = this.sseChars + (this.sseLines.length > 0 ? 1 : 0) + line.length
		this.assertWithinLimit(nextChars)
		this.sseChars = nextChars
		this.sseLines.push(line)
	}

	private consumeSingleLine(line: string, events: SseEvent[]): void {
		if (line === "") {
			this.resetSingleFrame()
			return
		}
		const nextChars = this.singleChars + (this.singleChars > 0 ? 1 : 0) + line.length
		this.assertWithinLimit(nextChars)
		this.singleChars = nextChars
		if (line.startsWith(":")) return
		const field = parseField(line)
		if (field.name === "event") {
			this.singleEvent = field.value
			return
		}
		if (field.name === "id") {
			this.singleId = field.value
			return
		}
		if (field.name !== "data") return
		events.push({ event: this.singleEvent, id: this.singleId, data: field.value })
		this.resetSingleFrame()
	}

	private resetSseFrame(): void {
		this.sseLines = []
		this.sseChars = 0
	}

	private resetSingleFrame(): void {
		this.singleEvent = undefined
		this.singleId = undefined
		this.singleChars = 0
	}

	private assertWithinLimit(chars: number): void {
		if (chars <= this.maxBufferedChars) return
		this.failed = true
		this.lineBuffer = ""
		this.swallowLeadingLf = false
		this.resetSseFrame()
		this.resetSingleFrame()
		throw new Error("SSE frame exceeds buffer limit")
	}
}

/** Standard-SSE parser retained as the backwards-compatible default API. */
export class SseParser extends StreamEventParser {
	constructor(maxBufferedChars = MAX_SSE_FRAME_CHARS) {
		super("sse", maxBufferedChars)
	}
}

/** Encode a parsed event as one standards-compliant SSE frame. */
export function encodeSseFrame(event: SseEvent): string {
	let out = ""
	if (event.event !== undefined) out += `event: ${event.event}\n`
	if (event.id !== undefined) out += `id: ${event.id}\n`
	for (const line of event.data.split("\n")) out += `data: ${line}\n`
	return out + "\n"
}

/** Encode an Anthropic-style named SSE event. */
export function encodeSseEvent(event: string, data: unknown): string {
	const payload = typeof data === "string" ? data : JSON.stringify(data)
	return encodeSseFrame({ event, data: payload })
}

/** Encode an OpenAI-style unnamed data event. */
export function encodeSseData(data: unknown): string {
	const payload = typeof data === "string" ? data : JSON.stringify(data)
	return encodeSseFrame({ data: payload })
}

export const SSE_DONE = "data: [DONE]\n\n"
