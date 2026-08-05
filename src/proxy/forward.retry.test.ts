import { assertEquals, assertExists, assertLess } from "@std/assert"
import { setCapabilities } from "../store/capabilities.ts"
import { KV_KEYS, setKvForTesting } from "../store/kv.ts"
import { upsertChannel } from "../store/channels.ts"
import type { Channel } from "../types/channel.ts"
import { drainHealthSinkForTesting, forwardInference, type ForwardOutcome } from "./forward.ts"
import { parseInbound } from "./request.ts"

function channel(id: string, model: string, priority: number): Channel {
	return {
		id,
		name: id,
		enabled: true,
		priority,
		apiKey: `key-${id}`,
		compat: {
			openai: {
				baseUrl: `https://${id}.example.com`,
				models: [model],
				onlyEndpoint: "chat",
			},
		},
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	}
}

function inbound(model: string, idempotencyKey = false, stream = false) {
	const headers = new Headers({ "content-type": "application/json" })
	if (idempotencyKey) headers.set("idempotency-key", "retry-test")
	const value = parseInbound({
		method: "POST",
		path: "/v1/chat/completions",
		headers,
		bodyBytes: new TextEncoder().encode(JSON.stringify({
			model,
			messages: [{ role: "user", content: "hello" }],
			stream,
		})),
	})
	assertExists(value)
	return value
}

function imageChannel(id: string, model: string, priority: number): Channel {
	return {
		...channel(id, model, priority),
		compat: { openai: { baseUrl: `https://${id}.example.com`, models: [model] } },
	}
}

function imageInbound(
	model: string,
	operation: "generations" | "edits",
	idempotencyKey = false,
) {
	const headers = new Headers({ "content-type": "application/json" })
	if (idempotencyKey) headers.set("idempotency-key", "paid-image-request")
	const value = parseInbound({
		method: "POST",
		path: `/v1/images/${operation}`,
		headers,
		bodyBytes: new TextEncoder().encode(JSON.stringify({
			model,
			prompt: "make it blue",
			...(operation === "edits" ? { image: "data:image/png;base64,AA==" } : {}),
		})),
	})
	assertExists(value)
	return value
}

Deno.test({
	name: "paid image 5xx never fans out even with an idempotency key",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const hosts: string[] = []
		const originalFetch = globalThis.fetch
		try {
			for (const [id, priority] of [["paid-a", 2], ["paid-b", 1]] as const) {
				await upsertChannel(imageChannel(id, "image-m", priority))
				await setCapabilities(id, {
					probedAt: Date.now(),
					openai: {
						reachable: true,
						endpoints: { images: true },
						models: ["image-m"],
					},
				})
			}
			globalThis.fetch = ((input: string | URL | Request) => {
				hosts.push(new URL(String(input instanceof Request ? input.url : input)).hostname)
				return Promise.resolve(new Response("worker failed", { status: 503 }))
			}) as typeof fetch

			const response = await forwardInference(imageInbound("image-m", "generations", true))
			await response.body?.cancel()
			assertEquals(hosts, ["paid-a.example.com"])
			assertEquals(response.status, 503)
		} finally {
			globalThis.fetch = originalFetch
			await drainHealthSinkForTesting()
			kv.close()
		}
	},
})

Deno.test({
	name: "image edit bypasses higher-priority SenseNova generation-only source",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const hosts: string[] = []
		const originalFetch = globalThis.fetch
		try {
			await upsertChannel(imageChannel("sensenova", "shared-image-m", 100))
			await upsertChannel(imageChannel("paid-editor", "shared-image-m", 1))
			await setCapabilities("sensenova", {
				probedAt: Date.now(),
				openai: {
					reachable: true,
					endpoints: { images: true, imageEdits: false },
					models: ["shared-image-m"],
				},
			})
			await setCapabilities("paid-editor", {
				probedAt: Date.now(),
				openai: {
					reachable: true,
					endpoints: { images: true, imageEdits: true },
					models: ["shared-image-m"],
				},
			})
			globalThis.fetch = ((input: string | URL | Request) => {
				hosts.push(new URL(String(input instanceof Request ? input.url : input)).hostname)
				return Promise.resolve(Response.json({ data: [{ b64_json: "AA==" }] }))
			}) as typeof fetch

			const response = await forwardInference(imageInbound("shared-image-m", "edits"))
			assertEquals(response.status, 200)
			assertEquals(hosts, ["paid-editor.example.com"])
		} finally {
			globalThis.fetch = originalFetch
			await drainHealthSinkForTesting()
			kv.close()
		}
	},
})

