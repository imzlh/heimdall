import { assertEquals, assertRejects, assertStringIncludes, assertThrows } from "@std/assert"
import {
	providerErrorFromSseEvent,
	providerTerminalFromSseEvent,
	SseParser,
	StreamEventParser,
} from "./sse.ts"
import { normalizeUsage, SseUsageTracker } from "./usage.ts"
import { relayFramedWithUsage, relayWithUsage } from "./pump.ts"
import { convertStream } from "./convert.ts"
import type { StreamConverter } from "../types/sse.ts"
import type { Usage } from "../types/stats.ts"

Deno.test("SseParser: splits frames and joins multi-line data", () => {
	const p = new SseParser()
	const events = p.push('event: a\ndata: line1\ndata: line2\n\ndata: {"x":1}\n\n')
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

Deno.test("SseParser: rejects an unbounded incomplete frame", () => {
	const parser = new SseParser(8)
	assertThrows(() => parser.push("data: 123456"), Error, "SSE frame exceeds")
})

Deno.test("StreamEventParser: sse-single-line emits each data line with adjacent metadata", () => {
	const parser = new StreamEventParser("sse-single-line")
	assertEquals(parser.push("event: first\r"), [])
	assertEquals(parser.push("\nid: item-1\r\ndata: one\r\ndata: tw"), [
		{ event: "first", id: "item-1", data: "one" },
	])
	assertEquals(parser.push("o"), [])
	assertEquals(parser.flush(), { event: undefined, id: undefined, data: "two" })
})

Deno.test("StreamEventParser: ndjson emits non-empty CRLF lines and an unterminated tail", () => {
	const parser = new StreamEventParser("ndjson")
	assertEquals(parser.push('{"a":1}\r'), [{ data: '{"a":1}' }])
	assertEquals(parser.push('\n  \r\n{"b":'), [])
	assertEquals(parser.push("2}"), [])
	assertEquals(parser.flush(), { data: '{"b":2}' })
})

Deno.test("StreamEventParser: default framing limit is exactly 1 MiB", () => {
	const parser = new StreamEventParser("ndjson")
	parser.push("x".repeat(1024 * 1024))
	assertThrows(() => parser.push("x"), Error, "SSE frame exceeds")
})

Deno.test("SseParser: accepts an exact-limit frame when its blank delimiter is split", () => {
	const max = 1024 * 1024
	const prefix = 'data: {"text":"'
	const suffix = '"}'
	const line = prefix + "x".repeat(max - prefix.length - suffix.length) + suffix
	assertEquals(line.length, max)
	const parser = new SseParser(max)
	assertEquals(parser.push(line), [])
	assertEquals(parser.push("\n"), [])
	const events = parser.push("\n")
	assertEquals(events.length, 1)
	assertEquals(events[0].data.length, max - "data: ".length)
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
	t.feed(
		'data: {"type":"message_start","message":{"usage":{"input_tokens":20,"output_tokens":1}}}\n\n',
	)
	t.feed('data: {"type":"message_delta","usage":{"output_tokens":42}}\n\n')
	const usage = t.finish()
	assertEquals(usage?.promptTokens, 20)
	assertEquals(usage?.completionTokens, 42)
	assertEquals(usage?.totalTokens, 62)
})

Deno.test("normalizeUsage rejects negative counts and repairs an undersized total", () => {
	assertEquals(normalizeUsage({ prompt_tokens: -3, completion_tokens: 4, total_tokens: 1 }), {
		promptTokens: 0,
		completionTokens: 4,
		totalTokens: 4,
	})
})

Deno.test("normalizeUsage sums Anthropic cache tokens into the billed input total", () => {
	// input_tokens is independent of the two cache fields; the billed prompt
	// total is 5 + 100 + 20 = 125 (legacy read only input_tokens=5).
	assertEquals(
		normalizeUsage({
			input_tokens: 5,
			cache_creation_input_tokens: 100,
			cache_read_input_tokens: 20,
			output_tokens: 8,
		}),
		{ promptTokens: 125, completionTokens: 8, totalTokens: 133, cachedPromptTokens: 20 },
	)
})

Deno.test("normalizeUsage records OpenAI cached_tokens without re-adding them", () => {
	// OpenAI prompt_tokens already includes cached tokens; cachedPromptTokens is
	// recorded for observability but not summed on top.
	assertEquals(
		normalizeUsage({
			prompt_tokens: 50,
			completion_tokens: 10,
			total_tokens: 60,
			prompt_tokens_details: { cached_tokens: 40 },
		}),
		{ promptTokens: 50, completionTokens: 10, totalTokens: 60, cachedPromptTokens: 40 },
	)
})

Deno.test("SseUsageTracker: counts Anthropic cache tokens across message_start/delta", () => {
	const t = new SseUsageTracker()
	t.feed(
		'data: {"type":"message_start","message":{"usage":' +
			'{"input_tokens":10,"cache_creation_input_tokens":200,' +
			'"cache_read_input_tokens":30,"output_tokens":1}}}\n\n',
	)
	t.feed('data: {"type":"message_delta","usage":{"output_tokens":42}}\n\n')
	const usage = t.finish()
	assertEquals(usage?.promptTokens, 240) // 10 + 200 + 30
	assertEquals(usage?.completionTokens, 42)
	assertEquals(usage?.totalTokens, 282)
	assertEquals(usage?.cachedPromptTokens, 30)
})

Deno.test("provider error detection ignores a nullable success-field", () => {
	assertEquals(providerErrorFromSseEvent({ data: '{"error":null,"choices":[]}' }), undefined)
	assertEquals(providerErrorFromSseEvent({ data: '{"error":"   "}' }), undefined)
	assertEquals(
		providerErrorFromSseEvent({ data: '{"error":{"message":"failed"}}' })?.providerMessage,
		"failed",
	)
})

Deno.test("provider terminal detection covers OpenAI, Anthropic, and Responses events", () => {
	assertEquals(providerTerminalFromSseEvent({ data: "[DONE]" }), "complete")
	assertEquals(
		providerTerminalFromSseEvent({
			event: "message_stop",
			data: '{"type":"message_stop"}',
		}),
		"complete",
	)
	assertEquals(
		providerTerminalFromSseEvent({ data: '{"type":"response.completed","response":{}}' }),
		"complete",
	)
	assertEquals(
		providerTerminalFromSseEvent({
			data: '{"type":"response.failed","response":{"error":{"message":"bad"}}}',
		}),
		"error",
	)
})

Deno.test("relayWithUsage reports upstream errors exactly once", async () => {
	const reasons: string[] = []
	const upstream = new ReadableStream<Uint8Array>({
		pull(controller) {
			controller.error(new Error("broken"))
		},
	})
	const relayed = relayWithUsage(upstream, {
		onComplete: (_usage, reason) => {
			reasons.push(reason)
		},
	})
	await assertRejects(() => new Response(relayed).arrayBuffer(), Error, "broken")
	assertEquals(reasons, ["error"])
})

Deno.test("relayWithUsage propagates caller abort after the first frame", async () => {
	let cancelCount = 0
	const reasons: string[] = []
	const abortReason = new Error("client left")
	const signalController = new AbortController()
	const upstream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(
				'data: {"choices":[{"delta":{"content":"one"}}]}\n\n' +
					'data: {"choices":[{"delta":{"content":"two"}}]}\n\n',
			))
		},
		cancel() {
			cancelCount++
		},
	})
	const reader = relayWithUsage(
		upstream,
		{
			onComplete: (_usage, reason) => {
				reasons.push(reason)
			},
		},
		1_000,
		signalController.signal,
	).getReader()

	assertEquals(
		new TextDecoder().decode((await reader.read()).value),
		'data: {"choices":[{"delta":{"content":"one"}}]}\n\n',
	)
	signalController.abort(abortReason)
	await assertRejects(() => reader.read(), Error, "client left")
	assertEquals(cancelCount, 1)
	assertEquals(reasons, ["cancel"])
})

