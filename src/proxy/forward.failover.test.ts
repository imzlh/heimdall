/**
 * Forwarding availability behaviour:
 *   - a channel whose endpoint is missing (404/405) fails over to a sibling
 *   - a genuine request error (400/422) never fans out across the pool
 *   - failover stays inside the distinct-channel budget
 *   - a completed 200 is never replayed
 *   - success responses are not delayed by control-plane health writes
 *   - gateway 503s carry a Retry-After
 */
import { assertEquals, assertExists, assertLess } from "@std/assert"
import { MAX_UPSTREAM_ATTEMPTS } from "../config/constants.ts"
import { setCapabilities } from "../store/capabilities.ts"
import { KV_KEYS, setKvForTesting } from "../store/kv.ts"
import { getHealth, upsertChannel } from "../store/channels.ts"
import type { Channel } from "../types/channel.ts"
import { drainHealthSinkForTesting, forwardInference, type ForwardOutcome } from "./forward.ts"
import { parseInbound } from "./request.ts"

const encoder = new TextEncoder()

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

function completion(text: string): Response {
	return Response.json({
		id: "chatcmpl-ok",
		object: "chat.completion",
		model: "m",
		choices: [{
			index: 0,
			message: { role: "assistant", content: text },
			finish_reason: "stop",
		}],
		usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
	})
}

Deno.test({
	name: "a misconfigured 404 endpoint fails over to a healthy sibling",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const model = "missing-endpoint-model"
		// Higher priority is tried first, and it is the broken one.
		await upsertChannel(channel("misconfigured", model, 2))
		await upsertChannel(channel("healthy-sibling", model, 1))

		const originalFetch = globalThis.fetch
		const calls: string[] = []
		globalThis.fetch = ((input: RequestInfo | URL) => {
			const origin = new URL(String(input)).origin
			calls.push(origin)
			// A wrong baseUrl/path answers 404 *consistently*, so without failover
			// every client request would receive this instead of a working channel.
			if (origin === "https://misconfigured.example.com") {
				return Promise.resolve(
					new Response(JSON.stringify({ error: { message: "Not Found" } }), {
						status: 404,
						headers: { "content-type": "application/json" },
					}),
				)
			}
			return Promise.resolve(completion("sibling served it"))
		}) as typeof fetch
		try {
			const outcomes: ForwardOutcome[] = []
			const response = await forwardInference(inbound(model), {
				onResult: (outcome) => {
					outcomes.push(outcome)
				},
			})
			assertEquals(response.status, 200)
			const body = await response.json() as {
				choices: Array<{ message: { content: string } }>
			}
			assertEquals(body.choices[0]?.message.content, "sibling served it")
			assertEquals(calls, [
				"https://misconfigured.example.com",
				"https://healthy-sibling.example.com",
			])
			assertEquals(outcomes.map(({ status, terminal }) => ({ status, terminal })), [{
				status: 200,
				terminal: "success",
			}])
		} finally {
			globalThis.fetch = originalFetch
			await drainHealthSinkForTesting()
			kv.close()
		}
	},
})

Deno.test({
	name: "a 405 endpoint fails over, and an all-404 pool still returns the upstream 404",
	permissions: { env: true, read: true, write: true },
	fn: async (t) => {
		await t.step("405 method-not-allowed fails over", async () => {
			const kv = await Deno.openKv(":memory:")
			setKvForTesting(kv)
			const model = "method-not-allowed-model"
			await upsertChannel(channel("wrong-verb", model, 2))
			await upsertChannel(channel("verb-sibling", model, 1))
			const originalFetch = globalThis.fetch
			globalThis.fetch = ((input: RequestInfo | URL) =>
				Promise.resolve(
					new URL(String(input)).origin === "https://wrong-verb.example.com"
						? new Response("{}", {
							status: 405,
							headers: { "content-type": "application/json" },
						})
						: completion("verb sibling"),
				)) as typeof fetch
			try {
				const response = await forwardInference(inbound(model))
				assertEquals(response.status, 200)
			} finally {
				globalThis.fetch = originalFetch
				await drainHealthSinkForTesting()
				kv.close()
			}
		})

		await t.step("an absent model everywhere keeps the upstream 404", async () => {
			const kv = await Deno.openKv(":memory:")
			setKvForTesting(kv)
			const model = "nowhere-model"
			await upsertChannel(channel("nowhere-a", model, 2))
			await upsertChannel(channel("nowhere-b", model, 1))
			const originalFetch = globalThis.fetch
			let calls = 0
			globalThis.fetch = (() => {
				calls++
				return Promise.resolve(
					new Response(JSON.stringify({ error: { message: "no such model" } }), {
						status: 404,
						headers: { "content-type": "application/json" },
					}),
				)
			}) as typeof fetch
			try {
				const outcomes: ForwardOutcome[] = []
				const response = await forwardInference(inbound(model), {
					onResult: (outcome) => {
						outcomes.push(outcome)
					},
				})
				// The upstream's own 404 is a better answer than a generic 503.
				assertEquals(response.status, 404)
				assertEquals(await response.json(), {
					error: { message: "no such model", type: "invalid_request_error" },
				})
				assertEquals(calls, 2)
				assertEquals(outcomes.map(({ status, terminal }) => ({ status, terminal })), [{
					status: 404,
					terminal: "client_error",
				}])
			} finally {
				globalThis.fetch = originalFetch
				await drainHealthSinkForTesting()
				kv.close()
			}
		})
	},
})