Deno.test({
	name: "a single 429 does not bench the only channel for the whole cooldown",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const model = "sole-channel-model"
		await upsertChannel(channel("sole", model, 1))

		const originalFetch = globalThis.fetch
		let calls = 0
		globalThis.fetch = (() => {
			calls++
			// Throttled once, then healthy again — the shape of a per-minute upstream
			// quota rather than a persistent fault.
			if (calls === 1) {
				return Promise.resolve(new Response("busy", { status: 429 }))
			}
			return Promise.resolve(
				new Response(
					JSON.stringify({
						id: "c",
						object: "chat.completion",
						choices: [{
							index: 0,
							message: { role: "assistant", content: "hi" },
							finish_reason: "stop",
						}],
						usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				),
			)
		}) as typeof fetch
		try {
			assertEquals((await forwardInference(inbound(model))).status, 429)
			await drainHealthSinkForTesting()
			// On a single-channel deployment a cooldown has nowhere to divert load,
			// so refusing locally would turn one throttled request into minutes of
			// total outage. The next request must still reach the upstream.
			const second = await forwardInference(inbound(model))
			assertEquals(second.status, 200)
			assertEquals(calls, 2)
		} finally {
			globalThis.fetch = originalFetch
			kv.close()
		}
	},
})

function inboundFor(path: string, model: string) {
	const value = parseInbound({
		method: "POST",
		path,
		headers: new Headers({ "content-type": "application/json" }),
		bodyBytes: new TextEncoder().encode(JSON.stringify({
			model,
			max_tokens: 16,
			messages: [{ role: "user", content: "hello" }],
		})),
	})
	assertExists(value)
	return value
}

Deno.test({
	name: "gateway-generated failures carry an SDK-readable error envelope",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		// No channel serves this model, so the gateway answers on its own.
		const openai = await forwardInference(inbound("nonexistent-model"))
		assertEquals(openai.status, 503)
		const openaiBody = await openai.json() as {
			error: { message: string; type: string }
			model: string
		}
		// Every OpenAI SDK surfaces `err.error.message`; a bare string leaves the
		// caller with `undefined` and no way to see why the request failed.
		assertEquals(typeof openaiBody.error.message, "string")
		assertEquals(openaiBody.error.message, "no available upstream")
		// A retryable class must be named as such or the SDK's backoff never engages.
		assertEquals(openaiBody.error.type, "service_unavailable")
		// Operator diagnostics ride alongside, where SDKs ignore them.
		assertEquals(openaiBody.model, "nonexistent-model")

		const anthropic = await forwardInference(
			inboundFor("/v1/messages", "nonexistent-model"),
		)
		assertEquals(anthropic.status, 503)
		const antBody = await anthropic.json() as {
			type: string
			error: { message: string; type: string }
		}
		// Anthropic clients match on the top-level discriminator before reading the
		// error, so its absence makes the body unparseable to them.
		assertEquals(antBody.type, "error")
		assertEquals(antBody.error.message, "no available upstream")
		assertEquals(antBody.error.type, "overloaded_error")
		kv.close()
	},
})

Deno.test({
	name: "all rate-limited upstreams return 429 with the earliest Retry-After",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const model = "rate-limited-model"
		await upsertChannel(channel("rate-a", model, 2))
		await upsertChannel(channel("rate-b", model, 1))

		const originalFetch = globalThis.fetch
		let calls = 0
		globalThis.fetch = (() => {
			calls++
			return Promise.resolve(
				new Response("busy", {
					status: 429,
					headers: { "retry-after": calls === 1 ? "17" : "5" },
				}),
			)
		}) as typeof fetch
		try {
			const response = await forwardInference(inbound(model))
			assertEquals(response.status, 429)
			assertEquals(response.headers.get("retry-after"), "5")
			assertEquals(calls, 2)
		} finally {
			globalThis.fetch = originalFetch
			kv.close()
		}
	},
})

