import { assertEquals, assertThrows } from "@std/assert"
import type { AntRequest, AntResponse, OAIChatRequest, OAIChatResponse } from "./types.ts"
import {
	anthropicRequestToOpenAI,
	anthropicResponseToOpenAI,
	openAIRequestToAnthropic,
	openAIResponseToAnthropic,
} from "./index.ts"

// ── Anthropic request -> OpenAI ─────────────────────────────────────────

Deno.test("anthropic->openai: system becomes a leading system message", () => {
	const req: AntRequest = {
		model: "m",
		max_tokens: 100,
		system: "be brief",
		messages: [{ role: "user", content: "hi" }],
	}
	const out = anthropicRequestToOpenAI(req)
	assertEquals(out.messages[0], { role: "system", content: "be brief" })
	assertEquals(out.messages[1], { role: "user", content: "hi" })
	assertEquals(out.max_tokens, 100)
})

Deno.test("anthropic->openai: image block becomes image_url data URL", () => {
	const req: AntRequest = {
		model: "m",
		max_tokens: 10,
		messages: [{
			role: "user",
			content: [
				{ type: "text", text: "what is this" },
				{ type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
			],
		}],
	}
	const out = anthropicRequestToOpenAI(req)
	const parts = out.messages[0].content as unknown as Array<Record<string, unknown>>
	assertEquals(parts[1], { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } })
})

Deno.test("openai->anthropic: a usable image_url survives in both source shapes", () => {
	const req = (url: string): OAIChatRequest => ({
		model: "m",
		messages: [{
			role: "user",
			content: [{ type: "image_url", image_url: { url } }] as never,
		}],
	})
	const base64 = openAIRequestToAnthropic(req("data:image/png;base64,AAAA"))
	assertEquals((base64.messages[0].content as unknown as Array<Record<string, unknown>>)[0], {
		type: "image",
		source: { type: "base64", media_type: "image/png", data: "AAAA" },
	})
	const remote = openAIRequestToAnthropic(req("https://example.com/cat.png"))
	assertEquals((remote.messages[0].content as unknown as Array<Record<string, unknown>>)[0], {
		type: "image",
		source: { type: "url", url: "https://example.com/cat.png" },
	})
})

Deno.test("openai->anthropic: an unusable image_url is rejected, not forwarded", () => {
	for (
		const url of [
			"data:image/png;base64", // no comma, so no payload at all
			"data:image/png,AAAA", // not declared base64
			"not-a-url-at-all",
			"ftp://example.com/cat.png",
			"",
		]
	) {
		// Passing these through as a remote `url` source makes the upstream fetch
		// something that cannot exist and report a network problem, sending the
		// caller to debug the wrong layer entirely.
		assertThrows(
			() =>
				openAIRequestToAnthropic({
					model: "m",
					messages: [{
						role: "user",
						content: [{ type: "image_url", image_url: { url } }] as never,
					}],
				}),
			Error,
			undefined,
			`expected a rejection for ${JSON.stringify(url)}`,
		)
	}
})

Deno.test("anthropic->openai: tool_use becomes tool_calls, tool_result becomes tool message", () => {
	const req: AntRequest = {
		model: "m",
		max_tokens: 10,
		messages: [
			{
				role: "assistant",
				content: [{ type: "tool_use", id: "t1", name: "get", input: { q: 1 } }],
			},
			{ role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "42" }] },
		],
	}
	const out = anthropicRequestToOpenAI(req)
	const assistant = out.messages[0]
	assertEquals(assistant.tool_calls?.[0].id, "t1")
	assertEquals(assistant.tool_calls?.[0].function.arguments, JSON.stringify({ q: 1 }))
	const tool = out.messages[1]
	assertEquals(tool.role, "tool")
	assertEquals(tool.tool_call_id, "t1")
	assertEquals(tool.content, "42")
})

// ── OpenAI response -> Anthropic ──────────────────────────────────────

Deno.test("openai->anthropic response: tool_calls -> tool_use + stop_reason", () => {
	const resp: OAIChatResponse = {
		id: "x",
		object: "chat.completion",
		created: 0,
		model: "m",
		choices: [{
			index: 0,
			message: {
				role: "assistant",
				content: null,
				tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: '{"a":1}' } }],
			},
			finish_reason: "tool_calls",
		}],
		usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
	}
	const out = openAIResponseToAnthropic(resp)
	assertEquals(out.stop_reason, "tool_use")
	assertEquals(out.content[0], { type: "tool_use", id: "c1", name: "f", input: { a: 1 } })
	assertEquals(out.usage, { input_tokens: 5, output_tokens: 7, cache_read_input_tokens: 0 })
})

