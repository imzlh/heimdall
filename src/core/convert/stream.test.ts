import { assertEquals } from "@std/assert"
import { assertThrows } from "@std/assert"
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

Deno.test("openai.chat -> anthropic.messages: late usage chunk preserves prompt_tokens", () => {
	const conv = getStreamConverter("openai.chat", "anthropic.messages")!
	// Realistic OpenAI stream: finish_reason frame without usage, then usage-only frame.
	const events = drive(conv, [
		'data: {"id":"c1","model":"gpt","choices":[{"index":0,"delta":{"role":"assistant","content":""}}]}\n\n',
		'data: {"id":"c1","model":"gpt","choices":[{"index":0,"delta":{"content":"Hi"}}]}\n\n',
		'data: {"id":"c1","model":"gpt","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
		'data: {"id":"c1","model":"gpt","choices":[],"usage":{"prompt_tokens":42,"completion_tokens":9,"total_tokens":51}}\n\n',
		"data: [DONE]\n\n",
	])
	const messageDelta = events.find((e) => e.event === "message_delta")
	assertEquals(messageDelta !== undefined, true)
	const payload = JSON.parse(messageDelta!.data)
	assertEquals(payload.usage.input_tokens, 42)
	assertEquals(payload.usage.output_tokens, 9)
	assertEquals(payload.delta.stop_reason, "end_turn")
})

Deno.test("openai.chat -> anthropic.messages: usage on finish frame includes prompt tokens", () => {
	const conv = getStreamConverter("openai.chat", "anthropic.messages")!
	const events = drive(conv, [
		'data: {"id":"c1","model":"gpt","choices":[{"index":0,"delta":{"content":"x"}}]}\n\n',
		'data: {"id":"c1","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":15,"completion_tokens":3,"total_tokens":18}}\n\n',
		"data: [DONE]\n\n",
	])
	const messageDelta = events.find((e) => e.event === "message_delta")!
	const usage = JSON.parse(messageDelta.data).usage
	assertEquals(usage.input_tokens, 15)
	assertEquals(usage.output_tokens, 3)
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
	const usageChunk = dataEvents.map((e) => e.data).map((d) =>
		d === "[DONE]" ? null : JSON.parse(d)
	)
		.find((o) => o && o.usage)
	assertEquals(usageChunk.usage, { prompt_tokens: 7, completion_tokens: 4, total_tokens: 11 })
})

Deno.test("openai.responses -> openai.chat: text, tool calls and usage become chat chunks", () => {
	const conv = getStreamConverter("openai.responses", "openai.chat")!
	const events = drive(conv, [
		'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1","model":"m"}}\n\n',
		'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Hi"}\n\n',
		'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","call_id":"call_1","name":"draw"}}\n\n',
		'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","output_index":1,"delta":"{\\"x\\":1}"}\n\n',
		'event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":5,"output_tokens":6}}}\n\n',
	])
	const payloads = events.filter((event) => event.data !== "[DONE]").map((event) =>
		JSON.parse(event.data)
	)
	assertEquals(payloads.some((payload) => payload.choices?.[0]?.delta?.content === "Hi"), true)
	assertEquals(
		payloads.some((payload) => payload.choices?.[0]?.delta?.tool_calls?.[0]?.id === "call_1"),
		true,
	)
	assertEquals(payloads.find((payload) => payload.usage)?.usage, {
		prompt_tokens: 5,
		completion_tokens: 6,
		total_tokens: 11,
	})
	assertEquals(events.at(-1)?.data, "[DONE]")
})

Deno.test("openai.responses -> openai.chat: argument deltas follow output_index", () => {
	const conv = getStreamConverter("openai.responses", "openai.chat")!
	const events = drive(conv, [
		'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":7,"item":{"type":"function_call","call_id":"call_a","name":"a"}}\n\n',
		'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":2,"item":{"type":"function_call","call_id":"call_b","name":"b"}}\n\n',
		'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","output_index":7,"delta":"A"}\n\n',
		'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","output_index":2,"delta":"B"}\n\n',
		'event: response.completed\ndata: {"type":"response.completed","response":{}}\n\n',
	])
	const deltas = events.filter((event) => event.data !== "[DONE]").map((event) =>
		JSON.parse(event.data).choices?.[0]?.delta?.tool_calls?.[0]
	).filter((call) => call?.function?.arguments)
	assertEquals(deltas, [
		{ index: 0, function: { arguments: "A" } },
		{ index: 1, function: { arguments: "B" } },
	])
})