Deno.test({
	name: "a transient sibling failure outranks a stashed 404 so clients keep retrying",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const model = "mixed-failure-model"
		await upsertChannel(channel("mixed-404", model, 2))
		await upsertChannel(channel("mixed-503", model, 1))
		const originalFetch = globalThis.fetch
		globalThis.fetch = ((input: RequestInfo | URL) =>
			Promise.resolve(
				new URL(String(input)).origin === "https://mixed-404.example.com"
					? new Response("{}", {
						status: 404,
						headers: { "content-type": "application/json" },
					})
					: new Response("busy", { status: 503 }),
			)) as typeof fetch
		try {
			const response = await forwardInference(inbound(model))
			// 503 (retryable) must win: answering 404 would wrongly end client retries.
			assertEquals(response.status, 503)
			assertExists(response.headers.get("retry-after"))
		} finally {
			globalThis.fetch = originalFetch
			await drainHealthSinkForTesting()
			kv.close()
		}
	},
})

Deno.test({
	name: "genuine request errors are returned immediately without touching siblings",
	permissions: { env: true, read: true, write: true },
	fn: async (t) => {
		// A bad request would otherwise be amplified across every channel, and
		// 401/403 must keep their existing credential semantics.
		for (const status of [400, 422, 401, 403]) {
			await t.step(`HTTP ${status}`, async () => {
				const kv = await Deno.openKv(":memory:")
				setKvForTesting(kv)
				const model = `no-fanout-${status}`
				await upsertChannel(channel(`no-fanout-a-${status}`, model, 2))
				await upsertChannel(channel(`no-fanout-b-${status}`, model, 1))
				await upsertChannel(channel(`no-fanout-c-${status}`, model, 0))
				const originalFetch = globalThis.fetch
				let calls = 0
				globalThis.fetch = (() => {
					calls++
					return Promise.resolve(
						new Response(JSON.stringify({ error: { message: "rejected" } }), {
							status,
							headers: { "content-type": "application/json" },
						}),
					)
				}) as typeof fetch
				try {
					const response = await forwardInference(inbound(model))
					if (status === 400 || status === 422) {
						// Returned to the client after exactly one upstream call.
						assertEquals(response.status, status)
						assertEquals(calls, 1)
					} else {
						// 401/403 keep the pre-existing switch-and-penalize behaviour.
						assertEquals(calls, 3)
						assertEquals(response.status, 503)
					}
				} finally {
					globalThis.fetch = originalFetch
					await drainHealthSinkForTesting()
					kv.close()
				}
			})
		}
	},
})

Deno.test({
	name: "missing-endpoint failover stays inside the distinct-channel budget",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const model = "budget-model"
		// Far more candidates than the budget: a bad request must not scan them all.
		for (let i = 0; i < 8; i++) {
			await upsertChannel(channel(`budget-${i}`, model, 8 - i))
		}
		const originalFetch = globalThis.fetch
		const seen = new Set<string>()
		let calls = 0
		globalThis.fetch = ((input: RequestInfo | URL) => {
			calls++
			seen.add(new URL(String(input)).origin)
			return Promise.resolve(
				new Response("{}", {
					status: 404,
					headers: { "content-type": "application/json" },
				}),
			)
		}) as typeof fetch
		try {
			const response = await forwardInference(inbound(model))
			assertEquals(response.status, 404)
			// Bounded by the distinct-channel budget, not by the pool size.
			assertEquals(calls, MAX_UPSTREAM_ATTEMPTS)
			assertEquals(seen.size, MAX_UPSTREAM_ATTEMPTS)
		} finally {
			globalThis.fetch = originalFetch
			await drainHealthSinkForTesting()
			kv.close()
		}
	},
})