// ── OpenAI request -> Anthropic ───────────────────────────────────────

Deno.test("openai->anthropic request: system extracted, max_tokens defaulted", () => {
	const req: OAIChatRequest = {
		model: "m",
		messages: [
			{ role: "system", content: "sys" },
			{ role: "user", content: "hello" },
		],
	}
	const out = openAIRequestToAnthropic(req, 2048)
	assertEquals(out.system, "sys")
	assertEquals(out.max_tokens, 2048)
	assertEquals(out.messages.length, 1)
	assertEquals(out.messages[0].role, "user")
})

Deno.test("openai->anthropic request: consecutive tool + user merge into one user turn", () => {
	const req: OAIChatRequest = {
		model: "m",
		max_tokens: 50,
		messages: [
			{
				role: "assistant",
				content: null,
				tool_calls: [{ id: "t1", type: "function", function: { name: "f", arguments: "{}" } }],
			},
			{ role: "tool", tool_call_id: "t1", content: "result" },
			{ role: "user", content: "thanks" },
		],
	}
	const out = openAIRequestToAnthropic(req)
	assertEquals(out.messages.length, 2) // assistant, then merged user
	assertEquals(out.messages[0].role, "assistant")
	const user = out.messages[1]
	assertEquals(user.role, "user")
	const blocks = user.content as unknown as Array<Record<string, unknown>>
	assertEquals(blocks[0].type, "tool_result")
	assertEquals(blocks[1], { type: "text", text: "thanks" })
})

// ── Anthropic response -> OpenAI ──────────────────────────────────────

Deno.test("anthropic->openai response: max_tokens stop maps to length", () => {
	const resp: AntResponse = {
		id: "m1",
		type: "message",
		role: "assistant",
		model: "m",
		content: [{ type: "text", text: "hello" }],
		stop_reason: "max_tokens",
		stop_sequence: null,
		usage: { input_tokens: 3, output_tokens: 4 },
	}
	const out = anthropicResponseToOpenAI(resp)
	assertEquals(out.choices[0].finish_reason, "length")
	assertEquals(out.choices[0].message.content, "hello")
	assertEquals(out.usage, { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 })
})

// ── generic field passthrough (seed, presence_penalty, …) ─────────────
// NOTE: response_format is intentionally NOT passed through because it is
// an OpenAI-specific feature that Anthropic does not support.

Deno.test("openai->anthropic request: passes through sampling controls but not response_format", () => {
	const req: OAIChatRequest = {
		model: "m",
		max_tokens: 10,
		messages: [{ role: "user", content: "hi" }],
		response_format: { type: "json_schema", json_schema: { name: "x", schema: {} } },
		seed: 42,
		presence_penalty: 0.5,
		frequency_penalty: -0.25,
		n: 2,
		logprobs: true,
		user: "u-1",
		metadata: { trace: "abc" },
		reasoning_effort: "high",
	}
	const out = openAIRequestToAnthropic(req) as unknown as Record<string, unknown>
	// response_format is OpenAI-specific and must not leak into Anthropic requests
	assertEquals(out.response_format, undefined)
	assertEquals(out.seed, 42)
	assertEquals(out.presence_penalty, 0.5)
	assertEquals(out.frequency_penalty, -0.25)
	assertEquals(out.n, 2)
	assertEquals(out.logprobs, true)
	assertEquals(out.user, "u-1")
	assertEquals(out.metadata, { trace: "abc" })
	assertEquals(out.reasoning_effort, "high")
})

Deno.test("anthropic->openai request: passes through sampling controls but not response_format", () => {
	const req: AntRequest = {
		model: "m",
		max_tokens: 10,
		messages: [{ role: "user", content: "hi" }],
		response_format: { type: "json_object" },
		seed: 7,
		presence_penalty: 0.1,
		metadata: { user_id: "u-9" },
		reasoning_effort: "low",
	}
	const out = anthropicRequestToOpenAI(req) as unknown as Record<string, unknown>
	// response_format is OpenAI-specific and must not leak into Anthropic requests
	assertEquals(out.response_format, undefined)
	assertEquals(out.seed, 7)
	assertEquals(out.presence_penalty, 0.1)
	assertEquals(out.metadata, { user_id: "u-9" })
	assertEquals(out.reasoning_effort, "low")
})