Deno.test("openai.responses -> openai.chat: truncated stream is not forged complete", () => {
	const conv = getStreamConverter("openai.responses", "openai.chat")!
	conv.transform({
		event: "response.output_text.delta",
		data: '{"type":"response.output_text.delta","delta":"partial"}',
	})
	assertThrows(() => conv.flush(), Error, "before a terminal event")
})

Deno.test("anthropic.messages -> openai.chat: cache tokens fold into prompt_tokens", () => {
	const conv = getStreamConverter("anthropic.messages", "openai.chat")!
	const events = drive(conv, [
		'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","model":"claude","usage":{"input_tokens":10,"cache_creation_input_tokens":200,"cache_read_input_tokens":30,"output_tokens":0}}}\n\n',
		'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi"}}\n\n',
		'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}\n\n',
		'event: message_stop\ndata: {"type":"message_stop"}\n\n',
	])
	const dataEvents = events.filter((e) => e.event === undefined)
	const usageChunk = dataEvents.map((e) => e.data).map((d) =>
		d === "[DONE]" ? null : JSON.parse(d)
	)
		.find((o) => o && o.usage)
	// prompt_tokens = 10 + 200 + 30 = 240 (legacy would have reported only 10).
	assertEquals(usageChunk.usage.prompt_tokens, 240)
	assertEquals(usageChunk.usage.completion_tokens, 4)
	assertEquals(usageChunk.usage.total_tokens, 244)
	assertEquals(usageChunk.usage.prompt_tokens_details, { cached_tokens: 30 })
})

Deno.test("openai.chat -> anthropic.messages: cached tokens are split out of input_tokens", () => {
	const conv = getStreamConverter("openai.chat", "anthropic.messages")!
	const events = drive(conv, [
		'data: {"id":"c1","model":"gpt","choices":[{"index":0,"delta":{"content":"Hi"}}]}\n\n',
		'data: {"id":"c1","model":"gpt","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":10,"prompt_tokens_details":{"cached_tokens":80}}}\n\n',
		"data: [DONE]\n\n",
	])
	const usage = JSON.parse(events.find((e) => e.event === "message_delta")!.data).usage
	// OpenAI's prompt_tokens includes cached input; Anthropic's input_tokens does
	// not, and clients sum the three fields. Emitting 100 here kept the total right
	// while destroying the breakdown, so a client applying the cache-read discount
	// billed all 100 at full rate instead of 20 full + 80 discounted. The
	// non-streaming path (`anthropicUsageFromOpenAI`) has always reported 20/80;
	// usage must not depend on whether `stream` was set.
	assertEquals(usage.input_tokens, 20)
	assertEquals(usage.cache_read_input_tokens, 80)
	assertEquals(usage.output_tokens, 10)
})

Deno.test("openai.chat -> anthropic.messages: usage without a cache breakdown omits the field", () => {
	const conv = getStreamConverter("openai.chat", "anthropic.messages")!
	const events = drive(conv, [
		'data: {"id":"c1","model":"gpt","choices":[{"index":0,"delta":{"content":"Hi"}}]}\n\n',
		'data: {"id":"c1","model":"gpt","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":100,"completion_tokens":10}}\n\n',
		"data: [DONE]\n\n",
	])
	const usage = JSON.parse(events.find((e) => e.event === "message_delta")!.data).usage
	// Nothing was cached, so input_tokens is the whole prompt and the cache field
	// stays absent rather than reporting a zero the upstream never claimed.
	assertEquals(usage.input_tokens, 100)
	assertEquals(usage.cache_read_input_tokens, undefined)
})

