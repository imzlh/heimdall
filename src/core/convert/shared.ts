import type {
	AntContentBlock,
	AntImageSource,
	OAIContentPart,
	OAITextPart,
	OAIUsage,
} from "./types.ts"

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

/**
 * Map an OpenAI `image_url` value onto an Anthropic image source.
 *
 * A `data:` URL that does not parse is rejected rather than passed along as a
 * remote `url` source. Forwarding it makes the upstream fetch a location that
 * cannot exist and answer with something unrelated to the real problem — one
 * relay replied "image download failed" for a truncated base64 payload — so the
 * caller is told to look at the network instead of at their malformed URL. The
 * same applies to a string that is no kind of URL at all.
 */
export function urlToAntImageSource(url: string): AntImageSource {
	const trimmed = url.trim()
	if (trimmed.toLowerCase().startsWith("data:")) {
		const parsed = parseDataUrl(trimmed)
		if (!parsed) {
			throw new Error(
				"image_url is a malformed data URL (expected data:<mime>;base64,<data>)",
			)
		}
		return { type: "base64", ...parsed }
	}
	// Anthropic dereferences a `url` source itself, so it has to be one.
	let scheme: string
	try {
		scheme = new URL(trimmed).protocol
	} catch {
		throw new Error("image_url is neither a data URL nor an absolute http(s) URL")
	}
	if (scheme !== "http:" && scheme !== "https:") {
		throw new Error(`image_url scheme ${scheme} is not supported for images`)
	}
	return { type: "url", url: trimmed }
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

/**
 * Translate OpenAI usage into Anthropic's shape.
 *
 * The two protocols disagree on whether cached input is already counted:
 * OpenAI's `prompt_tokens` INCLUDES cached tokens and reports them again under
 * `prompt_tokens_details.cached_tokens` for information, while Anthropic's
 * `input_tokens` EXCLUDES them and expects a consumer to add the cache figures.
 *
 * Copying `prompt_tokens` straight across therefore inflates the total for any
 * client that follows the Anthropic spec: a 100-token request with 80 cached
 * would read as 180. Subtract the cached portion so the sum matches the original.
 */
export function anthropicUsageFromOpenAI(
	usage: OAIUsage | undefined,
): { input_tokens: number; output_tokens: number; cache_read_input_tokens: number } {
	const prompt = usage?.prompt_tokens ?? 0
	const cached = usage?.prompt_tokens_details?.cached_tokens ?? 0
	// Never go negative if an upstream reports a cached count above its own total.
	const uncached = Math.max(0, prompt - cached)
	return {
		input_tokens: uncached,
		output_tokens: usage?.completion_tokens ?? 0,
		cache_read_input_tokens: Math.min(cached, prompt),
	}
}

/**
 * Translate Anthropic usage into OpenAI's shape.
 *
 * Both cache figures are additive on the Anthropic side, so billed input is
 * `input + cache_creation + cache_read`. OpenAI's `prompt_tokens` is the
 * cache-inclusive number, and the cached portion is surfaced again under
 * `prompt_tokens_details` where clients expect to find it. Dropping the cache
 * fields here understated input by the entire cached amount.
 */
export function openAIUsageFromAnthropic(
	usage:
		| {
			input_tokens?: number
			output_tokens?: number
			cache_read_input_tokens?: number
			cache_creation_input_tokens?: number
		}
		| undefined,
): OAIUsage {
	const input = usage?.input_tokens ?? 0
	const cacheRead = usage?.cache_read_input_tokens ?? 0
	const cacheCreation = usage?.cache_creation_input_tokens ?? 0
	const promptTokens = input + cacheRead + cacheCreation
	const completionTokens = usage?.output_tokens ?? 0
	const out: OAIUsage = {
		prompt_tokens: promptTokens,
		completion_tokens: completionTokens,
		total_tokens: promptTokens + completionTokens,
	}
	if (cacheRead > 0) out.prompt_tokens_details = { cached_tokens: cacheRead }
	return out
}
