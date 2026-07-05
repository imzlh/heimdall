import { assertEquals } from "jsr:@std/assert"
import { SseParser } from "./sse.ts"
import { SseUsageTracker } from "./usage.ts"

Deno.test("SseParser: splits frames and joins multi-line data", () => {
	const p = new SseParser()
	const events = p.push("event: a\ndata: line1\ndata: line2\n\ndata: {\"x\":1}\n\n")
	assertEquals(events.length, 2)
	assertEquals(events[0], { event: "a", id: undefined, data: "line1\nline2" })
	assertEquals(events[1].data, '{"x":1}')
})

Deno.test("SseParser: handles CRLF and partial frames across pushes", () => {
	const p = new SseParser()
	assertEquals(p.push("data: he").length, 0) // incomplete
	const events = p.push("llo\r\n\r\n")
	assertEquals(events[0].data, "hello")
})

Deno.test("SseUsageTracker: recovers usage from residual tail frame (no trailing blank line)", () => {
	const t = new SseUsageTracker()
	// Final usage frame arrives WITHOUT a trailing blank line — legacy lost this.
	t.feed('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n')
	t.feed('data: {"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}')
	const usage = t.finish()
	assertEquals(usage, { promptTokens: 10, completionTokens: 5, totalTokens: 15 })
})

Deno.test("SseUsageTracker: merges Anthropic message_start + message_delta usage", () => {
	const t = new SseUsageTracker()
	t.feed('data: {"type":"message_start","message":{"usage":{"input_tokens":20,"output_tokens":1}}}\n\n')
	t.feed('data: {"type":"message_delta","usage":{"output_tokens":42}}\n\n')
	const usage = t.finish()
	assertEquals(usage?.promptTokens, 20)
	assertEquals(usage?.completionTokens, 42)
	assertEquals(usage?.totalTokens, 62)
})
