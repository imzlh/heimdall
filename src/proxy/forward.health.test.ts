import {
	assertEquals,
	assertExists,
	assertLess,
	assertRejects,
	assertStringIncludes,
} from "@std/assert"
import { setKvForTesting } from "../store/kv.ts"
import { getHealth, setHealth, upsertChannel } from "../store/channels.ts"
import type { Channel } from "../types/channel.ts"
import {
	bestEffortHealthUpdate,
	createBestEffortHealthSink,
	drainHealthSinkForTesting,
	forwardInference,
	type ForwardOutcome,
	withRouteSelectionDeadline,
} from "./forward.ts"
import { parseInbound } from "./request.ts"

const encoder = new TextEncoder()

Deno.test("best-effort health sink bounds running and queued actions", async () => {
	const releases: Array<() => void> = []
	let started = 0
	let dropReports = 0
	const sink = createBestEffortHealthSink({
		concurrency: 2,
		maxPending: 3,
		onDrop: () => dropReports++,
	})
	const actions = Array.from(
		{ length: 10 },
		() =>
			sink.enqueue(() => {
				started++
				return new Promise<void>((resolve) => releases.push(resolve))
			}),
	)

	assertEquals(sink.snapshot(), { active: 2, queued: 1, dropped: 7 })
	assertEquals(started, 2)
	assertEquals(dropReports, 7)
	while (sink.snapshot().active > 0 || sink.snapshot().queued > 0) {
		for (const release of releases.splice(0)) release()
		await new Promise((resolve) => setTimeout(resolve, 0))
	}
	await Promise.all(actions)
	assertEquals(started, 3)
	assertEquals(sink.snapshot(), { active: 0, queued: 0, dropped: 7 })
})

Deno.test("bestEffortHealthUpdate bounds a stalled control-plane write", async () => {
	let release!: () => void
	const started = performance.now()
	await bestEffortHealthUpdate(
		() => new Promise<void>((resolve) => release = resolve),
		{ channel: "stalled" },
		5,
	)
	assertLess(performance.now() - started, 100)
	release()
	await new Promise((resolve) => setTimeout(resolve, 0))
})

Deno.test("withRouteSelectionDeadline bounds a stalled control-plane read", async () => {
	const started = performance.now()
	await assertRejects(
		() => withRouteSelectionDeadline(() => new Promise(() => {}), 5),
		Error,
		"upstream selection timed out",
	)
	assertLess(performance.now() - started, 100)
})

Deno.test("withRouteSelectionDeadline gives client cancellation precedence", async () => {
	const controller = new AbortController()
	const pending = withRouteSelectionDeadline(
		() => new Promise(() => {}),
		1_000,
		controller.signal,
	)
	controller.abort(new DOMException("client left", "AbortError"))
	await assertRejects(() => pending, DOMException, "client left")
})

Deno.test({
	name: "forwardInference maps a channel-store read outage to a retriable 503",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		const failing = new Proxy(kv, {
			get(target, property, receiver) {
				if (property === "list") {
					return () => {
						throw new Error("simulated channel-store outage")
					}
				}
				const value = Reflect.get(target, property, receiver)
				return typeof value === "function" ? value.bind(target) : value
			},
		}) as Deno.Kv
		setKvForTesting(failing)
		try {
			const response = await forwardInference(inbound("store-outage-model"))
			assertEquals(response.status, 503)
			assertEquals((await response.json()).error.message, "upstream selection unavailable")
		} finally {
			kv.close()
		}
	},
})

Deno.test({
	name: "forwardInference reports client cancellation while waiting for upstream headers",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		const model = "header-abort-model"
		await seedChannels(kv, model)
		const originalFetch = globalThis.fetch
		globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
			new Promise<Response>((_resolve, reject) => {
				const signal = init?.signal
				const abort = () =>
					reject(signal?.reason ?? new DOMException("Aborted", "AbortError"))
				if (signal?.aborted) abort()
				else signal?.addEventListener("abort", abort, { once: true })
			})) as typeof fetch
		const controller = new AbortController()
		try {
			const pending = forwardInference(inbound(model), {}, { signal: controller.signal })
			setTimeout(() => controller.abort(), 5)
			const response = await pending
			assertEquals(response.status, 499)
		} finally {
			globalThis.fetch = originalFetch
			kv.close()
		}
	},
})