Deno.test({
	name: "a completed 200 is never replayed after an earlier missing-endpoint failover",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const model = "no-replay-model"
		await upsertChannel(channel("replay-404", model, 3))
		await upsertChannel(channel("replay-ok", model, 2))
		await upsertChannel(channel("replay-unused", model, 1))
		const originalFetch = globalThis.fetch
		const calls: string[] = []
		globalThis.fetch = ((input: RequestInfo | URL) => {
			const origin = new URL(String(input)).origin
			calls.push(origin)
			if (origin === "https://replay-404.example.com") {
				return Promise.resolve(
					new Response("{}", {
						status: 404,
						headers: { "content-type": "application/json" },
					}),
				)
			}
			return Promise.resolve(completion("billed exactly once"))
		}) as typeof fetch
		try {
			const outcomes: ForwardOutcome[] = []
			const response = await forwardInference(inbound(model), {
				onResult: (outcome) => {
					outcomes.push(outcome)
				},
			})
			assertEquals(response.status, 200)
			// The generation happened exactly once and no later candidate was dialed.
			assertEquals(calls, [
				"https://replay-404.example.com",
				"https://replay-ok.example.com",
			])
			assertEquals(calls.filter((o) => o === "https://replay-ok.example.com").length, 1)
			assertEquals(outcomes.length, 1)
			assertEquals(outcomes[0]?.terminal, "success")
			assertEquals(outcomes[0]?.channelId, "replay-ok")
		} finally {
			globalThis.fetch = originalFetch
			await drainHealthSinkForTesting()
			kv.close()
		}
	},
})

Deno.test({
	name: "a missing-endpoint failover does not penalize the skipped channel's health",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const model = "no-penalty-model"
		await upsertChannel(channel("skipped-404", model, 2))
		await upsertChannel(channel("served-ok", model, 1))
		const originalFetch = globalThis.fetch
		globalThis.fetch = ((input: RequestInfo | URL) =>
			Promise.resolve(
				new URL(String(input)).origin === "https://skipped-404.example.com"
					? new Response("{}", {
						status: 404,
						headers: { "content-type": "application/json" },
					})
					: completion("ok"),
			)) as typeof fetch
		try {
			assertEquals((await forwardInference(inbound(model))).status, 200)
			await drainHealthSinkForTesting()
			// 404 is endpoint/model-scoped while health is channel-scoped: cooling the
			// channel down would strand its other, working models.
			assertEquals(await getHealth("skipped-404"), null)
			assertEquals((await getHealth("served-ok"))?.status, "available")
		} finally {
			globalThis.fetch = originalFetch
			await drainHealthSinkForTesting()
			kv.close()
		}
	},
})

/**
 * Block every health CAS commit until the returned gate is released.
 *
 * `atomic()` is a builder: `check()`/`set()` return the operation itself, so the
 * wrapper must re-wrap each chained result or `commit` would never be gated.
 */
function gateHealthWrites(kv: Deno.Kv): { kv: Deno.Kv; release: () => void } {
	let release!: () => void
	const gate = new Promise<void>((resolve) => release = resolve)
	const wrapOperation = (op: Deno.AtomicOperation): Deno.AtomicOperation =>
		new Proxy(op, {
			get(target, property, receiver) {
				if (property === "commit") {
					return async () => {
						await gate
						return await target.commit()
					}
				}
				const value = Reflect.get(target, property, receiver)
				if (typeof value !== "function") return value
				return (...args: unknown[]) => {
					// deno-lint-ignore no-explicit-any
					const result = (value as any).apply(target, args)
					// Builder methods return the operation; keep it wrapped.
					return result === target ? receiver : result
				}
			},
		})
	const wrapped = new Proxy(kv, {
		get(target, property, receiver) {
			if (property === "atomic") return () => wrapOperation(target.atomic())
			const value = Reflect.get(target, property, receiver)
			return typeof value === "function" ? value.bind(target) : value
		},
	}) as Deno.Kv
	return { kv: wrapped, release }
}

Deno.test({
	name: "a non-stream success does not wait for the health write",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const model = "health-tail-model"
		await upsertChannel(channel("health-tail", model, 1))
		const gated = gateHealthWrites(kv)
		setKvForTesting(gated.kv)
		const originalFetch = globalThis.fetch
		globalThis.fetch = (() => Promise.resolve(completion("fast"))) as typeof fetch
		try {
			const started = performance.now()
			const response = await forwardInference(inbound(model))
			const elapsed = performance.now() - started
			assertEquals(response.status, 200)
			assertEquals(await response.text() !== "", true)
			// Awaiting the write would have cost HEALTH_UPDATE_TIMEOUT_MS (1s) here.
			assertLess(elapsed, 500)
			// The success really had not been persisted when the client was served.
			setKvForTesting(kv)
			assertEquals(await getHealth("health-tail"), null)

			// It is still recorded once the control plane catches up: best-effort,
			// not dropped.
			gated.release()
			setKvForTesting(gated.kv)
			await drainHealthSinkForTesting()
			setKvForTesting(kv)
			assertEquals((await getHealth("health-tail"))?.status, "available")
		} finally {
			gated.release()
			globalThis.fetch = originalFetch
			await drainHealthSinkForTesting()
			kv.close()
		}
	},
})