Deno.test("relayFramedWithUsage propagates caller abort after the first NDJSON frame", async () => {
	let cancelCount = 0
	const reasons: string[] = []
	const abortReason = new Error("client left")
	const signalController = new AbortController()
	const upstream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode('{"delta":"one"}\n{"delta":"two"}\n'))
		},
		cancel() {
			cancelCount++
		},
	})
	const reader = relayFramedWithUsage(
		upstream,
		{
			onComplete: (_usage, reason) => {
				reasons.push(reason)
			},
		},
		"ndjson",
		1_000,
		signalController.signal,
	).getReader()

	assertEquals(
		new TextDecoder().decode((await reader.read()).value),
		'data: {"delta":"one"}\n\n',
	)
	signalController.abort(abortReason)
	await assertRejects(() => reader.read(), Error, "client left")
	assertEquals(cancelCount, 1)
	assertEquals(reasons, ["cancel"])
})

Deno.test("relayWithUsage cancels a stalled upstream after its idle timeout", async () => {
	let cancelled = false
	const upstream = new ReadableStream<Uint8Array>({
		pull: () => new Promise(() => {}),
		cancel() {
			cancelled = true
		},
	})
	const relayed = relayWithUsage(upstream, { onComplete: () => {} }, 10)
	await assertRejects(() => new Response(relayed).arrayBuffer(), Error, "idle timeout")
	assertEquals(cancelled, true)
})