Deno.test("openai.chat -> anthropic.messages: tool call becomes tool_use block + input_json_delta", () => {
	const conv = getStreamConverter("openai.chat", "anthropic.messages")!
	const events = drive(conv, [
		'data: {"id":"c1","model":"gpt","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"t1","function":{"name":"get","arguments":""}}]}}]}\n\n',
		'data: {"id":"c1","model":"gpt","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"q\\":1}"}}]}}]}\n\n',
		'data: {"id":"c1","model":"gpt","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
	])
	const start = events.find((e) => e.event === "content_block_start")!
	assertEquals(JSON.parse(start.data).content_block, {
		type: "tool_use",
		id: "t1",
		name: "get",
		input: {},
	})
	const jsonDelta = events.find((e) =>
		e.event === "content_block_delta" && JSON.parse(e.data).delta.type === "input_json_delta"
	)!
	assertEquals(JSON.parse(jsonDelta.data).delta.partial_json, '{"q":1}')
	const msgDelta = events.find((e) => e.event === "message_delta")!
	assertEquals(JSON.parse(msgDelta.data).delta.stop_reason, "tool_use")
})

Deno.test("openai.chat -> anthropic.messages: provider error stays an error event", () => {
	const conv = getStreamConverter("openai.chat", "anthropic.messages")!
	const events = drive(conv, [
		'data: {"error":{"message":"quota exhausted","type":"rate_limit"}}\n\n',
	])
	assertEquals(events.length, 1)
	assertEquals(events[0].event, "error")
	assertEquals(JSON.parse(events[0].data), {
		type: "error",
		error: { type: "rate_limit", message: "quota exhausted" },
	})
})

Deno.test("anthropic.messages -> openai.chat: provider error does not emit DONE", () => {
	const conv = getStreamConverter("anthropic.messages", "openai.chat")!
	const events = drive(conv, [
		'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"busy"}}\n\n',
	])
	assertEquals(events.length, 1)
	assertEquals(JSON.parse(events[0].data), {
		error: { type: "overloaded_error", message: "busy" },
	})
})

Deno.test("openai.chat -> anthropic.messages: ignores frames after DONE", () => {
	const conv = getStreamConverter("openai.chat", "anthropic.messages")!
	const events = drive(conv, [
		'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"before"}}]}\n\n',
		"data: [DONE]\n\n",
		'data: {"id":"c1","choices":[{"index":0,"delta":{"content":"late"}}]}\n\n',
	])
	const payloads = events.map((event) => event.data)
	assertEquals(payloads.some((data) => data.includes("before")), true)
	assertEquals(payloads.some((data) => data.includes("late")), false)
	assertEquals(events.filter((event) => event.event === "message_stop").length, 1)
})

Deno.test("anthropic.messages -> openai.chat: ignores frames after message_stop", () => {
	const conv = getStreamConverter("anthropic.messages", "openai.chat")!
	const events = drive(conv, [
		'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","model":"claude"}}\n\n',
		'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"before"}}\n\n',
		'event: message_stop\ndata: {"type":"message_stop"}\n\n',
		'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"late"}}\n\n',
	])
	const payloads = events.filter((event) => event.data !== "[DONE]").map((event) => event.data)
	assertEquals(payloads.some((data) => data.includes("before")), true)
	assertEquals(payloads.some((data) => data.includes("late")), false)
	assertEquals(events.filter((event) => event.data === "[DONE]").length, 1)
})

