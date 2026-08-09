import { assert, assertEquals } from "@std/assert"
import {
	CONTEXT_WINDOW_INTERNALS,
	contextWindowTokens,
	historyCharBudget,
} from "./context-window.ts"

Deno.test("a published window is trusted over any family guess", () => {
	// The upstream serving the request is the only authority on its own limit. A
	// relay that renamed a small model `claude-opus` must not get 200k because of
	// the name it chose.
	assertEquals(contextWindowTokens("claude-opus-4-6", { contextTokens: 8_000 }), 8_000)
	assertEquals(
		contextWindowTokens("totally-unknown-model", { contextTokens: 1_000_000 }),
		1_000_000,
	)
})

Deno.test("family defaults cover the ids these upstreams actually serve", () => {
	const cases: Array<[string, number]> = [
		["claude-opus-4-6", 200_000],
		["anthropic/claude-3-5-haiku-20241022", 200_000],
		["claude-sonnet-4-5", 200_000],
		["gpt-4o-2024-08-06", 128_000],
		["gpt-4-turbo", 128_000],
		// The bare id is the original 8k model, and must not inherit a modern window
		// merely because every longer id starts the same way.
		["gpt-4", 8_192],
		["gpt-4.1", 200_000],
		["o3-mini", 200_000],
		["gpt-3.5-turbo", 16_385],
		["gemini-2.0-flash", 1_000_000],
		["google/gemini-pro", 1_000_000],
		["deepseek-chat", 64_000],
		["qwen-max", 32_768],
		["moonshot-v1-8k", 128_000],
		["mistral-large", 32_768],
		["grok-2", 131_072],
	]
	for (const [model, expected] of cases) {
		assertEquals(contextWindowTokens(model), expected, `${model} should resolve to ${expected}`)
	}
})

Deno.test("an unrecognized id falls back to the conservative default", () => {
	// A model nobody recognizes is most often a small self-hosted or relay-renamed
	// one, and this number decides whether the prompt is accepted at all.
	assertEquals(contextWindowTokens("sensenova-6.7-flash-lite"), 32_768)
	assertEquals(contextWindowTokens(""), CONTEXT_WINDOW_INTERNALS.DEFAULT_CONTEXT_TOKENS)
})

Deno.test("word-boundary anchoring keeps a substring from claiming a family", () => {
	// The same discipline `IMAGE_MODEL_ID_HINTS` uses: a family name embedded in a
	// longer word is not that family.
	assertEquals(contextWindowTokens("opusculum-7b"), 32_768)
	assertEquals(contextWindowTokens("grokking-tiny"), 32_768)
	assertEquals(contextWindowTokens("llamafile-ish"), 32_768)
})

Deno.test("history budget shrinks as the run reserves more of the window", () => {
	const small = historyCharBudget("gpt-4o", 100_000)
	const large = historyCharBudget("gpt-4o", 10_000)
	assert(large > small, "a smaller reserve must leave more room for history")
})

Deno.test("history budget never falls below the floor", () => {
	// A reserve larger than the whole window is possible — an 8k model with a
	// generous completion cap — and must not produce a zero or negative budget,
	// which would send a prompt with no conversation in it at all.
	assertEquals(
		historyCharBudget("gpt-4", 1_000_000),
		CONTEXT_WINDOW_INTERNALS.MIN_HISTORY_CHARS,
	)
})

Deno.test("a large window yields proportionally more history", () => {
	const { HISTORY_SHARE, CHARS_PER_TOKEN } = CONTEXT_WINDOW_INTERNALS
	const reserve = 10_000
	assertEquals(
		historyCharBudget("claude-opus-4-6", reserve),
		Math.floor((200_000 - reserve) * HISTORY_SHARE * CHARS_PER_TOKEN),
	)
})