Deno.test("relayWithUsage bounds a slowly dripped incomplete frame", async () => {
	let cancelled = false
	let chunks = 0
	const upstream = new ReadableStream<Uint8Array>({
		async pull(controller) {
			if (chunks >= 20) return await new Promise(() => {})
			await new Promise((resolve) => setTimeout(resolve, 10))
			if (!cancelled) controller.enqueue(new TextEncoder().encode("x"))
			chunks++
		},
		cancel() {
			cancelled = true
		},
	})
	const started = performance.now()
	await assertRejects(
		() => new Response(relayWithUsage(upstream, { onComplete: () => {} }, 40)).arrayBuffer(),
		Error,
		"idle timeout",
	)
	assertEquals(performance.now() - started < 150, true)
	assertEquals(cancelled, true)
})

Deno.test("empty byte streams report one error terminal without flushing conversion", async () => {
	for (const mode of ["sse", "ndjson", "convert"] as const) {
		const reasons: string[] = []
		const errors: string[] = []
		let flushes = 0
		const callbacks = {
			onComplete: (_usage: unknown, reason: string) => {
				reasons.push(reason)
			},
			onError: (error: unknown) => errors.push(String(error)),
		}
		const upstream = new Response("").body!
		const relayed = mode === "sse"
			? relayWithUsage(upstream, callbacks)
			: mode === "ndjson"
			? relayFramedWithUsage(upstream, callbacks, "ndjson")
			: convertStream(upstream, {
				transform: () => [],
				flush: () => {
					flushes++
					return ["data: should-not-flush\n\n"]
				},
			}, callbacks)

		assertEquals(await new Response(relayed).text(), "")
		assertEquals(reasons, ["error"], mode)
		assertEquals(errors.length, 1, mode)
		assertStringIncludes(errors[0], "ended without data")
		assertEquals(flushes, 0, mode)
	}
})

Deno.test("relayWithUsage preserves provider error frames and reports an error terminal", async () => {
	const frame = 'data: {"error":{"message":"quota exhausted","type":"rate_limit"}}\n\n'
	const reasons: string[] = []
	const errors: string[] = []
	const upstream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(frame))
		},
	})
	const body = await new Response(relayWithUsage(upstream, {
		onComplete: (_usage, reason) => {
			reasons.push(reason)
		},
		onError: (error) => errors.push(String(error)),
	})).text()
	assertEquals(body, frame)
	assertEquals(reasons, ["error"])
	assertStringIncludes(errors[0], "quota exhausted")
})

Deno.test("relayWithUsage drops frames after a provider error in the same chunk", async () => {
	const normal = 'data: {"delta":"before"}\n\n'
	const error = 'event: error\ndata: {"error":{"message":"capacity"}}\n\n'
	const late = 'data: {"delta":"after"}\n\n'
	const done = "data: [DONE]\n\n"
	let cancelCount = 0
	const reasons: string[] = []
	const upstream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(normal + error + late + done))
		},
		cancel() {
			cancelCount++
		},
	})

	const body = await new Response(relayWithUsage(upstream, {
		onComplete: (_usage, reason) => {
			reasons.push(reason)
		},
	})).text()

	assertEquals(body, normal + error)
	assertEquals(cancelCount, 1)
	assertEquals(reasons, ["error"])
})

Deno.test("relayWithUsage closes at OpenAI DONE and drops a same-chunk tail", async () => {
	const normal = 'data: {"choices":[{"delta":{"content":"before"}}]}\n\n'
	const done = "data: [DONE]\n\n"
	const late = 'data: {"choices":[{"delta":{"content":"late"}}]}\n\n'
	let cancelCount = 0
	const reasons: string[] = []
	const upstream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(normal + done + late))
			// Deliberately leave the body open. The logical terminal must close it.
		},
		cancel() {
			cancelCount++
		},
	})

	const body = await new Response(relayWithUsage(upstream, {
		onComplete: (_usage, reason) => {
			reasons.push(reason)
		},
	}, 1_000)).text()
	assertEquals(body, normal + done)
	assertEquals(cancelCount, 1)
	assertEquals(reasons, ["complete"])
})