Deno.test({
	name: "forwardInference cancels an active stream without penalizing the channel",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		const model = "stream-abort-model"
		await seedChannels(kv, model)
		await setHealth({
			channelId: "health-0",
			status: "available",
			consecutiveFailures: 0,
		})
		const originalFetch = globalThis.fetch
		let cancelCount = 0
		let sourceController: ReadableStreamDefaultController<Uint8Array> | undefined
		globalThis.fetch = (() =>
			Promise.resolve(
				new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							sourceController = controller
							controller.enqueue(encoder.encode(
								'data: {"choices":[{"delta":{"content":"one"}}]}\n\n' +
									'data: {"choices":[{"delta":{"content":"two"}}]}\n\n',
							))
							// Keep the source open so only caller cancellation can end it.
						},
						cancel() {
							cancelCount++
						},
					}),
					{ headers: { "content-type": "text/event-stream" } },
				),
			)) as typeof fetch
		const signalController = new AbortController()
		try {
			const outcomes: ForwardOutcome[] = []
			const response = await forwardInference(
				inbound(model, true),
				{
					onResult: (outcome) => {
						outcomes.push(outcome)
					},
				},
				{ signal: signalController.signal },
			)
			assertEquals(response.status, 200)
			const reader = response.body!.getReader()
			assertStringIncludes(
				new TextDecoder().decode((await reader.read()).value),
				'"content":"one"',
			)

			signalController.abort(new Error("client left"))
			await assertRejects(() => reader.read(), Error, "client left")
			assertEquals(cancelCount, 1)
			assertEquals(outcomes.map(({ status, terminal }) => ({ status, terminal })), [{
				status: 499,
				terminal: "client_cancel",
			}])
			const health = await getHealth("health-0")
			assertEquals(health?.status, "available")
			assertEquals(health?.consecutiveFailures, 0)
			assertEquals(health?.lastFailureAt, undefined)
		} finally {
			if (!signalController.signal.aborted) {
				signalController.abort(new Error("test cleanup"))
			}
			try {
				sourceController?.close()
			} catch {
				// Already cancelled by the caller signal.
			}
			globalThis.fetch = originalFetch
			kv.close()
		}
	},
})

function makeChannel(id: string, model: string, priority: number): Channel {
	return {
		id,
		name: id,
		enabled: true,
		priority,
		apiKey: `key-${id}`,
		compat: {
			openai: {
				baseUrl: `https://${id}.invalid`,
				models: [model],
				onlyEndpoint: "chat",
			},
		},
		createdAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
	}
}

async function seedChannels(kv: Deno.Kv, model: string, count = 1): Promise<void> {
	setKvForTesting(kv)
	for (let i = 0; i < count; i++) {
		await upsertChannel(makeChannel(`health-${i}`, model, count - i))
	}
}

/** Keep reads available while making every health CAS write fail. */
function failHealthWrites(kv: Deno.Kv): Deno.Kv {
	return new Proxy(kv, {
		get(target, property, receiver) {
			if (property === "atomic") {
				return () => {
					throw new Error("simulated health KV outage")
				}
			}
			const value = Reflect.get(target, property, receiver)
			return typeof value === "function" ? value.bind(target) : value
		},
	}) as Deno.Kv
}

function inbound(model: string, stream = false) {
	const parsed = parseInbound({
		method: "POST",
		path: "/v1/chat/completions",
		headers: new Headers({ "content-type": "application/json" }),
		bodyBytes: encoder.encode(JSON.stringify({
			model,
			messages: [{ role: "user", content: "hello" }],
			stream,
		})),
	})
	assertExists(parsed)
	return parsed
}

async function withFailingHealth<T>(
	model: string,
	count: number,
	fn: (kv: Deno.Kv) => Promise<T>,
): Promise<T> {
	const kv = await Deno.openKv(":memory:")
	try {
		await seedChannels(kv, model, count)
		const failing = failHealthWrites(kv)
		setKvForTesting(failing)
		return await fn(kv)
	} finally {
		// Success-path health writes are fire-and-forget; let them settle before the
		// store disappears underneath them.
		await drainHealthSinkForTesting()
		kv.close()
	}
}

