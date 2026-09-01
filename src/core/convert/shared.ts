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
 * both wire protocols. The non-streaming converters rebuild the request object
 * field-by-field, so anything not explicitly transformed (system, messages,
 * tools, max_tokens, temperature, top_p, stop/stop_sequences, …) would be
 * silently dropped. Copying this allowlist keeps cross-protocol routing from
 * discarding structured-output and reproducibility controls.
 *
 * Fields with protocol-specific transforms (max_tokens/max_completion_tokens,
 * stop/stop_sequences, temperature, top_p, top_k, tools, tool_choice, stream,
 * model, messages, system) are intentionally NOT listed — they are handled by
 * the converters and must not be blindly forwarded.
 */
const SHARED_REQUEST_FIELDS = [
	"metadata",
	"service_tier",
] as const

/**
 * Fields an OpenAI-shaped upstream accepts but an Anthropic one rejects.
 *
 * Anthropic's Messages API refuses unknown top-level fields outright, so these
 * may only be forwarded when the target speaks OpenAI. Copying them onto an
 * Anthropic body turned a valid OpenAI request into a hard 400 that depended on
 * which upstream happened to win selection — the same request succeeded or
 * failed according to routing, which is the least debuggable shape a failure
 * can take.
 */
const OPENAI_ONLY_REQUEST_FIELDS = [
	"seed",
	"presence_penalty",
	"frequency_penalty",
	"n",
	"logprobs",
	"top_logprobs",
	"logit_bias",
	"user",
	"reasoning_effort",
	"parallel_tool_calls",
	"response_format",
] as const

/** Every field either direction may forward. Exported for tests. */
export const PASSTHROUGH_REQUEST_FIELDS = [
	...SHARED_REQUEST_FIELDS,
	...OPENAI_ONLY_REQUEST_FIELDS,
] as const

/**
 * Copy the allowlisted passthrough fields from a source request onto a target
 * request, without clobbering values the converter already set.
 */
export function copyPassthroughFields(
	src: Record<string, unknown>,
	dst: Record<string, unknown>,
	target: "openai" | "anthropic" = "openai",
): void {
	const fields = target === "openai" ? PASSTHROUGH_REQUEST_FIELDS : SHARED_REQUEST_FIELDS
	for (const key of fields) {
		if (src[key] !== undefined && dst[key] === undefined) dst[key] = src[key]
	}
}

/**
 * Token budgets for `reasoning_effort` when converting to Anthropic.
 *
 * Anthropic asks for an explicit thinking budget where OpenAI takes a coarse
 * label, so the label has to be given a number. These are proportions of a
 * typical extended-thinking budget rather than provider-published equivalents;
 * the point is that a client asking for more thinking gets more, and that the
 * request survives conversion at all instead of being dropped or rejected.
 */
const THINKING_BUDGET_TOKENS: Record<string, number> = {
	low: 1024,
	medium: 4096,
	high: 16384,
}

/**
 * Translate a reasoning request between protocols.
 *
 * Each protocol expresses the same intent in a shape the other rejects:
 * OpenAI's `reasoning_effort` label is an unknown top-level field to Anthropic,
 * and Anthropic's `thinking` object is meaningless to OpenAI. Forwarding either
 * verbatim was the bug — one produced a 400, the other was dropped so silently
 * that a client could not tell "the model chose not to think" from "the gateway
 * discarded my request".
 */
export function convertReasoningRequest(
	src: Record<string, unknown>,
	dst: Record<string, unknown>,
	target: "openai" | "anthropic",
): void {
	if (target === "anthropic") {
		if (dst.thinking !== undefined) return
		const effort = src.reasoning_effort
		if (typeof effort !== "string") return
		const budget = THINKING_BUDGET_TOKENS[effort]
		// "none"/"minimal" and anything unrecognized mean "do not think", which is
		// Anthropic's default — so send nothing rather than an invented budget.
		if (budget === undefined) return
		// Anthropic requires max_tokens to exceed the thinking budget, so a small
		// declared ceiling has to cap the budget rather than overrun it.
		const ceiling = typeof dst.max_tokens === "number" ? dst.max_tokens : undefined
		const bounded = ceiling !== undefined ? Math.min(budget, Math.max(1, ceiling - 1)) : budget
		dst.thinking = { type: "enabled", budget_tokens: bounded }
		return
	}
	if (dst.reasoning_effort !== undefined) return
	const thinking = src.thinking
	if (!thinking || typeof thinking !== "object") return
	const record = thinking as { type?: unknown; budget_tokens?: unknown }
	if (record.type !== "enabled") return
	const budget = typeof record.budget_tokens === "number" ? record.budget_tokens : undefined
	if (budget === undefined) {
		dst.reasoning_effort = "medium"
		return
	}
	// Mapped back through the same thresholds so a round trip is stable.
	dst.reasoning_effort = budget >= THINKING_BUDGET_TOKENS.high
		? "high"
		: budget >= THINKING_BUDGET_TOKENS.medium
		? "medium"
		: "low"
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
	const m = /^data:([^;,]+);base64,(.*)$/is.exec(url)
	if (!m) return null
	return { media_type: m[1].toLowerCase(), data: m[2] }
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
		if (!parsed.media_type.startsWith("image/")) {
			throw new Error("image_url data URL must use an image/* MIME type")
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