Deno.test("relayWithUsage closes at Responses completion without waiting for EOF", async () => {
	const completed =
		'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r1"}}\n\n'
	const late =
		'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"late"}\n\n'
	let cancelled = false
	const reasons: string[] = []
	const upstream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(completed + late))
		},
		cancel() {
			cancelled = true
		},
	})
	const body = await new Response(relayWithUsage(upstream, {
		onComplete: (_usage, reason) => {
			reasons.push(reason)
		},
	}, 1_000)).text()
	assertEquals(body, completed)
	assertEquals(cancelled, true)
	assertEquals(reasons, ["complete"])
})

Deno.test("relayWithUsage accepts an exact-limit JSON frame split before its delimiter", async () => {
	const max = 1024 * 1024
	const prefix = 'data: {"text":"'
	const suffix = '"}'
	const line = prefix + "x".repeat(max - prefix.length - suffix.length) + suffix
	const reasons: string[] = []
	const upstream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(line))
			controller.enqueue(new TextEncoder().encode("\n"))
			controller.enqueue(new TextEncoder().encode("\n"))
			controller.close()
		},
	})
	const body = await new Response(relayWithUsage(upstream, {
		onComplete: (_usage, reason) => {
			reasons.push(reason)
		},
	})).text()
	assertEquals(body.length, max + 2)
	assertEquals(reasons, ["complete"])
})

Deno.test("provider streams reject malformed JSON data instead of reporting success", async () => {
	for (const framing of ["sse", "ndjson"] as const) {
		const reasons: string[] = []
		const errors: string[] = []
		const input = framing === "sse" ? "data: not-json\n\n" : "not-json\n"
		const upstream = new Response(input).body!
		const relayed = relayFramedWithUsage(upstream, {
			onComplete: (_usage, reason) => {
				reasons.push(reason)
			},
			onError: (error) => errors.push(String(error)),
		}, framing)
		await assertRejects(
			() => new Response(relayed).arrayBuffer(),
			Error,
			"data is not valid JSON",
		)
		assertEquals(reasons, ["error"], framing)
		assertEquals(errors.length, 1, framing)
	}
})

Deno.test("non-SSE bodies and comment-only streams cannot become successful relays", async () => {
	for (const input of ["<html>blocked</html>", ": keepalive\n\n", "unknown: value\n\n"]) {
		const reasons: string[] = []
		const errors: string[] = []
		const body = await new Response(relayWithUsage(new Response(input).body!, {
			onComplete: (_usage, reason) => {
				reasons.push(reason)
			},
			onError: (error) => errors.push(String(error)),
		})).text()
		// Complete keepalive frames may already have been transparently forwarded;
		// the important invariant is that EOF without a data event is not success.
		assertEquals(body, input.includes("\n\n") ? input : "")
		assertEquals(reasons, ["error"])
		assertEquals(errors.length, 1)
		assertStringIncludes(errors[0], "ended without data events")
	}
})

Deno.test("relayFramedWithUsage normalizes single-line SSE and preserves usage metadata", async () => {
	const chunks = [
		"event: message_delta\r",
		'\nid: usage-1\r\ndata: {"usage":{"input_tokens":8,"output_tokens":3}}\r\n',
		'data: {"delta":{"text":"ok"}}',
	]
	let usage: unknown
	const upstream = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk))
			controller.close()
		},
	})
	const body = await new Response(relayFramedWithUsage(upstream, {
		onComplete: (found, reason) => {
			usage = { found, reason }
		},
	}, "sse-single-line")).text()
	assertEquals(
		body,
		'event: message_delta\nid: usage-1\ndata: {"usage":{"input_tokens":8,"output_tokens":3}}\n\n' +
			'data: {"delta":{"text":"ok"}}\n\n',
	)
	assertEquals(usage, {
		found: { promptTokens: 8, completionTokens: 3, totalTokens: 11 },
		reason: "complete",
	})
})