Deno.test({
	name: "OpenAI reset headers supply Retry-After when a 429 omits it",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const model = "provider-reset-model"
		await upsertChannel(channel("provider-reset", model, 1))
		const originalFetch = globalThis.fetch
		globalThis.fetch = (() =>
			Promise.resolve(
				new Response("busy", {
					status: 429,
					headers: {
						"x-ratelimit-remaining-requests": "0",
						"x-ratelimit-reset-requests": "3s",
					},
				}),
			)) as typeof fetch
		try {
			const response = await forwardInference(inbound(model))
			assertEquals(response.status, 429)
			assertEquals(response.headers.get("retry-after"), "3")
		} finally {
			globalThis.fetch = originalFetch
			kv.close()
		}
	},
})

Deno.test({
	name: "configured NDJSON upstream is normalized to SSE with usage",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const model = "ndjson-model"
		const configured = channel("ndjson", model, 1)
		configured.compat.openai!.transport = { streamFormat: "ndjson" }
		await upsertChannel(configured)
		const originalFetch = globalThis.fetch
		globalThis.fetch = (() =>
			Promise.resolve(
				new Response(
					'{"choices":[{"delta":{"content":"hello"}}]}\n' +
						'{"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n',
					{ headers: { "content-type": "application/json" } },
				),
			)) as typeof fetch
		const outcomes: ForwardOutcome[] = []
		try {
			const response = await forwardInference(inbound(model, false, true), {
				onResult: (outcome) => {
					outcomes.push(outcome)
				},
			})
			assertEquals(response.headers.get("content-type"), "text/event-stream; charset=utf-8")
			assertEquals(
				await response.text(),
				'data: {"choices":[{"delta":{"content":"hello"}}]}\n\n' +
					'data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\n',
			)
			assertEquals(outcomes[0]?.terminal, "success")
			assertEquals(outcomes[0]?.usage, {
				promptTokens: 3,
				completionTokens: 2,
				totalTokens: 5,
			})
		} finally {
			globalThis.fetch = originalFetch
			// Success health writes are fire-and-forget: let them land before close.
			await drainHealthSinkForTesting()
			kv.close()
		}
	},
})

Deno.test({
	name: "Retry-After on 503 suppresses immediate same-channel replay",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const model = "maintenance-model"
		await upsertChannel(channel("maintenance", model, 1))

		const originalFetch = globalThis.fetch
		let calls = 0
		globalThis.fetch = (() => {
			calls++
			return Promise.resolve(
				new Response("maintenance", {
					status: 503,
					headers: { "retry-after": "11" },
				}),
			)
		}) as typeof fetch
		try {
			const response = await forwardInference(inbound(model, true))
			assertEquals(response.status, 503)
			assertEquals(response.headers.get("retry-after"), "11")
			assertEquals(calls, 1)
		} finally {
			globalThis.fetch = originalFetch
			kv.close()
		}
	},
})