Deno.test({
	name: "forwardInference keeps trying candidates when health CAS fails",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const model = "health-fallback-model"
		const originalFetch = globalThis.fetch
		const calls: string[] = []
		globalThis.fetch = ((input: RequestInfo | URL) => {
			calls.push(String(input))
			return Promise.resolve(
				calls.length === 1 ? new Response("temporary outage", { status: 503 }) : new Response(
					JSON.stringify({
						id: "ok",
						choices: [{
							index: 0,
							message: { role: "assistant", content: "ok" },
							finish_reason: "stop",
						}],
					}),
					{
						status: 200,
						headers: { "content-type": "application/json" },
					},
				),
			)
		}) as typeof fetch
		try {
			const result = await withFailingHealth(model, 2, async () => forwardInference(inbound(model)))
			assertEquals(result.status, 200)
			assertEquals((await result.json()).choices[0].message.content, "ok")
			assertEquals(calls.length, 2)
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "forwardInference returns non-stream success when health persistence fails",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const model = "health-success-model"
		const originalFetch = globalThis.fetch
		globalThis.fetch = (() =>
			Promise.resolve(
				new Response(
					JSON.stringify({
						choices: [{
							index: 0,
							message: { role: "assistant", content: "ok" },
							finish_reason: "stop",
						}],
					}),
					{
						status: 200,
						headers: { "content-type": "application/json" },
					},
				),
			)) as typeof fetch
		try {
			const result = await withFailingHealth(model, 1, async () => forwardInference(inbound(model)))
			assertEquals(result.status, 200)
			assertEquals((await result.json()).choices[0].message.content, "ok")
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "forwardInference keeps body-read failure response when health persistence fails",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const model = "health-read-error-model"
		const originalFetch = globalThis.fetch
		globalThis.fetch = (() => {
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.error(new Error("upstream body broke"))
				},
			})
			return Promise.resolve(
				new Response(body, {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
			)
		}) as typeof fetch
		try {
			const outcomes: ForwardOutcome[] = []
			const result = await withFailingHealth(
				model,
				1,
				async () =>
					forwardInference(inbound(model), {
						onResult: (outcome) => {
							outcomes.push(outcome)
						},
					}),
			)
			assertEquals(result.status, 502)
			assertEquals((await result.json()).error.message, "failed to read upstream response")
			assertEquals(outcomes[0]?.terminal, "upstream_error")
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "stream completion and empty stream remain isolated from health KV failures",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const model = "health-stream-model"
		const originalFetch = globalThis.fetch
		let mode: "stream" | "empty" = "stream"
		globalThis.fetch = (() => {
			if (mode === "empty") {
				return Promise.resolve(
					new Response(null, {
						status: 200,
						headers: { "content-type": "text/event-stream" },
					}),
				)
			}
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(encoder.encode('data: {"choices":[]}' + "\n\n"))
					controller.close()
				},
			})
			return Promise.resolve(
				new Response(body, {
					status: 200,
					headers: { "content-type": "text/event-stream" },
				}),
			)
		}) as typeof fetch
		try {
			const streamText = await withFailingHealth(
				model,
				1,
				async () => {
					const streamResult = await forwardInference(inbound(model, true))
					assertEquals(streamResult.status, 200)
					return streamResult.text()
				},
			)
			assertStringIncludes(await streamText, 'data: {"choices":[]}')

			mode = "empty"
			const emptyResult = await withFailingHealth(
				model,
				1,
				async () => forwardInference(inbound(model, true)),
			)
			assertEquals(emptyResult.status, 502)
			assertEquals((await emptyResult.json()).error.message, "upstream returned empty stream")
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "logical stream terminal closes an open upstream and records health success",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		const model = "logical-terminal-model"
		await seedChannels(kv, model)
		const originalFetch = globalThis.fetch
		let cancelCount = 0
		let sourceController: ReadableStreamDefaultController<Uint8Array> | undefined
		globalThis.fetch = (() =>
			Promise.resolve(
				new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							sourceController = controller
							controller.enqueue(encoder.encode(
								'data: {"choices":[{"delta":{"content":"before"}}]}\n\n' +
									"data: [DONE]\n\n" +
									'data: {"choices":[{"delta":{"content":"late"}}]}\n\n',
							))
							// Leave the body open after the logical terminal.
						},
						cancel() {
							cancelCount++
						},
					}),
					{ headers: { "content-type": "text/event-stream" } },
				),
			)) as typeof fetch
		let timer: ReturnType<typeof setTimeout> | undefined
		try {
			const outcomes: ForwardOutcome[] = []
			const response = await forwardInference(inbound(model, true), {
				onResult: (outcome) => {
					outcomes.push(outcome)
				},
			})
			const body = await Promise.race([
				response.text(),
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => reject(new Error("logical terminal did not close")), 250)
				}),
			])
			assertStringIncludes(body, '"content":"before"')
			assertEquals(body.includes('"content":"late"'), false)
			assertEquals(cancelCount, 1)
			assertEquals(outcomes.map(({ status, terminal }) => ({ status, terminal })), [{
				status: 200,
				terminal: "success",
			}])
			// Success health writes are fire-and-forget so they never sit in the
			// response's latency tail. Wait for the sink to idle (deadline-based)
			// rather than weakening what is asserted about the persisted state.
			await drainHealthSinkForTesting()
			const health = await getHealth("health-0")
			assertEquals(health?.status, "available")
			assertExists(health?.lastSuccessAt)
		} finally {
			if (timer) clearTimeout(timer)
			try {
				sourceController?.close()
			} catch {
				// Already cancelled at the logical terminal.
			}
			globalThis.fetch = originalFetch
			await drainHealthSinkForTesting()
			kv.close()
		}
	},
})