Deno.test("normalized relay and conversion preserve UTF-8 split at every byte boundary", async () => {
	const json = '{"id":"c1","choices":[{"delta":{"content":"汉字🙂"}}]}'
	const bytes = new TextEncoder().encode(`${json}\n[DONE]\n`)
	const source = () =>
		new ReadableStream<Uint8Array>({
			start(controller) {
				for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
				controller.close()
			},
		})

	const relayed = await new Response(relayFramedWithUsage(
		source(),
		{ onComplete: () => {} },
		"ndjson",
	)).text()
	assertEquals(relayed, `data: ${json}\n\ndata: [DONE]\n\n`)

	const converter = (await import("../core/convert/stream.ts"))
		.getStreamConverter("openai.chat", "anthropic.messages")!
	const converted = await new Response(convertStream(
		source(),
		converter,
		{ onComplete: () => {} },
		undefined,
		"ndjson",
	)).text()
	assertStringIncludes(converted, '"text":"汉字🙂"')
	assertStringIncludes(converted, "event: message_stop")
})

Deno.test("relayFramedWithUsage forwards a normalized NDJSON provider error then stops", async () => {
	let cancelled = false
	const reasons: string[] = []
	const errors: string[] = []
	const upstream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(
				'{"usage":{"prompt_tokens":2,"completion_tokens":1}}\n' +
					'{"error":{"message":"capacity"}}\n' +
					'{"later":true}\n',
			))
		},
		cancel() {
			cancelled = true
		},
	})
	const body = await new Response(relayFramedWithUsage(upstream, {
		onComplete: (usage, reason) => {
			reasons.push(`${reason}:${usage?.totalTokens}`)
		},
		onError: (error) => errors.push(String(error)),
	}, "ndjson")).text()
	assertEquals(
		body,
		'data: {"usage":{"prompt_tokens":2,"completion_tokens":1}}\n\n' +
			'data: {"error":{"message":"capacity"}}\n\n',
	)
	assertEquals(cancelled, true)
	assertEquals(reasons, ["error:3"])
	assertEquals(errors.length, 1)
	assertStringIncludes(errors[0], "capacity")
})

Deno.test("relayFramedWithUsage stops at Anthropic message_stop and drops late lines", async () => {
	let cancelled = false
	const reasons: string[] = []
	const upstream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(
				'event: message_stop\ndata: {"type":"message_stop"}\n' +
					'data: {"type":"content_block_delta","delta":{"text":"late"}}\n',
			))
		},
		cancel() {
			cancelled = true
		},
	})
	const body = await new Response(relayFramedWithUsage(
		upstream,
		{
			onComplete: (_usage, reason) => {
				reasons.push(reason)
			},
		},
		"sse-single-line",
		1_000,
	)).text()
	assertEquals(body, 'event: message_stop\ndata: {"type":"message_stop"}\n\n')
	assertEquals(cancelled, true)
	assertEquals(reasons, ["complete"])
})

Deno.test("relayFramedWithUsage reports NDJSON cancellation exactly once", async () => {
	let upstreamCancelled = false
	const reasons: string[] = []
	const upstream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode('{"delta":"one"}\n'))
		},
		cancel() {
			upstreamCancelled = true
		},
	})
	const reader = relayFramedWithUsage(upstream, {
		onComplete: (_usage, reason) => {
			reasons.push(reason)
		},
	}, "ndjson").getReader()
	assertEquals(new TextDecoder().decode((await reader.read()).value), 'data: {"delta":"one"}\n\n')
	await reader.cancel("client left")
	assertEquals(upstreamCancelled, true)
	assertEquals(reasons, ["cancel"])
})

Deno.test("relayFramedWithUsage reports NDJSON upstream failures exactly once", async () => {
	const reasons: string[] = []
	const errors: string[] = []
	const upstream = new ReadableStream<Uint8Array>({
		pull(controller) {
			controller.error(new Error("ndjson broke"))
		},
	})
	const relayed = relayFramedWithUsage(upstream, {
		onComplete: (_usage, reason) => {
			reasons.push(reason)
		},
		onError: (error) => errors.push(String(error)),
	}, "ndjson")
	await assertRejects(() => new Response(relayed).arrayBuffer(), Error, "ndjson broke")
	assertEquals(reasons, ["error"])
	assertEquals(errors.length, 1)
})