Deno.test({
	name: "an empty 200 inference response is treated as an upstream failure",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const model = "empty-response-model"
		await upsertChannel(channel("empty", model, 1))
		const originalFetch = globalThis.fetch
		globalThis.fetch = (() =>
			Promise.resolve(
				new Response(null, {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
			)) as typeof fetch
		try {
			const response = await forwardInference(inbound(model))
			assertEquals(response.status, 502)
			assertEquals((await response.json()).error.message, "upstream returned an empty response")
		} finally {
			globalThis.fetch = originalFetch
			kv.close()
		}
	},
})

Deno.test({
	name: "an HTTP 200 provider error envelope is a 502 and is not replayed",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const model = "error-envelope-model"
		await upsertChannel(channel("error-envelope-a", model, 2))
		await upsertChannel(channel("error-envelope-b", model, 1))
		const originalFetch = globalThis.fetch
		let calls = 0
		globalThis.fetch = (() => {
			calls++
			return Promise.resolve(Response.json({ error: { message: "quota backend failed" } }))
		}) as typeof fetch
		const outcomes: ForwardOutcome[] = []
		try {
			const response = await forwardInference(inbound(model), {
				onResult: (outcome) => {
					outcomes.push(outcome)
				},
			})
			assertEquals(response.status, 502)
			assertEquals(await response.json(), {
				error: { message: "quota backend failed", type: "upstream_error" },
			})
			assertEquals(calls, 1)
			assertEquals(outcomes.map(({ status, terminal }) => ({ status, terminal })), [{
				status: 502,
				terminal: "upstream_error",
			}])
		} finally {
			globalThis.fetch = originalFetch
			kv.close()
		}
	},
})

Deno.test({
	name: "client abort cancels a stalled non-stream upstream body",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const model = "abort-body-model"
		await upsertChannel(channel("abort-body", model, 1))
		const originalFetch = globalThis.fetch
		globalThis.fetch = (() =>
			Promise.resolve(
				new Response(new ReadableStream<Uint8Array>({}), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
			)) as typeof fetch
		const controller = new AbortController()
		const started = performance.now()
		try {
			const pending = forwardInference(inbound(model), {}, { signal: controller.signal })
			setTimeout(() => controller.abort(), 5)
			const response = await pending
			assertEquals(response.status, 499)
			assertLess(performance.now() - started, 500)
		} finally {
			globalThis.fetch = originalFetch
			kv.close()
		}
	},
})

Deno.test({
	name: "client abort while copying an upstream 4xx returns 499",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const model = "abort-error-body-model"
		await upsertChannel(channel("abort-error-body", model, 1))
		const originalFetch = globalThis.fetch
		globalThis.fetch = (() =>
			Promise.resolve(
				new Response(new ReadableStream<Uint8Array>({}), {
					status: 400,
					headers: { "content-type": "application/json" },
				}),
			)) as typeof fetch
		const controller = new AbortController()
		try {
			const pending = forwardInference(inbound(model), {}, { signal: controller.signal })
			setTimeout(() => controller.abort(), 5)
			const response = await pending
			assertEquals(response.status, 499)
			assertEquals((await response.json()).error.message, "client cancelled request")
		} finally {
			globalThis.fetch = originalFetch
			kv.close()
		}
	},
})

Deno.test({
	name: "a split-origin alternate can succeed after the distinct-channel attempt budget is full",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const model = "split-origin-fallback-model"
		const split: Channel = {
			...channel("split-origin", model, 3),
			compat: {
				openai: {
					baseUrl: "https://split-openai.example.com",
					models: [model],
					onlyEndpoint: "chat",
				},
				anthropic: {
					baseUrl: "https://split-anthropic.example.com",
					models: [model],
					onlyEndpoint: "messages",
				},
			},
		}
		const limitA = channel("limit-a", model, 2)
		const limitB = channel("limit-b", model, 1)
		for (const candidate of [split, limitA, limitB]) await upsertChannel(candidate)
		await setCapabilities(split.id, {
			probedAt: Date.now(),
			openai: { reachable: true, endpoints: { chat: true }, models: [model] },
			anthropic: { reachable: true, endpoints: { messages: true }, models: [model] },
		})
		for (const candidate of [limitA, limitB]) {
			await setCapabilities(candidate.id, {
				probedAt: Date.now(),
				openai: { reachable: true, endpoints: { chat: true }, models: [model] },
			})
		}
		await kv.set(KV_KEYS.protocolHealth(split.id, "openai"), {
			channelId: split.id,
			status: "available",
			consecutiveFailures: 0,
		})
		// Keep the alternate selectable but behind all available native routes.
		await kv.set(KV_KEYS.protocolHealth(split.id, "anthropic"), {
			channelId: split.id,
			status: "uncertain",
			consecutiveFailures: 0,
		})

		const originalFetch = globalThis.fetch
		const calls: string[] = []
		globalThis.fetch = ((input: RequestInfo | URL) => {
			calls.push(String(input))
			if (new URL(String(input)).origin !== "https://split-anthropic.example.com") {
				return Promise.resolve(new Response("temporarily unavailable", { status: 503 }))
			}
			return Promise.resolve(Response.json({
				id: "msg_alternate",
				type: "message",
				role: "assistant",
				model,
				content: [{ type: "text", text: "alternate worked" }],
				stop_reason: "end_turn",
				stop_sequence: null,
				usage: { input_tokens: 2, output_tokens: 3 },
			}))
		}) as typeof fetch
		try {
			const response = await forwardInference(inbound(model))
			assertEquals(response.status, 200)
			const body = await response.json() as {
				choices: Array<{ message: { content: string } }>
			}
			assertEquals(body.choices[0]?.message.content, "alternate worked")
			assertEquals(calls.map((url) => new URL(url).origin), [
				"https://split-openai.example.com",
				"https://limit-a.example.com",
				"https://limit-b.example.com",
				"https://split-anthropic.example.com",
			])
		} finally {
			globalThis.fetch = originalFetch
			await drainHealthSinkForTesting()
			kv.close()
		}
	},
})

