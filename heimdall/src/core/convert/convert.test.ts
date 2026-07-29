import { assertEquals } from "jsr:@std/assert"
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
	assertEquals(out.usage, { input_tokens: 5, output_tokens: 7 })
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