Deno.test("stream framing buffer overflow still reports one error terminal", async () => {
	for (const framing of ["sse", "ndjson"] as const) {
		const reasons: string[] = []
		const errors: string[] = []
		const line = framing === "sse"
			? `data: ${"x".repeat(1024 * 1024 + 1)}`
			: "x".repeat(1024 * 1024 + 1)
		const upstream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(line))
				controller.close()
			},
		})
		const relayed = relayFramedWithUsage(upstream, {
			onComplete: (_usage, reason) => {
				reasons.push(reason)
			},
			onError: (error) => errors.push(String(error)),
		}, framing)
		await assertRejects(() => new Response(relayed).arrayBuffer(), Error, "buffer limit")
		assertEquals(reasons, ["error"])
		assertEquals(errors.length, 1)
	}
})

Deno.test("a single NDJSON chunk can contain many short events", async () => {
	const eventCount = 150_000
	const payload = "{}\n".repeat(eventCount)
	const source = () =>
		new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(payload))
				controller.close()
			},
		})

	let relayReason = ""
	const relayed = await new Response(relayFramedWithUsage(source(), {
		onComplete: (_usage, reason) => {
			relayReason = reason
		},
	}, "ndjson")).text()
	assertEquals(relayed.length, "data: {}\n\n".length * eventCount)
	assertEquals(relayReason, "complete")

	let transformed = 0
	const converter: StreamConverter = {
		transform: () => {
			transformed++
			return []
		},
		flush: () => [],
	}
	await new Response(convertStream(
		source(),
		converter,
		{ onComplete: () => {} },
		undefined,
		"ndjson",
	)).arrayBuffer()
	assertEquals(transformed, eventCount)
})

Deno.test("cross-protocol conversion honors output backpressure for a large input chunk", async () => {
	let transformed = 0
	let started!: () => void
	const firstWrite = new Promise<void>((resolve) => started = resolve)
	let release!: () => void
	const blocked = new Promise<void>((resolve) => release = resolve)
	const converter: StreamConverter = {
		transform: () => {
			transformed++
			return ["data: ok\n\n"]
		},
		flush: () => [],
	}
	const payload = Array.from({ length: 100 }, (_, i) => `{"n":${i}}`).join("\n") + "\n"
	const upstream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(payload))
			controller.close()
		},
	})
	const converted = convertStream(
		upstream,
		converter,
		{ onComplete: () => {} },
		undefined,
		"ndjson",
	)
	const piping = converted.pipeTo(
		new WritableStream<Uint8Array>({
			write: async () => {
				started()
				await blocked
			},
		}),
	)
	await firstWrite
	assertEquals(transformed < 100, true)
	release()
	await piping
})

Deno.test("convertStream reports client cancellation exactly once", async () => {
	const reasons: string[] = []
	const upstream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode('data: {"x":1}\n\n'))
		},
	})
	const converter: StreamConverter = {
		transform: () => ["data: ok\n\n"],
		flush: () => [],
	}
	const converted = convertStream(upstream, converter, {
		onComplete: (_usage, reason) => {
			reasons.push(reason)
		},
	})
	const reader = converted.getReader()
	await reader.read()
	await reader.cancel("client left")
	assertEquals(reasons, ["cancel"])
})

Deno.test("convertStream propagates caller abort after the first frame", async () => {
	let cancelCount = 0
	const reasons: string[] = []
	const abortReason = new Error("client left")
	const signalController = new AbortController()
	const upstream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(
				'data: {"delta":"one"}\n\n' + 'data: {"delta":"two"}\n\n',
			))
		},
		cancel() {
			cancelCount++
		},
	})
	const converter: StreamConverter = {
		transform: (event) => [`data: converted-${event.data}\n\n`],
		flush: () => [],
	}
	const reader = convertStream(
		upstream,
		converter,
		{
			onComplete: (_usage, reason) => {
				reasons.push(reason)
			},
		},
		1_000,
		"sse",
		signalController.signal,
	).getReader()

	assertEquals(
		new TextDecoder().decode((await reader.read()).value),
		'data: converted-{"delta":"one"}\n\n',
	)
	signalController.abort(abortReason)
	await assertRejects(() => reader.read(), Error, "client left")
	assertEquals(cancelCount, 1)
	assertEquals(reasons, ["cancel"])
})

Deno.test("convertStream converts provider error frames and does not report success", async () => {
	const reasons: string[] = []
	const upstream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(
				'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"busy"}}\n\n',
			))
		},
	})
	const converter = (await import("../core/convert/stream.ts"))
		.getStreamConverter("anthropic.messages", "openai.chat")!
	const body = await new Response(convertStream(upstream, converter, {
		onComplete: (_usage, reason) => {
			reasons.push(reason)
		},
	})).text()
	assertStringIncludes(body, '"message":"busy"')
	assertEquals(body.includes("[DONE]"), false)
	assertEquals(reasons, ["error"])
})