Deno.test({
	name: "invalid streaming bodies record upstream failure instead of health success",
	permissions: { env: true, read: true, write: true },
	fn: async (t) => {
		for (
			const testCase of [
				{ label: "plain HTML", body: "<html>blocked</html>", contentType: "text/plain" },
				{
					label: "malformed SSE data",
					body: "data: not-json\n\n",
					contentType: "text/event-stream",
				},
			]
		) {
			await t.step(testCase.label, async () => {
				const kv = await Deno.openKv(":memory:")
				const model = `invalid-stream-${testCase.label.replaceAll(" ", "-")}`
				await seedChannels(kv, model)
				const originalFetch = globalThis.fetch
				globalThis.fetch = (() =>
					Promise.resolve(
						new Response(testCase.body, {
							headers: { "content-type": testCase.contentType },
						}),
					)) as typeof fetch
				try {
					const outcomes: ForwardOutcome[] = []
					const response = await forwardInference(inbound(model, true), {
						onResult: (outcome) => {
							outcomes.push(outcome)
						},
					})
					if (testCase.label === "malformed SSE data") {
						await assertRejects(
							() => response.arrayBuffer(),
							Error,
							"data is not valid JSON",
						)
					} else {
						assertEquals(await response.text(), "")
					}
					assertEquals(outcomes.map(({ status, terminal }) => ({ status, terminal })), [{
						status: 502,
						terminal: "upstream_error",
					}])
					assertEquals((await getHealth("health-0"))?.status, "cooldown")
				} finally {
					globalThis.fetch = originalFetch
					kv.close()
				}
			})
		}
	},
})

Deno.test({
	name: "HTTP 200 HTML and JSON scalars are upstream failures, not successful inference",
	permissions: { env: true, read: true, write: true },
	fn: async (t) => {
		for (const [label, body] of [["waf html", "<html>blocked</html>"], ["json scalar", "42"]]) {
			await t.step(label, async () => {
				const kv = await Deno.openKv(":memory:")
				const model = `invalid-success-${label.replace(" ", "-")}`
				await seedChannels(kv, model)
				const originalFetch = globalThis.fetch
				globalThis.fetch = (() =>
					Promise.resolve(
						new Response(body, {
							status: 200,
							headers: { "content-type": "text/html" },
						}),
					)) as typeof fetch
				try {
					const outcomes: ForwardOutcome[] = []
					const result = await forwardInference(inbound(model), {
						onResult: (outcome) => {
							outcomes.push(outcome)
						},
					})
					assertEquals(result.status, 502)
					assertEquals(
						(await result.json()).error.message,
						"upstream returned an invalid JSON response",
					)
					assertEquals(outcomes[0]?.terminal, "upstream_error")
					assertEquals((await getHealth("health-0"))?.status, "cooldown")
				} finally {
					globalThis.fetch = originalFetch
					kv.close()
				}
			})
		}
	},
})