Deno.test({
	name: "an exhausted channel budget still reaches a split-origin alternate",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		// The early break added for a full budget must not skip the one remaining
		// eligible candidate: another protocol on an ALREADY-tried channel.
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const model = "budget-alternate-model"
		const split: Channel = {
			...channel("split-alt", model, 9),
			compat: {
				openai: {
					baseUrl: "https://split-alt-openai.example.com",
					models: [model],
					onlyEndpoint: "chat",
				},
				anthropic: {
					baseUrl: "https://split-alt-anthropic.example.com",
					models: [model],
					onlyEndpoint: "messages",
				},
			},
		}
		await upsertChannel(split)
		await setCapabilities(split.id, {
			probedAt: Date.now(),
			openai: { reachable: true, endpoints: { chat: true }, models: [model] },
			anthropic: { reachable: true, endpoints: { messages: true }, models: [model] },
		})
		await kv.set(KV_KEYS.protocolHealth(split.id, "openai"), {
			channelId: split.id,
			status: "available",
			consecutiveFailures: 0,
		})
		// Keep the alternate selectable but ranked behind every native route.
		await kv.set(KV_KEYS.protocolHealth(split.id, "anthropic"), {
			channelId: split.id,
			status: "uncertain",
			consecutiveFailures: 0,
		})
		// Enough filler channels that the budget is exhausted before the alternate.
		for (let i = 0; i < 6; i++) {
			const filler = channel(`budget-filler-${i}`, model, 8 - i)
			await upsertChannel(filler)
			await setCapabilities(filler.id, {
				probedAt: Date.now(),
				openai: { reachable: true, endpoints: { chat: true }, models: [model] },
			})
		}

		const originalFetch = globalThis.fetch
		const calls: string[] = []
		globalThis.fetch = ((input: RequestInfo | URL) => {
			const origin = new URL(String(input)).origin
			calls.push(origin)
			if (origin !== "https://split-alt-anthropic.example.com") {
				return Promise.resolve(new Response("busy", { status: 503 }))
			}
			return Promise.resolve(Response.json({
				id: "msg_alt",
				type: "message",
				role: "assistant",
				model,
				content: [{ type: "text", text: "alternate reached" }],
				stop_reason: "end_turn",
				stop_sequence: null,
				usage: { input_tokens: 1, output_tokens: 1 },
			}))
		}) as typeof fetch
		try {
			const response = await forwardInference(inbound(model))
			assertEquals(response.status, 200)
			const body = await response.json() as {
				choices: Array<{ message: { content: string } }>
			}
			assertEquals(body.choices[0]?.message.content, "alternate reached")
			// MAX_UPSTREAM_ATTEMPTS distinct channels, then the alternate protocol on
			// an already-tried channel. The filler tail is never dialed.
			assertEquals(calls.length, MAX_UPSTREAM_ATTEMPTS + 1)
			assertEquals(calls[0], "https://split-alt-openai.example.com")
			assertEquals(calls.at(-1), "https://split-alt-anthropic.example.com")
		} finally {
			globalThis.fetch = originalFetch
			await drainHealthSinkForTesting()
			kv.close()
		}
	},
})

Deno.test({
	name: "gateway 503 responses carry a Retry-After",
	permissions: { env: true, read: true, write: true },
	fn: async (t) => {
		await t.step("no upstream can serve the model", async () => {
			const kv = await Deno.openKv(":memory:")
			setKvForTesting(kv)
			try {
				const response = await forwardInference(inbound("model-with-no-channel"))
				assertEquals(response.status, 503)
				// Without a hint, clients re-dial instantly and amplify the outage.
				assertEquals(response.headers.get("retry-after"), "1")
			} finally {
				kv.close()
			}
		})

		await t.step("control-plane selection read fails", async () => {
			const kv = await Deno.openKv(":memory:")
			const failing = new Proxy(kv, {
				get(target, property, receiver) {
					if (property === "list") {
						return () => {
							throw new Error("simulated selection outage")
						}
					}
					const value = Reflect.get(target, property, receiver)
					return typeof value === "function" ? value.bind(target) : value
				},
			}) as Deno.Kv
			setKvForTesting(failing)
			try {
				const response = await forwardInference(inbound("selection-outage-model"))
				assertEquals(response.status, 503)
				assertEquals(
					(await response.json()).error.message,
					"upstream selection unavailable",
				)
				assertEquals(response.headers.get("retry-after"), "1")
			} finally {
				kv.close()
			}
		})
	},
})
