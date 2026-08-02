import type { Usage } from "../types/stats.ts"
import {
	providerErrorFromSseEvent,
	providerProtocolErrorFromSseEvent,
	ProviderStreamError,
	ProviderStreamProtocolError,
	type ProviderStreamTerminal,
	providerTerminalFromSseEvent,
	type SseEvent,
	SseParser,
	StreamEventParser,
	type StreamFraming,
} from "./sse.ts"

/**
 * Usage extraction from streamed and non-streamed bodies.
 *
 * Accepts both OpenAI (`prompt_tokens`/`completion_tokens`) and Anthropic
 * (`input_tokens`/`output_tokens`) shapes, and the various places usage hides
 * inside SSE payloads (top-level, `response.usage`, `message.usage`,
 * `delta.usage`).
 *
 * Anthropic prompt caching reports `cache_creation_input_tokens` and
 * `cache_read_input_tokens` *separately* from `input_tokens`, so both must be
 * added to the billed input total or caching upstreams are systematically
 * under-counted. OpenAI's `prompt_tokens` already includes cached tokens, so
 * `prompt_tokens_details.cached_tokens` is only recorded, never re-added.
 */

function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? Math.trunc(value)
		: undefined
}

/** Read a nested numeric field, e.g. prompt_tokens_details.cached_tokens. */
function nestedNum(raw: Record<string, unknown>, outer: string, inner: string): number | undefined {
	const obj = raw[outer]
	if (!obj || typeof obj !== "object") return undefined
	return num((obj as Record<string, unknown>)[inner])
}

export function normalizeUsage(raw: Record<string, unknown>): Usage | undefined {
	const openAiInput = num(raw.prompt_tokens)
	const anthropicInput = num(raw.input_tokens)
	const cacheCreation = num(raw.cache_creation_input_tokens) ?? 0
	const cacheRead = num(raw.cache_read_input_tokens) ?? 0
	// Which base won decides whether cache tokens are additive. Anthropic reports
	// them separately from `input_tokens`, so they must be summed or a caching
	// upstream is under-counted. OpenAI's `prompt_tokens` already includes them,
	// so adding them again inflates the cheapest token class — and a body carrying
	// BOTH shapes (which the gateway's own OpenAI→Anthropic conversion produces)
	// would otherwise be double-counted.
	const promptTokens = openAiInput !== undefined
		? openAiInput
		: (anthropicInput ?? 0) + cacheCreation + cacheRead
	const completionTokens = num(raw.completion_tokens) ?? num(raw.output_tokens) ?? 0
	const totalTokens = Math.max(num(raw.total_tokens) ?? 0, promptTokens + completionTokens)
	// OpenAI reports cached tokens as a subset of prompt_tokens; Anthropic's
	// cache_read is the equivalent already-included-in-total figure.
	const cachedPromptTokens = nestedNum(raw, "prompt_tokens_details", "cached_tokens") ??
		(cacheRead > 0 ? cacheRead : undefined)
	if (promptTokens === 0 && completionTokens === 0 && totalTokens === 0) return undefined
	const usage: Usage = { promptTokens, completionTokens, totalTokens }
	if (cachedPromptTokens !== undefined) usage.cachedPromptTokens = cachedPromptTokens
	return usage
}

/**
 * Merge two usage readings. Streamed usage arrives incrementally (Anthropic
 * emits input at `message_start` and cumulative output at `message_delta`), so
 * we take the max of each field rather than summing.
 */
export function mergeUsage(
	current: Usage | undefined,
	next: Usage | undefined,
): Usage | undefined {
	if (!next) return current
	if (!current) return next
	const promptTokens = Math.max(current.promptTokens, next.promptTokens)
	const completionTokens = Math.max(current.completionTokens, next.completionTokens)
	const totalTokens = Math.max(
		current.totalTokens,
		next.totalTokens,
		promptTokens + completionTokens,
	)
	const cachedPromptTokens = Math.max(
		current.cachedPromptTokens ?? 0,
		next.cachedPromptTokens ?? 0,
	)
	const merged: Usage = { promptTokens, completionTokens, totalTokens }
	if (cachedPromptTokens > 0) merged.cachedPromptTokens = cachedPromptTokens
	return merged
}

export function extractUsageFromPayload(payload: unknown): Usage | undefined {
	if (!payload || typeof payload !== "object") return undefined
	const record = payload as Record<string, unknown>
	const nested = (key: string): Record<string, unknown> | undefined => {
		const v = record[key]
		return v && typeof v === "object" ? (v as Record<string, unknown>) : undefined
	}
	const rawUsage = record.usage ??
		nested("response")?.usage ??
		record["x-usage"] ??
		nested("message")?.usage ??
		nested("delta")?.usage
	if (!rawUsage || typeof rawUsage !== "object") return undefined
	return normalizeUsage(rawUsage as Record<string, unknown>)
}