Deno.test("passthrough never clobbers converter-owned fields (max_tokens/top_p/stop)", () => {
	// A malicious/odd inbound body carrying protocol-native keys must not
	// override the values the converter deliberately computed.
	const req = {
		model: "m",
		messages: [{ role: "user", content: "hi" }],
		max_tokens: 30,
		top_p: 0.9,
		stop: ["END"],
		// Not in the allowlist -> must be dropped, not forwarded.
		anthropic_only_secret: "leak",
	} as unknown as OAIChatRequest
	const out = openAIRequestToAnthropic(req) as unknown as Record<string, unknown>
	assertEquals(out.max_tokens, 30)
	assertEquals(out.top_p, 0.9)
	assertEquals(out.stop_sequences, ["END"])
	assertEquals("stop" in out, false)
	assertEquals("anthropic_only_secret" in out, false)
})

Deno.test("openai->anthropic: tool_choice none removes tools instead of enabling auto", () => {
	const out = openAIRequestToAnthropic({
		model: "claude",
		messages: [{ role: "user", content: "answer directly" }],
		tools: [{ type: "function", function: { name: "dangerous" } }],
		tool_choice: "none",
	})
	assertEquals(out.tools, undefined)
	assertEquals(out.tool_choice, undefined)
})

Deno.test("reasoning text survives conversion in both directions", () => {
	// Reasoning models behind an OpenAI-compatible surface put the answer in
	// `content` and the chain-of-thought in `reasoning_content` (DeepSeek, GLM) or
	// `reasoning` (SenseNova). Conversion used to keep only `content`, so a client
	// on the other protocol lost the thinking entirely.
	const toAnthropic = openAIResponseToAnthropic({
		id: "c1",
		object: "chat.completion",
		created: 1,
		model: "deepseek-v4",
		choices: [{
			index: 0,
			message: { role: "assistant", content: "OK", reasoning_content: "step 1, step 2" },
			finish_reason: "stop",
		}],
	})
	// Thinking precedes the answer, matching Anthropic's own block ordering.
	assertEquals(toAnthropic.content[0], { type: "thinking", thinking: "step 1, step 2" })
	assertEquals(toAnthropic.content[1], { type: "text", text: "OK" })

	// The alternate spelling is accepted too.
	const alternate = openAIResponseToAnthropic({
		id: "c2",
		object: "chat.completion",
		created: 1,
		model: "sensenova",
		choices: [{
			index: 0,
			message: { role: "assistant", content: "OK", reasoning: "thinking aloud" },
			finish_reason: "stop",
		}],
	})
	assertEquals(alternate.content[0], { type: "thinking", thinking: "thinking aloud" })

	const backToOpenAI = anthropicResponseToOpenAI({
		id: "m1",
		type: "message",
		role: "assistant",
		model: "claude",
		content: [
			{ type: "thinking", thinking: "considering options" },
			{ type: "text", text: "answer" },
		],
		stop_reason: "end_turn",
		stop_sequence: null,
		usage: { input_tokens: 5, output_tokens: 2 },
	})
	// Thinking must not be folded into `content`, which would corrupt the answer.
	assertEquals(backToOpenAI.choices[0].message.content, "answer")
	assertEquals(backToOpenAI.choices[0].message.reasoning_content, "considering options")
})

Deno.test("cached input tokens keep their meaning across both conversions", () => {
	// OpenAI's prompt_tokens INCLUDES cached tokens; Anthropic's input_tokens
	// EXCLUDES them and expects a consumer to add the cache figures. Copying the
	// number straight across made a 100-token request read as 180.
	const toAnthropic = openAIResponseToAnthropic({
		id: "c1",
		object: "chat.completion",
		created: 1,
		model: "m",
		choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
		usage: {
			prompt_tokens: 100,
			completion_tokens: 10,
			total_tokens: 110,
			prompt_tokens_details: { cached_tokens: 80 },
		},
	})
	assertEquals(toAnthropic.usage.input_tokens, 20)
	assertEquals(toAnthropic.usage.cache_read_input_tokens, 80)
	// Summing per the Anthropic spec reproduces the original figure.
	assertEquals(
		toAnthropic.usage.input_tokens + (toAnthropic.usage.cache_read_input_tokens ?? 0),
		100,
	)

	// The reverse direction dropped cache tokens entirely, understating input by
	// the whole cached amount.
	const toOpenAI = anthropicResponseToOpenAI({
		id: "m1",
		type: "message",
		role: "assistant",
		model: "claude",
		content: [{ type: "text", text: "hi" }],
		stop_reason: "end_turn",
		stop_sequence: null,
		usage: {
			input_tokens: 10,
			output_tokens: 4,
			cache_creation_input_tokens: 200,
			cache_read_input_tokens: 30,
		},
	})
	assertEquals(toOpenAI.usage?.prompt_tokens, 240)
	assertEquals(toOpenAI.usage?.completion_tokens, 4)
	assertEquals(toOpenAI.usage?.total_tokens, 244)
	assertEquals(toOpenAI.usage?.prompt_tokens_details?.cached_tokens, 30)
})
