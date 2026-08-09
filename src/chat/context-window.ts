/**
 * How much context a chat model can be given, and how much of it history may use.
 *
 * Three sources, most trustworthy first:
 *
 * 1. What the upstream published in its `/v1/models` listing, captured into the
 *    capability snapshot as `modelLimits.contextTokens`.
 * 2. A per-family default keyed on the model id, for the majority of upstreams
 *    that publish nothing. Aggregators name models loosely, so this is evidence
 *    rather than fact — see `FAMILY_CONTEXT_TOKENS`.
 * 3. A floor, when the id says nothing recognizable either.
 *
 * The number is only ever used to decide how much history to send. It never
 * becomes `max_tokens`: a window is input plus output, and a model asked to
 * write up to `MAX_COMPLETION_TOKENS` needs that much of its own window left
 * over, which is what `HISTORY_SHARE` and the completion reserve below account
 * for.
 */

import type { ModelLimits } from "../types/capability.ts"

/**
 * Per-family context windows, in tokens, for upstreams that publish none.
 *
 * Ordered most specific first and matched in order, because family names nest:
 * `gpt-4o` and `gpt-4-turbo` both contain `gpt-4`, whose bare form is the old 8k
 * model, so a `gpt-4` pattern placed first would give every modern OpenAI model
 * an 8k window.
 *
 * These are DELIBERATELY the smaller number when a family spans several windows.
 * A model id from an aggregator is not a contract — `gpt-4o-mini-2024`,
 * `claude-3-opus-instruct`, and outright counterfeits all appear in the wild —
 * and the two errors are not symmetric: guessing low trims a conversation
 * earlier than strictly necessary, while guessing high sends a prompt the
 * upstream rejects, which fails the reply outright. So a family default is set to
 * the smallest window a model bearing that name plausibly has.
 */
const FAMILY_CONTEXT_TOKENS: ReadonlyArray<readonly [RegExp, number]> = [
	// Anthropic. The 1M window is real on recent Opus and Sonnet but is an opt-in
	// beta on several relays, and a 200k default costs nothing when the published
	// value is present on the upstreams that actually serve it. Every Anthropic
	// family lands on the same number, so one pattern covers them: keeping them
	// separate would only invite the four to drift apart for no reason.
	[/(?:^|[\/._:-])(?:claude|opus|sonnet|haiku)(?:$|[\/._:-])/i, 200_000],
	// OpenAI. `gpt-4` without a suffix is the old 8k model, so it is matched after
	// the long-window variants and given the smaller number.
	[/(?:^|[\/._:-])(?:o[1-9]|gpt-5|gpt-4\.1)(?:$|[\/._:-])/i, 200_000],
	[/(?:^|[\/._:-])gpt-4o(?:$|[\/._:-])/i, 128_000],
	[/(?:^|[\/._:-])gpt-4-turbo(?:$|[\/._:-])/i, 128_000],
	[/(?:^|[\/._:-])gpt-4(?:$|[\/._:-])/i, 8_192],
	[/(?:^|[\/._:-])gpt-3\.5(?:$|[\/._:-])/i, 16_385],
	// Google. Gemini's 1M window is the headline feature of the Pro and 1.5+ lines
	// and is published by the first-party API, so an unpublished one is most likely
	// a relay — hence the plain `gemini` fallback below it.
	[/(?:^|[\/._:-])gemini[\/._:-]?(?:1\.5|2\.\d|3\.\d|pro)(?:$|[\/._:-])?/i, 1_000_000],
	[/(?:^|[\/._:-])gemini(?:$|[\/._:-])/i, 128_000],
	// Open-weight families commonly served by relays and local runtimes.
	[/(?:^|[\/._:-])deepseek(?:$|[\/._:-])/i, 64_000],
	[/(?:^|[\/._:-])qwen(?:$|[\/._:-])/i, 32_768],
	[/(?:^|[\/._:-])glm(?:$|[\/._:-])/i, 128_000],
	[/(?:^|[\/._:-])(?:kimi|moonshot)(?:$|[\/._:-])/i, 128_000],
	[/(?:^|[\/._:-])llama(?:$|[\/._:-])/i, 128_000],
	[/(?:^|[\/._:-])(?:mistral|mixtral)(?:$|[\/._:-])/i, 32_768],
	[/(?:^|[\/._:-])grok(?:$|[\/._:-])/i, 131_072],
]

/**
 * Window assumed for a model whose id matches nothing.
 *
 * 32k rather than something larger because an unrecognized id is most often a
 * small self-hosted or relay-renamed model, and this number decides whether a
 * prompt is accepted at all. A model with more window than this loses some
 * history it could have had; one with less would have its replies fail.
 */
const DEFAULT_CONTEXT_TOKENS = 32_768

/**
 * Share of the window history may occupy.
 *
 * The rest is left for the system sections, the run's tool transcript, and the
 * completion. History is the only part that can be trimmed — a tool result
 * arrives mid-run and the completion has not been written yet — so it absorbs
 * the whole margin.
 */
const HISTORY_SHARE = 0.6

/**
 * Characters per token assumed when measuring text.
 *
 * There is no tokenizer in this gateway and adding one would mean shipping vocab
 * files for every family it routes to. 3 is deliberately below the ~4 that holds
 * for English prose: this gateway's conversations are largely Chinese, where a
 * character is often a whole token, so 4 would overestimate the window's capacity
 * on exactly the traffic it carries most. Underestimating trims sooner than
 * necessary; overestimating gets the reply rejected.
 */
const CHARS_PER_TOKEN = 3

/** Never trim history below this, whatever the arithmetic says. */
const MIN_HISTORY_CHARS = 4_000

/**
 * Resolve one model's context window in tokens.
 *
 * `published` is whatever the capability snapshot holds for this model, and is
 * trusted when present because the upstream serving the request is the only
 * authority on its own limit. A family match is second, and both are bounded by
 * the caller's own credibility checks at capture time.
 */
export function contextWindowTokens(model: string, published?: ModelLimits): number {
	if (published?.contextTokens) return published.contextTokens
	for (const [pattern, tokens] of FAMILY_CONTEXT_TOKENS) {
		if (pattern.test(model)) return tokens
	}
	return DEFAULT_CONTEXT_TOKENS
}

/**
 * How many characters of history this model's window affords.
 *
 * `reserveTokens` is what the run needs for itself — the completion it is about
 * to write, plus the system sections and any tool transcript already assembled.
 * Subtracted before the share is taken, so a large reserve shrinks history rather
 * than silently overcommitting the window.
 */
export function historyCharBudget(
	model: string,
	reserveTokens: number,
	published?: ModelLimits,
): number {
	const window = contextWindowTokens(model, published)
	const usable = Math.max(0, window - reserveTokens)
	return Math.max(MIN_HISTORY_CHARS, Math.floor(usable * HISTORY_SHARE * CHARS_PER_TOKEN))
}

/** Exposed for tests and for the admin surface that explains a trim. */
export const CONTEXT_WINDOW_INTERNALS = {
	DEFAULT_CONTEXT_TOKENS,
	HISTORY_SHARE,
	CHARS_PER_TOKEN,
	MIN_HISTORY_CHARS,
} as const