Deno.test("a delta carrying content as text parts converts rather than vanishing", () => {
	// OpenAI streams `content` as a bare string, but a relay that normalizes
	// internally from Anthropic and converts back sends text parts in the delta.
	// Read as a string only, every such chunk was dropped: the client received a
	// structurally perfect Anthropic stream — message_start, message_stop, correct
	// usage — containing no text block at all, so the answer was blank while the
	// upstream had generated and billed the whole thing.
	const conv = getStreamConverter("openai.chat", "anthropic.messages")!
	const events = drive(conv, [
		'data: {"id":"c1","model":"gpt","choices":[{"index":0,"delta":{"content":[{"type":"text","text":"part one"}]}}]}\n\n',
		'data: {"id":"c1","model":"gpt","choices":[{"index":0,"delta":{"content":[{"type":"text","text":" and two"}]}}]}\n\n',
		'data: {"id":"c1","model":"gpt","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
		"data: [DONE]\n\n",
	])
	const text = events.filter((e) => e.event === "content_block_delta")
		.map((e) => JSON.parse(e.data).delta)
		.filter((d) => d.type === "text_delta")
		.map((d) => d.text)
		.join("")
	assertEquals(text, "part one and two")
	// A non-text part has no prose to contribute and must not become "[object
	// Object]" in the middle of an answer.
	const mixed = getStreamConverter("openai.chat", "anthropic.messages")!
	const mixedEvents = drive(mixed, [
		'data: {"id":"c2","model":"gpt","choices":[{"index":0,"delta":{"content":[{"type":"text","text":"visible"},{"type":"image_url","image_url":{"url":"https://x/y.png"}}]}}]}\n\n',
		'data: {"id":"c2","model":"gpt","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
		"data: [DONE]\n\n",
	])
	const mixedText = mixedEvents.filter((e) => e.event === "content_block_delta")
		.map((e) => JSON.parse(e.data).delta)
		.filter((d) => d.type === "text_delta")
		.map((d) => d.text)
		.join("")
	assertEquals(mixedText, "visible")
})

Deno.test("streamed reasoning survives conversion in both directions", () => {
	// A reasoning model streams its chain-of-thought outside `content`, under
	// `reasoning_content` or `reasoning`. Anthropic's equivalent is a thinking
	// block. Without a mapping the visible thinking is dropped on a converted
	// stream while the non-streaming path keeps it, so the same request returns
	// reasoning or not depending only on whether the client asked to stream.
	const outbound = getStreamConverter("openai.chat", "anthropic.messages")!
	const events = drive(outbound, [
		'data: {"id":"c1","model":"m","choices":[{"index":0,"delta":{"role":"assistant"}}]}\n\n',
		'data: {"id":"c1","model":"m","choices":[{"index":0,"delta":{"reasoning_content":"step one"}}]}\n\n',
		'data: {"id":"c1","model":"m","choices":[{"index":0,"delta":{"reasoning":" step two"}}]}\n\n',
		'data: {"id":"c1","model":"m","choices":[{"index":0,"delta":{"content":"OK"}}]}\n\n',
		'data: {"id":"c1","model":"m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
		"data: [DONE]\n\n",
	])
	const starts = events.filter((e) => e.event === "content_block_start")
		.map((e) => JSON.parse(e.data).content_block.type)
	// Thinking opens before text and closes before it, matching the order
	// Anthropic emits, so a client rendering blocks in order does not interleave
	// reasoning with the answer.
	assertEquals(starts, ["thinking", "text"])

	const thinking = events.filter((e) => e.event === "content_block_delta")
		.map((e) => JSON.parse(e.data).delta)
		.filter((d) => d.type === "thinking_delta")
		.map((d) => d.thinking)
		.join("")
	// Both field spellings are accepted, because providers disagree on which.
	assertEquals(thinking, "step one step two")

	// The reverse: a thinking_delta becomes the field OpenAI clients read, never
	// folded into `content`, which would corrupt the answer.
	const inbound = getStreamConverter("anthropic.messages", "openai.chat")!
	const back = drive(inbound, [
		'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","model":"claude","usage":{"input_tokens":3}}}\n\n',
		'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
		'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"pondering"}}\n\n',
		'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"answer"}}\n\n',
	])
	const deltas = back.filter((e) => e.data !== "[DONE]")
		.map((e) => JSON.parse(e.data).choices?.[0]?.delta ?? {})
	assertEquals(deltas.some((d) => d.reasoning_content === "pondering"), true)
	assertEquals(deltas.some((d) => d.content === "answer"), true)
	assertEquals(deltas.some((d) => d.content === "pondering"), false)
})