Deno.test({
	name: "request conversion errors become one client 400 without contacting upstream",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const model = "conversion-request-model"
		await upsertChannel(makeChannel("conversion-request", model, 1))
		const parsed = parseInbound({
			method: "POST",
			path: "/v1/messages",
			headers: new Headers({ "content-type": "application/json" }),
			bodyBytes: encoder.encode(JSON.stringify({ model, messages: null })),
		})
		assertExists(parsed)
		let fetched = false
		const originalFetch = globalThis.fetch
		globalThis.fetch = (() => {
			fetched = true
			return Promise.resolve(Response.json({}))
		}) as typeof fetch
		try {
			const outcomes: ForwardOutcome[] = []
			const result = await forwardInference(parsed, {
				onResult: (outcome) => {
					outcomes.push(outcome)
				},
			})
			assertEquals(result.status, 400)
			assertEquals(fetched, false)
			assertEquals(outcomes.map(({ status, terminal }) => ({ status, terminal })), [{
				status: 400,
				terminal: "client_error",
			}])
		} finally {
			globalThis.fetch = originalFetch
			kv.close()
		}
	},
})

Deno.test({
	name: "response conversion errors become 502 and penalize the upstream",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const model = "conversion-response-model"
		const channel: Channel = {
			...makeChannel("conversion-response", model, 1),
			compat: {
				anthropic: {
					baseUrl: "https://conversion-response.invalid",
					models: [model],
					onlyEndpoint: "messages",
				},
			},
		}
		await upsertChannel(channel)
		const originalFetch = globalThis.fetch
		globalThis.fetch = (() =>
			Promise.resolve(Response.json({
				id: "msg_bad",
				model,
				content: 42,
			}))) as typeof fetch
		try {
			const outcomes: ForwardOutcome[] = []
			const result = await forwardInference(inbound(model), {
				onResult: (outcome) => {
					outcomes.push(outcome)
				},
			})
			assertEquals(result.status, 502)
			assertEquals(
				(await result.json()).error.message,
				"upstream returned an incompatible response",
			)
			assertEquals(outcomes.map(({ status, terminal }) => ({ status, terminal })), [{
				status: 502,
				terminal: "upstream_error",
			}])
			assertEquals((await getHealth(channel.id))?.status, "cooldown")
		} finally {
			globalThis.fetch = originalFetch
			kv.close()
		}
	},
})

Deno.test({
	name: "cross-protocol streams convert upstream frames and stop after a provider error",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const model = "conversion-stream-model"
		const channel: Channel = {
			...makeChannel("conversion-stream", model, 1),
			compat: {
				anthropic: {
					baseUrl: "https://conversion-stream.invalid",
					models: [model],
					onlyEndpoint: "messages",
				},
			},
		}
		await upsertChannel(channel)
		const originalFetch = globalThis.fetch
		let cancelCount = 0
		globalThis.fetch = (() =>
			Promise.resolve(
				new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(encoder.encode(
								'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"claude","usage":{"input_tokens":2,"output_tokens":0}}}\n\n' +
									'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"before"}}\n\n' +
									'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"busy"}}\n\n' +
									'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"late"}}\n\n',
							))
						},
						cancel() {
							cancelCount++
						},
					}),
					{ headers: { "content-type": "text/event-stream" } },
				),
			)) as typeof fetch
		try {
			const outcomes: ForwardOutcome[] = []
			const result = await forwardInference(inbound(model, true), {
				onResult: (outcome) => {
					outcomes.push(outcome)
				},
			})
			const body = await result.text()
			assertStringIncludes(body, '"content":"before"')
			assertStringIncludes(body, '"message":"busy"')
			assertEquals(body.includes('"text":"late"'), false)
			assertEquals(body.includes("event: message_start"), false)
			assertEquals(body.includes("[DONE]"), false)
			assertEquals(cancelCount, 1)
			assertEquals(outcomes.map(({ status, terminal }) => ({ status, terminal })), [{
				status: 502,
				terminal: "upstream_error",
			}])
			assertEquals((await getHealth(channel.id))?.status, "cooldown")
		} finally {
			globalThis.fetch = originalFetch
			kv.close()
		}
	},
})
