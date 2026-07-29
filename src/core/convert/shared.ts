import type { AntContentBlock, AntImageSource, OAIContentPart, OAITextPart } from "./types.ts"

/** Shared primitives used by both conversion directions. */

/** Anthropic requires max_tokens; OpenAI does not. Used as a fallback. */
export const DEFAULT_MAX_TOKENS = 4096

/**
 * Generic sampling / control request fields that carry the same meaning in
 * both wire protocols (or are harmlessly ignored by upstreams that don't
 * recognize them). The non-streaming converters rebuild the request object
 * field-by-field, so anything not explicitly transformed (system, messages,
 * tools, max_tokens, temperature, top_p, stop/stop_sequences, …) would be
 * silently dropped. Copying this allowlist verbatim keeps cross-protocol
 * routing from discarding structured-output and reproducibility controls such
 * as `response_format` and `seed`.
 *
 * Fields with protocol-specific transforms (max_tokens/max_completion_tokens,
 * stop/stop_sequences, temperature, top_p, top_k, tools, tool_choice, stream,
 * model, messages, system) are intentionally NOT listed — they are handled by
 * the converters and must not be blindly forwarded.
 */
export const PASSTHROUGH_REQUEST_FIELDS = [
	"response_format",
	"seed",
	"presence_penalty",
	"frequency_penalty",
	"n",
	"logprobs",
	"top_logprobs",
	"logit_bias",
	"user",
	"metadata",
	"reasoning_effort",
	"service_tier",
	"parallel_tool_calls",
] as const

/**
 * Copy the allowlisted passthrough fields from a source request onto a target
 * request, without clobbering values the converter already set.
 */
export function copyPassthroughFields(
	src: Record<string, unknown>,
	dst: Record<string, unknown>,
): void {
	for (const key of PASSTHROUGH_REQUEST_FIELDS) {
		if (src[key] !== undefined && dst[key] === undefined) dst[key] = src[key]
	}
}

export function genId(prefix: string): string {
	return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`
}

/** Tool-call arguments are JSON strings in OpenAI but objects in Anthropic. */
export function safeParseJson(s: string | undefined): Record<string, unknown> {
	if (!s) return {}
	try {
		const v = JSON.parse(s)
		return v && typeof v === "object" && !Array.isArray(v)
			? v as Record<string, unknown>
			: { value: v }
	} catch {
		return {}
	}
}

// ── finish_reason <-> stop_reason ──────────────────────────────────────────

export function openAIFinishToAnthropic(
	finish: string | null | undefined,
	hasToolCalls: boolean,
): string {
	switch (finish) {
		case "length":
			return "max_tokens"
		case "tool_calls":
		case "function_call":
			return "tool_use"
		case "content_filter":
		case "stop":
			return "end_turn"
		default:
			return hasToolCalls ? "tool_use" : "end_turn"
	}
}

export function anthropicStopToOpenAI(
	stop: string | null | undefined,
	hasToolCalls: boolean,
): string {
	switch (stop) {
		case "max_tokens":
			return "length"
		case "tool_use":
			return "tool_calls"
		case "stop_sequence":
		case "end_turn":
			return "stop"
		default:
			return hasToolCalls ? "tool_calls" : "stop"
	}
}

// ── images ─────────────────────────────────────────────────────────────────

/** Parse a `data:<mime>;base64,<data>` URL into an Anthropic base64 source. */
export function parseDataUrl(url: string): { media_type: string; data: string } | null {
	const m = /^data:([^;,]+);base64,(.*)$/s.exec(url)
	if (!m) return null
	return { media_type: m[1], data: m[2] }
}

export function antImageSourceToUrl(source: AntImageSource): string {
	return source.type === "base64" ? `data:${source.media_type};base64,${source.data}` : source.url
}

export function urlToAntImageSource(url: string): AntImageSource {
	const parsed = parseDataUrl(url)
	return parsed ? { type: "base64", ...parsed } : { type: "url", url }
}

// ── text extraction ────────────────────────────────────────────────────────

export function oaiContentToText(
	content: string | OAIContentPart[] | null | undefined,
): string {
	if (!content) return ""
	if (typeof content === "string") return content
	return content
		.filter((p): p is OAITextPart => p.type === "text")
		.map((p) => p.text)
		.join("")
}

/** Anthropic tool_result content -> a flat string for an OpenAI tool message. */
export function antToolResultToText(content: string | AntContentBlock[]): string {
	if (typeof content === "string") return content
	return content
		.map((b) => (b.type === "text" ? b.text : `[${b.type}]`))
		.join("")
}
