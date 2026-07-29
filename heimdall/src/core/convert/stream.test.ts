import { assertEquals } from "jsr:@std/assert"
import type { SseEvent } from "../../streaming/sse.ts"
import { SseParser } from "../../streaming/sse.ts"
import { getStreamConverter, type StreamConverter } from "./stream.ts"

/** Run an array of upstream SSE frame strings through a converter, collecting
 * the parsed (type/data) of every emitted client frame. */
function drive(conv: StreamConverter, frames: string[]): SseEvent[] {
	const parser = new SseParser()
	const outRaw: string[] = []
	for (const f of frames) {
		for (const ev of parser.push(f)) outRaw.push(...conv.transform(ev))
	}
	outRaw.push(...conv.flush())
	// Re-parse the emitted frames so assertions can inspect them.
	const outParser = new SseParser()
	const events: SseEvent[] = []
	for (const raw of outRaw) events.push(...outParser.push(raw))
	return events
}

Deno.test("openai.chat -> anthropic.messages: text stream produces well-formed events", () => {
	const conv = getStreamConverter("openai.chat", "anthropic.messages")!
	const events = drive(conv, [
		'data: {"id":"c1","model":"gpt","choices":[{"index":0,"delta":{"role":"assistant","content":""}}]}\n\n',
		'data: {"id":"c1","model":"gpt","choices":[{"index":0,"delta":{"content":"Hello"}}]}\n\n',
		'data: {"id":"c1","model":"gpt","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"completion_tokens":3}}\n\n',
		"data: [DONE]\n\n",
	])
	const types = events.map((e) => e.event)
	assertEquals(types[0], "message_start")
	assertEquals(types.includes("content_block_start"), true)
	assertEquals(types.includes("content_block_delta"), true)
	assertEquals(types[types.length - 1], "message_stop")
	// stop_reason should map stop -> end_turn
	const delta = events.find((e) => e.event === "message_delta")!
	assertEquals(JSON.parse(delta.data).delta.stop_reason, "end_turn")
})

Deno.test("anthropic.messages -> openai.chat: text stream produces chunks + DONE", () => {
	const conv = getStreamConverter("anthropic.messages", "openai.chat")!
	const events = drive(conv, [
		'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","model":"claude","usage":{"input_tokens":7,"output_tokens":0}}}\n\n',
		'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
		'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi"}}\n\n',
		'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}\n\n',
		'event: message_stop\ndata: {"type":"message_stop"}\n\n',
	])
	// All emitted frames are unnamed OpenAI data events.
	const dataEvents = events.filter((e) => e.event === undefined)
	const done = dataEvents[dataEvents.length - 1]
	assertEquals(done.data, "[DONE]")
	const finishChunk = dataEvents.map((e) => e.data).find((d) =>
		d !== "[DONE]" && JSON.parse(d).choices?.[0]?.finish_reason === "stop"
	)
	assertEquals(Boolean(finishChunk), true)
	// usage chunk present with summed totals
	const usageChunk = dataEvents.map((e) => e.data).map((d) => d === "[DONE]" ? null : JSON.parse(d))
		.find((o) => o && o.usage)
	assertEquals(usageChunk.usage, { prompt_tokens: 7, completion_tokens: 4, total_tokens: 11 })
})

Deno.test("openai.chat -> anthropic.messages: tool call becomes tool_use block + input_json_delta", () => {
	const conv = getStreamConverter("openai.chat", "anthropic.messages")!
	const events = drive(conv, [
		'data: {"id":"c1","model":"gpt","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"t1","function":{"name":"get","arguments":""}}]}}]}\n\n',
		'data: {"id":"c1","model":"gpt","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"q\\":1}"}}]}}]}\n\n',
		'data: {"id":"c1","model":"gpt","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
	])
	const start = events.find((e) => e.event === "content_block_start")!
	assertEquals(JSON.parse(start.data).content_block, { type: "tool_use", id: "t1", name: "get", input: {} })
	const jsonDelta = events.find((e) =>
		e.event === "content_block_delta" && JSON.parse(e.data).delta.type === "input_json_delta"
	)!
	assertEquals(JSON.parse(jsonDelta.data).delta.partial_json, '{"q":1}')
	const msgDelta = events.find((e) => e.event === "message_delta")!
	assertEquals(JSON.parse(msgDelta.data).delta.stop_reason, "tool_use")
})
