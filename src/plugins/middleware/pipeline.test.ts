import { assertEquals, assertRejects } from "@std/assert"
import type { SourceExecutor } from "../source/index.ts"
import { MiddlewareHookError, withAttemptMiddleware } from "./index.ts"

const input = {
	inbound: {
		endpoint: "openai.chat" as const,
		method: "POST",
		search: "",
		headers: new Headers(),
		bodyBytes: new TextEncoder().encode('{"model":"m"}'),
		model: "m",
		stream: false,
	},
	route: undefined as never,
}

Deno.test("attempt middleware preserves deterministic nesting order", async () => {
	const calls: string[] = []
	const source: SourceExecutor = {
		id: "fixture",
		execute() {
			calls.push("source")
			return Promise.resolve({
				kind: "switch",
				failure: { status: 503 },
			})
		},
	}
	const executor = withAttemptMiddleware(source, [
		{
			id: "first",
			beforeAttempt: () => {
				calls.push("first:before")
			},
			afterResult: (_context, outcome) => {
				calls.push("first:after")
				return outcome
			},
		},
		{
			id: "second",
			beforeAttempt: () => {
				calls.push("second:before")
			},
			afterResult: (_context, outcome) => {
				calls.push("second:after")
				return outcome
			},
		},
	])
	assertEquals((await executor.execute(input)).kind, "switch")
	assertEquals(calls, [
		"first:before",
		"second:before",
		"source",
		"second:after",
		"first:after",
	])
})

Deno.test("middleware error observers cannot replace the original failure", async () => {
	const source: SourceExecutor = {
		id: "throwing",
		execute() {
			throw new Error("source failed")
		},
	}
	const executor = withAttemptMiddleware(source, [{
		id: "observer",
		onError() {
			throw new Error("observer failed")
		},
	}])
	await assertRejects(() => executor.execute(input), Error, "source failed")
})

Deno.test("response middleware rewrites a non-stream response without buffering in the pipeline", async () => {
	const source: SourceExecutor = {
		id: "json-fixture",
		execute() {
			return Promise.resolve({
				kind: "success",
				response: Response.json({ value: "before" }),
				target: "openai.chat",
				stream: false,
				framing: "sse",
			})
		},
	}
	const executor = withAttemptMiddleware(source, [{
		id: "rewrite-response",
		transformBody: (_context, stream) =>
			stream.pipeThrough(
				new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
					transform(chunk, controller) {
						const text = new TextDecoder().decode(chunk).replace("before", "after")
						controller.enqueue(new TextEncoder().encode(text))
					},
				}),
			),
	}])
	const outcome = await executor.execute(input)
	assertEquals(outcome.kind, "success")
	if (outcome.kind === "success") {
		assertEquals(await outcome.response.json(), { value: "after" })
	}
})

Deno.test("stream response middleware preserves pull backpressure and cancellation", async () => {
	let pulls = 0
	let cancels = 0
	const source: SourceExecutor = {
		id: "stream-fixture",
		execute() {
			return Promise.resolve({
				kind: "success",
				response: new Response(
					new ReadableStream<Uint8Array>({
						pull(controller) {
							pulls++
							controller.enqueue(new TextEncoder().encode(`chunk-${pulls}`))
						},
						cancel() {
							cancels++
						},
					}, { highWaterMark: 0 }),
				),
				target: "openai.chat",
				stream: true,
				framing: "sse",
			})
		},
	}
	const executor = withAttemptMiddleware(source, [{
		id: "stream-transform",
		transformBody: (_context, stream) =>
			stream.pipeThrough(
				new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>(
					{
						transform(chunk, controller) {
							controller.enqueue(chunk)
						},
					},
					{ highWaterMark: 1 },
					{ highWaterMark: 0 },
				),
			),
	}])
	const outcome = await executor.execute(input)
	assertEquals(outcome.kind, "success")
	if (outcome.kind !== "success") return
	assertEquals(pulls <= 1, true)
	const reader = outcome.response.body!.getReader()
	assertEquals((await reader.read()).done, false)
	assertEquals(pulls <= 2, true)
	await reader.cancel("client stopped")
	await new Promise((resolve) => setTimeout(resolve, 0))
	assertEquals(cancels, 1)
})

Deno.test("response hook failures are typed and observed once", async () => {
	let observed = 0
	const source: SourceExecutor = {
		id: "response-fixture",
		execute() {
			return Promise.resolve({
				kind: "success",
				response: Response.json({ choices: [] }),
				target: "openai.chat",
				stream: false,
				framing: "sse",
			})
		},
	}
	const executor = withAttemptMiddleware(source, [{
		id: "failing-response-hook",
		afterHeaders() {
			throw new Error("response hook failed")
		},
		onError() {
			observed++
		},
	}])
	const error = await assertRejects(
		() => executor.execute(input),
		MiddlewareHookError,
		"afterHeaders failed",
	)
	assertEquals(error.pluginId, "failing-response-hook")
	assertEquals(error.hook, "afterHeaders")
	assertEquals(observed, 1)
})