/**
 * Tracks usage across an SSE stream. Feed decoded text; call `finish()` at the
 * end to process the residual buffered frame (the legacy tail-frame bug fix).
 */
export class SseUsageTracker {
	private parser: StreamEventParser
	usage: Usage | undefined
	providerError: ProviderStreamError | undefined
	protocolError: ProviderStreamProtocolError | undefined
	terminal: ProviderStreamTerminal | undefined
	/** Number of logical events seen (comments and blank blocks are excluded). */
	eventCount = 0
	/** Number of non-empty data events, excluding the `[DONE]` sentinel. */
	dataEventCount = 0
	/**
	 * True once a frame has reported that generation finished, via a
	 * `finish_reason` or `stop_reason`. Distinguishes a provider that omits the
	 * terminal sentinel from a stream that was cut off mid-answer.
	 */
	sawCompletionSignal = false
	/**
	 * True once a frame has arrived that claims to be a chat completion chunk (it
	 * carries a `choices` array). Only such a stream can be held to the chat
	 * contract's promise of a finish reason; a relay carrying anything else is not
	 * making that promise and must not be judged against it.
	 */
	sawChatChunk = false

	constructor(framing: StreamFraming = "sse", maxBufferedChars?: number) {
		this.parser = framing === "sse"
			? new SseParser(maxBufferedChars)
			: new StreamEventParser(framing, maxBufferedChars)
	}

	feed(text: string): void {
		for (const ev of this.parser.push(text)) this.consumeEvent(ev)
	}

	finish(): Usage | undefined {
		const ev = this.parser.flush()
		if (ev) this.consumeEvent(ev)
		return this.usage
	}

	/** Add one already-parsed event (used by normalized relays). */
	consumeEvent(event: SseEvent): void {
		this.eventCount++
		this.providerError ??= providerErrorFromSseEvent(event)
		this.protocolError ??= providerProtocolErrorFromSseEvent(event)
		const terminal = providerTerminalFromSseEvent(event)
		if (terminal === "error" || this.terminal === undefined) this.terminal = terminal
		const payload = event.data.trim()
		if (!payload) return
		// The sentinel is a framing marker, not content. Counting it here made the
		// zero-content guards downstream unreachable, so an upstream that answered
		// with nothing but `data: [DONE]` was booked as a success — clearing its
		// consecutive-failure count, keeping it selectable, and recording a request
		// that produced no output at all.
		if (payload === "[DONE]") return
		this.dataEventCount++
		try {
			const parsed = JSON.parse(payload)
			this.usage = mergeUsage(this.usage, extractUsageFromPayload(parsed))
			if (hasCompletionSignal(parsed)) this.sawCompletionSignal = true
			if (isChatChunk(parsed)) this.sawChatChunk = true
		} catch {
			// ignore malformed frame
		}
	}
}

/**
 * Whether a frame reports that generation finished on the provider's side.
 *
 * A stream can end without its protocol's terminal marker for two very
 * different reasons, and this is what separates them: a provider that simply
 * never emits `[DONE]` still marks the last choice with a `finish_reason`, while
 * a stream cut off mid-generation has neither. Without that distinction, either
 * a truncated answer is booked as a success or every response from a
 * sentinel-less provider is booked as a failure.
 */
function hasCompletionSignal(payload: unknown): boolean {
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false
	const record = payload as Record<string, unknown>
	// OpenAI chat/completions: a per-choice reason on the final chunk.
	const choices = record.choices
	if (Array.isArray(choices)) {
		for (const choice of choices) {
			if (!choice || typeof choice !== "object") continue
			const reason = (choice as Record<string, unknown>).finish_reason ??
				(choice as Record<string, unknown>).stop_reason
			if (typeof reason === "string" && reason) return true
		}
	}
	// Anthropic messages: the stop reason rides on a delta rather than a choice.
	const delta = record.delta
	if (delta && typeof delta === "object") {
		const reason = (delta as Record<string, unknown>).stop_reason
		if (typeof reason === "string" && reason) return true
	}
	if (typeof record.stop_reason === "string" && record.stop_reason) return true
	return false
}

/** Parse usage from a complete (non-streamed) JSON body string. */
export function extractUsageFromJson(body: string): Usage | undefined {
	try {
		const json = JSON.parse(body) as Record<string, unknown>
		const usage = (json.usage ?? json["x-usage"]) as Record<string, unknown> | undefined
		if (!usage || typeof usage !== "object") return undefined
		return normalizeUsage(usage)
	} catch {
		return undefined
	}
}

/**
 * Whether a frame is shaped like a chat completion chunk.
 *
 * The chat protocols promise a finish reason on the final chunk, so a stream of
 * these frames that simply stops has demonstrably not finished. A relay may also
 * carry frames of other shapes, and those carry no such promise — judging them
 * by it would mark every response from such a stream as truncated.
 */
function isChatChunk(payload: unknown): boolean {
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false
	return Array.isArray((payload as Record<string, unknown>).choices)
}