Deno.test({
	name: "a 408 does not fail over a request that cannot be replayed",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const originalFetch = globalThis.fetch
		const hosts: string[] = []
		try {
			const first = channel("timeout-a", "m-timeout", 1)
			const second = channel("timeout-b", "m-timeout", 2)
			for (const candidate of [first, second]) {
				await upsertChannel(candidate)
				await setCapabilities(candidate.id, {
					probedAt: Date.now(),
					openai: { reachable: true, endpoints: { chat: true }, models: ["m-timeout"] },
				})
			}
			globalThis.fetch = ((input: string | URL | Request) => {
				hosts.push(new URL(String(input instanceof Request ? input.url : input)).hostname)
				return Promise.resolve(new Response("timed out", { status: 408 }))
			}) as typeof fetch

			const res = await forwardInference(inbound("m-timeout"), {})
			await res.body?.cancel()

			// A 408 means the provider received the request and gave up waiting on
			// itself, so a generation may already be underway and billable. Replaying
			// the same keyless body on a second provider would bill two generations
			// for one client request. A client-side timeout is treated identically.
			assertEquals(hosts.length, 1)
			assertLess(499, res.status)
		} finally {
			globalThis.fetch = originalFetch
			await drainHealthSinkForTesting()
			kv.close()
		}
	},
})
Deno.test({
	name: "an idempotency key restores failover after a 408",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const originalFetch = globalThis.fetch
		const hosts: string[] = []
		try {
			// Higher priority number sorts first, so the 408 channel is chosen ahead
			// of the healthy one and failover is actually exercised.
			const first = channel("idem-a", "m-idem", 2)
			const second = channel("idem-b", "m-idem", 1)
			for (const candidate of [first, second]) {
				await upsertChannel(candidate)
				await setCapabilities(candidate.id, {
					probedAt: Date.now(),
					openai: { reachable: true, endpoints: { chat: true }, models: ["m-idem"] },
				})
			}
			globalThis.fetch = ((input: string | URL | Request) => {
				const host = new URL(String(input instanceof Request ? input.url : input)).hostname
				hosts.push(host)
				if (host.startsWith("idem-a")) {
					return Promise.resolve(new Response("timed out", { status: 408 }))
				}
				return Promise.resolve(
					Response.json({
						object: "chat.completion",
						choices: [{ index: 0, message: { role: "assistant", content: "ok" } }],
					}),
				)
			}) as typeof fetch

			// With a key, deduplication becomes the provider's contract, so
			// availability wins and failover is allowed again.
			const res = await forwardInference(inbound("m-idem", true), {})
			await res.body?.cancel()
			assertEquals(res.status, 200)
			assertLess(1, hosts.length)
		} finally {
			globalThis.fetch = originalFetch
			await drainHealthSinkForTesting()
			kv.close()
		}
	},
})