Deno.test("convertStream closes at Anthropic message_stop and suppresses late frames", async () => {
	let cancelled = false
	const reasons: string[] = []
	const upstream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(
				'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","model":"claude","usage":{"input_tokens":1,"output_tokens":0}}}\n\n' +
					'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"before"}}\n\n' +
					'event: message_stop\ndata: {"type":"message_stop"}\n\n' +
					'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"late"}}\n\n',
			))
		},
		cancel() {
			cancelled = true
		},
	})
	const converter = (await import("../core/convert/stream.ts"))
		.getStreamConverter("anthropic.messages", "openai.chat")!
	const body = await new Response(convertStream(upstream, converter, {
		onComplete: (_usage, reason) => {
			reasons.push(reason)
		},
	}, 1_000)).text()
	assertStringIncludes(body, '"content":"before"')
	assertEquals(body.includes('"content":"late"'), false)
	assertEquals(body.match(/data: \[DONE\]/g)?.length, 1)
	assertEquals(cancelled, true)
	assertEquals(reasons, ["complete"])
})

Deno.test("convertStream accepts NDJSON framing in its fifth argument", async () => {
	const seen: string[] = []
	const converter: StreamConverter = {
		transform(event) {
			seen.push(event.data)
			return [`data: converted-${event.data}\n\n`]
		},
		flush: () => [],
	}
	const upstream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode('{"n":1}\n{"n":'))
			controller.enqueue(new TextEncoder().encode("2}"))
			controller.close()
		},
	})
	const body = await new Response(convertStream(
		upstream,
		converter,
		{ onComplete: () => {} },
		undefined,
		"ndjson",
	)).text()
	assertEquals(seen, ['{"n":1}', '{"n":2}'])
	assertEquals(body, 'data: converted-{"n":1}\n\ndata: converted-{"n":2}\n\n')
})

Deno.test("a stream carrying only the terminal sentinel is not a success", async () => {
	// An upstream that answers with nothing but `data: [DONE]` produced no output,
	// so booking it as a success cleared its failure count and kept it winning
	// selection while serving empty responses. The sentinel is framing, not
	// content, so it must not satisfy the zero-content guard.
	const reasons: string[] = []
	const relayed = relayWithUsage(
		new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"))
				controller.close()
			},
		}),
		{
			onComplete: (_usage, reason) => {
				reasons.push(reason)
			},
		},
	)
	await new Response(relayed).text()
	assertEquals(reasons, ["error"])
})

/**
 * Upstream delivers content, a usage frame and its terminal sentinel in a single
 * transport chunk; the client reads one frame and hangs up. Every relay variant
 * must bill the same tokens for this, because the provider generated and charged
 * for them regardless of which relay the gateway happened to pick.
 */
const CANCEL_AFTER_USAGE_CHUNK = 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n' +
	'data: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":500,"total_tokens":1500}}\n\n' +
	"data: [DONE]\n\n"

function usageChunkUpstream(chunk = CANCEL_AFTER_USAGE_CHUNK): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(chunk))
		},
	})
}

function passthroughConverter(): StreamConverter {
	return {
		transform: (event) => [`data: converted-${event.data}\n\n`],
		flush: () => [],
	}
}

Deno.test("convertStream bills usage already received when the client cancels the reader", async () => {
	const results: { usage: Usage | undefined; reason: string }[] = []
	const reader = convertStream(usageChunkUpstream(), passthroughConverter(), {
		onComplete: (usage, reason) => {
			results.push({ usage, reason })
		},
	}).getReader()
	await reader.read()
	await reader.cancel("client left")
	assertEquals(results.length, 1)
	assertEquals(results[0].reason, "complete")
	assertEquals(results[0].usage, {
		promptTokens: 1000,
		completionTokens: 500,
		totalTokens: 1500,
	})
})

Deno.test("convertStream bills usage already received when the caller aborts", async () => {
	const results: { usage: Usage | undefined; reason: string }[] = []
	const abort = new AbortController()
	const reader = convertStream(
		usageChunkUpstream(),
		passthroughConverter(),
		{
			onComplete: (usage, reason) => {
				results.push({ usage, reason })
			},
		},
		1_000,
		"sse",
		abort.signal,
	).getReader()
	await reader.read()
	abort.abort(new Error("client left"))
	await assertRejects(() => reader.read(), Error, "client left")
	assertEquals(results.length, 1)
	assertEquals(results[0].reason, "complete")
	assertEquals(results[0].usage, {
		promptTokens: 1000,
		completionTokens: 500,
		totalTokens: 1500,
	})
})

Deno.test("all relay variants agree on usage and terminal for a cancel after usage arrives", async () => {
	const seen: { relay: string; usage: Usage | undefined; reason: string }[] = []
	const record = (relay: string) => ({
		onComplete: (usage: Usage | undefined, reason: string) => {
			seen.push({ relay, usage, reason })
		},
	})

	const passthrough = relayWithUsage(usageChunkUpstream(), record("relayWithUsage")).getReader()
	await passthrough.read()
	await passthrough.cancel("client left")

	const framed = relayFramedWithUsage(
		usageChunkUpstream(),
		record("relayFramedWithUsage"),
		"sse",
	).getReader()
	await framed.read()
	await framed.cancel("client left")

	const converted = convertStream(
		usageChunkUpstream(),
		passthroughConverter(),
		record("convertStream"),
	).getReader()
	await converted.read()
	await converted.cancel("client left")

	assertEquals(seen.length, 3)
	for (const entry of seen) {
		assertEquals(entry.reason, "complete", `${entry.relay} terminal`)
		assertEquals(entry.usage, {
			promptTokens: 1000,
			completionTokens: 500,
			totalTokens: 1500,
		}, `${entry.relay} usage`)
	}
})

Deno.test("convertStream keeps an upstream error terminal when the client cancels", async () => {
	// A buffered `[DONE]` must never launder a failure that arrived before it into
	// a success, which would book tokens for a broken response and clear the
	// channel's failure count.
	const results: { usage: Usage | undefined; reason: string }[] = []
	const upstream = usageChunkUpstream(
		'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n' +
			'data: {"error":{"message":"upstream exploded"}}\n\n' +
			"data: [DONE]\n\n",
	)
	const reader = convertStream(upstream, passthroughConverter(), {
		onComplete: (usage, reason) => {
			results.push({ usage, reason })
		},
		onError: () => {},
	}).getReader()
	await reader.read()
	await reader.cancel("client left")
	assertEquals(results.length, 1)
	assertEquals(results[0].reason, "error")
})

Deno.test("a converted stream cut off mid-answer is not a success in any relay", async () => {
	// Chat chunks, then a clean EOF with no finish_reason, no usage and no
	// sentinel: the answer was truncated. `convertStream` used to finalize this as
	// `complete`, which cleared the channel's consecutive-failure count and booked a
	// success for a response the client received half-written — while the two
	// passthrough relays already called it an error. Hard rule #2 says the outcome
	// cannot depend on which relay the route happened to pick.
	const truncated = 'data: {"choices":[{"delta":{"content":"half an ans"}}]}\n\n'
	const source = () =>
		new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(truncated))
				controller.close()
			},
		})

	const seen: { relay: string; reason: string; errors: string[] }[] = []
	const record = (relay: string) => {
		const errors: string[] = []
		seen.push({ relay, reason: "", errors })
		return {
			onComplete: (_usage: Usage | undefined, reason: string) => {
				seen[seen.length - 1].reason = reason
			},
			onError: (error: unknown) => errors.push(String(error)),
		}
	}

	await new Response(relayWithUsage(source(), record("relayWithUsage"))).text()
	await new Response(relayFramedWithUsage(source(), record("relayFramedWithUsage"), "sse")).text()
	const converted = await new Response(
		convertStream(source(), passthroughConverter(), record("convertStream")),
	).text()

	assertEquals(seen.length, 3)
	for (const entry of seen) {
		assertEquals(entry.reason, "error", `${entry.relay} terminal`)
		assertEquals(entry.errors.length, 1, `${entry.relay} errors`)
		assertStringIncludes(entry.errors[0], "ended before completing")
	}
	// The converter's closing frames are never flushed for a truncated stream:
	// inventing the client protocol's terminal marker would tell the client a
	// half-written answer had finished, which the passthrough relays cannot do.
	assertEquals(converted, 'data: converted-{"choices":[{"delta":{"content":"half an ans"}}]}\n\n')
})
