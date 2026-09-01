import { assert, assertEquals, assertExists, assertLess } from "@std/assert"
import { setCapabilities } from "../store/capabilities.ts"
import { KV_KEYS, setKvForTesting } from "../store/kv.ts"
import { getHealth, upsertChannel } from "../store/channels.ts"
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

/**
 * Let the first routing snapshot complete, then disrupt every list behind the
 * refresh performed after a one-channel 429 wait.
 *
 * A snapshot consists of three concurrent KV lists (channels, capabilities,
 * health). Counting those calls keeps the test at the forwarder boundary rather
 * than exposing selector internals just to inject one failure.
 */
function disruptRouteRefresh(
	kv: Deno.Kv,
	mode: "throw" | "stall",
): {
	kv: Deno.Kv
	listCalls: () => number
	lateReadersSettled: () => boolean
	settle: () => Promise<void>
} {
	let listCalls = 0
	let releasedReaders = 0
	const lateReaders: Promise<void>[] = []
	const wrapped = new Proxy(kv, {
		get(target, property, receiver) {
			if (property === "list") {
				const list = target.list.bind(target)
				return (...args: Parameters<typeof list>) => {
					listCalls++
					if (listCalls <= 3) return list(...args)
					if (mode === "throw") throw new Error("simulated route refresh outage")

					// Settle shortly after the production deadline. The forwarder must return
					// before this does, while allowing the selector's shared generation to
					// clean itself up so later tests are not left behind a permanent flight.
					const released = new Promise<void>((resolve) =>
						setTimeout(() => {
							releasedReaders++
							resolve()
						}, 1_250)
					)
					lateReaders.push(released)
					return {
						cursor: "",
						async next() {
							await released
							return { done: true, value: undefined }
						},
						[Symbol.asyncIterator]() {
							return this
						},
					} as Deno.KvListIterator<unknown>
				}
			}
			const value = Reflect.get(target, property, receiver)
			return typeof value === "function" ? value.bind(target) : value
		},
	}) as Deno.Kv
	return {
		kv: wrapped,
		listCalls: () => listCalls,
		lateReadersSettled: () => lateReaders.length > 0 && releasedReaders === lateReaders.length,
		settle: async () => {
			await Promise.all(lateReaders)
		},
	}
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
			// The wait now runs for a bare 429 too, so the first request absorbs the
			// throttle itself: one channel, nowhere to fail over to, so a short pause
			// and a second attempt beats handing the caller a failure for an upstream
			// that is merely busy. `Retry-After` was absent here — the common shape —
			// which used to skip the wait entirely and return in a millisecond.
			assertEquals((await forwardInference(inbound(model))).status, 200)
			assertEquals(calls, 2)
			await drainHealthSinkForTesting()
			// And the 429 did not bench the channel: on a single-channel deployment a
			// cooldown has nowhere to divert load, so refusing locally would turn one
			// throttled request into minutes of total outage.
			const second = await forwardInference(inbound(model))
			assertEquals(second.status, 200)
			assertEquals(calls, 3)
		} finally {
			globalThis.fetch = originalFetch
			kv.close()
		}
	},
})

Deno.test({
	name: "cooldownMs=0 keeps routing after repeated 429s pass the dead threshold",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const model = "zero-cooldown-rate-limit-model"
		await upsertChannel({ ...channel("zero-cooldown", model, 1), cooldownMs: 0 })

		const originalFetch = globalThis.fetch
		let calls = 0
		// Each rate-limited request now costs two upstream calls: the attempt, then one
		// retry after a short wait, because a single-channel pool has nowhere to fail
		// over to. Nine failing requests is therefore eighteen calls, and the
		// nineteenth is the one that recovers.
		const failingCalls = 18
		globalThis.fetch = (() => {
			calls++
			if (calls <= failingCalls) {
				return Promise.resolve(new Response("busy", { status: 429 }))
			}
			return Promise.resolve(
				Response.json({
					id: "recovered",
					object: "chat.completion",
					choices: [{
						index: 0,
						message: { role: "assistant", content: "recovered" },
						finish_reason: "stop",
					}],
				}),
			)
		}) as typeof fetch

		try {
			for (let attempt = 0; attempt < 9; attempt++) {
				assertEquals((await forwardInference(inbound(model))).status, 429)
			}
			// Eight transient failures normally escalate a channel to `dead`. The
			// tenth request proves a zero cooldown keeps the actual route alive, not
			// merely an in-memory status object that routing later excludes.
			assertEquals((await forwardInference(inbound(model))).status, 200)
			assertEquals(calls, failingCalls + 1)
		} finally {
			globalThis.fetch = originalFetch
			await drainHealthSinkForTesting()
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
		// Nothing was contacted: the pool has no route for this model at all.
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
	name: "every contacted channel failing reports all upstreams failed",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const model = "all-failed-model"
		await upsertChannel(channel("fail-a", model, 2))
		await upsertChannel(channel("fail-b", model, 1))
		const originalFetch = globalThis.fetch
		try {
			globalThis.fetch = (() =>
				Promise.resolve(new Response("busy", { status: 503 }))) as typeof fetch
			const response = await forwardInference(inbound(model))
			assertEquals(response.status, 503)
			const body = await response.json() as {
				error: { message: string; type: string }
				tried: string[]
			}
			// Capacity existed; the providers did not answer. That must not read as
			// "no available upstream", which operators chase as a routing problem.
			assertEquals(body.error.message, "all upstreams failed")
			assertEquals(body.error.type, "service_unavailable")
			assert(Array.isArray(body.tried) && body.tried.length >= 1)
			assert(body.tried.some((note) => note.includes(":503")))
		} finally {
			globalThis.fetch = originalFetch
			await drainHealthSinkForTesting()
			kv.close()
		}
	},
})

Deno.test({
	name: "a failed last-resort attempt on a cooling channel says the channel was cooling",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const model = "cooling-model"
		await upsertChannel(channel("cooling-only", model, 1))
		// Benched, and the only route for this model. The selector hands it back
		// anyway — a certain 503 is never better than one attempt — and this asserts
		// the resulting failure is attributed to the bench rather than to the pool.
		await kv.set(["health", "cooling-only", "openai"], {
			channelId: "cooling-only",
			status: "cooldown",
			consecutiveFailures: 3,
			cooldownUntil: Date.now() + 600_000,
		})
		const originalFetch = globalThis.fetch
		try {
			globalThis.fetch = (() =>
				Promise.resolve(new Response("busy", { status: 503 }))) as typeof fetch
			const response = await forwardInference(inbound(model))
			assertEquals(response.status, 503)
			const body = await response.json() as {
				error: { message: string }
				tried: string[]
				excluded?: string[]
			}
			// "all upstreams failed" would be true and useless here: the one upstream
			// tried was already known to be struggling, so the operator's next move is
			// to wait for the deadline, not to investigate a healthy channel that broke.
			assertEquals(body.error.message, "the only upstream was cooling down and failed")
			assert(Array.isArray(body.tried) && body.tried.length >= 1)
			assertEquals(body.excluded, ["cooling-only:openai:cooldown"])
		} finally {
			globalThis.fetch = originalFetch
			await drainHealthSinkForTesting()
			kv.close()
		}
	},
})

Deno.test({
	name: "a channel that serves the model but has no chat endpoint says so",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const model = "grok-4.5"
		// The live failure, end to end. This channel is enabled, reachable, and lists
		// the model — the probe simply never confirmed an endpoint that can carry a
		// conversation, because the relay dispatches on `model` and answered the
		// empty-bodied probe with a complaint about the body. Routing refuses before
		// anything is contacted, which is why the response arrives in ~1ms.
		const relay = channel("image-relay", model, 1)
		relay.compat.openai = {
			baseUrl: "https://image-relay.example.com",
			models: [model],
		}
		await upsertChannel(relay)
		await kv.set(["capabilities", "image-relay"], {
			probedAt: Date.now(),
			openai: {
				reachable: true,
				endpoints: { models: true, chat: false, images: true, imageEdits: true },
				models: [model],
			},
		})
		const originalFetch = globalThis.fetch
		let contacted = 0
		try {
			globalThis.fetch = (() => {
				contacted++
				return Promise.resolve(new Response("should not be reached", { status: 200 }))
			}) as typeof fetch
			const response = await forwardInference(inbound(model))
			assertEquals(response.status, 503)
			const body = await response.json() as {
				error: { message: string }
				tried?: string[]
				excluded?: string[]
			}
			// The whole point. "no available upstream" reads as "nothing is configured",
			// which sends the reader to add a channel they already have; this names the
			// probe verdict that actually blocked the request.
			assertEquals(
				body.error.message,
				"matching upstreams serve this model but expose no endpoint that can carry this request",
			)
			// Attributed to a channel, so the reader knows which one to re-probe. This
			// list used to be absent entirely for this case — routing dropped the reason
			// on the floor, leaving a 503 with nothing tried and nothing excluded.
			assertEquals(body.excluded, ["image-relay:openai:no_endpoint"])
			// Nothing was attempted, so there is no upstream message anywhere in this
			// response — the sentence above is the only account the client gets.
			assertEquals(body.tried ?? [], [])
			// And nothing was contacted, which is why it was instant.
			assertEquals(contacted, 0)
		} finally {
			globalThis.fetch = originalFetch
			await drainHealthSinkForTesting()
			kv.close()
		}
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
	name: "a 429 with no Retry-After is still waited out on a lone channel",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const model = "bare-429-model"
		await upsertChannel(channel("bare-429", model, 1))
		const originalFetch = globalThis.fetch
		let calls = 0
		globalThis.fetch = (() => {
			calls++
			// No Retry-After. The header is optional and plenty of relays omit it, which
			// made this the common shape — and requiring one skipped the wait entirely,
			// so a rate-limited single-channel pool failed in a millisecond. Every
			// earlier test set the header, which is why the gap survived.
			if (calls === 1) return Promise.resolve(new Response("busy", { status: 429 }))
			return Promise.resolve(
				Response.json({
					id: "ok",
					object: "chat.completion",
					choices: [{
						index: 0,
						message: { role: "assistant", content: "hi" },
						finish_reason: "stop",
					}],
				}),
			)
		}) as typeof fetch
		try {
			const started = Date.now()
			const response = await forwardInference(inbound(model))
			assertEquals(response.status, 200)
			assertEquals(calls, 2)
			// A guess, so it is deliberately shorter than the ceiling a named delay may
			// claim — but it is a real pause, not an immediate re-dial of a pool that
			// just said no.
			assert(
				Date.now() - started >= 1_500,
				`expected a short wait before retrying, took ${Date.now() - started}ms`,
			)
		} finally {
			globalThis.fetch = originalFetch
			await drainHealthSinkForTesting()
			kv.close()
		}
	},
})

Deno.test({
	name: "a bare 429 that stays limited still advises the client when to come back",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const model = "bare-429-persistent-model"
		await upsertChannel(channel("bare-429-persistent", model, 1))
		const originalFetch = globalThis.fetch
		globalThis.fetch = (() =>
			Promise.resolve(new Response("busy", { status: 429 }))) as typeof fetch
		try {
			const response = await forwardInference(inbound(model))
			assertEquals(response.status, 429)
			// Relaying the upstream's silence left the client to invent an interval,
			// which in practice means retrying at once against a pool that just refused.
			assertExists(response.headers.get("retry-after"))
			await response.body?.cancel()
		} finally {
			globalThis.fetch = originalFetch
			await drainHealthSinkForTesting()
			kv.close()
		}
	},
})

Deno.test({
	name: "a single rate-limited channel says there was nowhere to fail over to",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const model = "glm-5.2"
		// Still limited when the wait is over, which is what makes this the failure
		// report rather than the recovery case: one wait is spent, not a loop until
		// the quota refills, so the second rejection is the answer.
		await upsertChannel(channel("sole-limited", model, 1))
		const originalFetch = globalThis.fetch
		let calls = 0
		globalThis.fetch = (() => {
			calls++
			return Promise.resolve(
				new Response("slow down", { status: 429, headers: { "retry-after": "1" } }),
			)
		}) as typeof fetch
		try {
			const response = await forwardInference(inbound(model))
			assertEquals(response.status, 429)
			// One wait, one retry — then the honest 429.
			assertEquals(calls, 2)
			assertEquals(response.headers.get("retry-after"), "1")
			const body = await response.json() as {
				error: { message: string; type: string }
				tried: string[]
			}
			// "all upstreams failed" is what this used to say. Nothing failed — the
			// quota is spent, and there was no second channel to try. Those call for
			// waiting and for adding a channel respectively; neither is "check health".
			assertEquals(body.error.message, "the only upstream is rate limited")
			assertEquals(body.error.type, "rate_limit_error")
			assertEquals(body.tried, ["sole-limited:429"])
		} finally {
			globalThis.fetch = originalFetch
			await drainHealthSinkForTesting()
			kv.close()
		}
	},
})

Deno.test({
	name: "a lone rate-limited channel is retried once after its Retry-After",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const model = "sole-channel-model"
		await upsertChannel(channel("sole-wait", model, 1))
		const originalFetch = globalThis.fetch
		let calls = 0
		globalThis.fetch = (() => {
			calls++
			// Limited on admission, then fine — the case the wait exists for. A short
			// Retry-After keeps the test honest about waiting rather than mocking time.
			if (calls === 1) {
				return Promise.resolve(
					new Response("slow down", { status: 429, headers: { "retry-after": "1" } }),
				)
			}
			return Promise.resolve(
				Response.json({
					id: "ok",
					choices: [{ message: { role: "assistant", content: "hi" } }],
				}),
			)
		}) as typeof fetch
		try {
			const started = Date.now()
			const response = await forwardInference(inbound(model))
			// Failing over is the normal answer to a 429, but a single-channel pool has
			// nowhere to fail over to, so the alternative to waiting is refusing a
			// channel that is merely busy — instantly, which reads as giving up.
			assertEquals(response.status, 200)
			assertEquals(calls, 2)
			// The provider named one second; the wait is real, not skipped.
			assert(
				Date.now() - started >= 900,
				`expected to wait out the Retry-After, took ${Date.now() - started}ms`,
			)
		} finally {
			globalThis.fetch = originalFetch
			await drainHealthSinkForTesting()
			kv.close()
		}
	},
})

Deno.test({
	name: "a failed route refresh after a 429 preserves the provider rejection",
	permissions: { env: true, read: true, write: true },
	fn: async (t) => {
		for (const mode of ["throw", "stall"] as const) {
			await t.step(
				mode === "throw" ? "refresh rejects" : "refresh exceeds its deadline",
				async () => {
					const kv = await Deno.openKv(":memory:")
					setKvForTesting(kv)
					const model = `refresh-${mode}-model`
					await upsertChannel(channel(`refresh-${mode}`, model, 1))
					const disrupted = disruptRouteRefresh(kv, mode)
					setKvForTesting(disrupted.kv)
					const originalFetch = globalThis.fetch
					let calls = 0
					globalThis.fetch = (() => {
						calls++
						return Promise.resolve(
							new Response("busy", { status: 429, headers: { "retry-after": "0" } }),
						)
					}) as typeof fetch
					try {
						const response = await forwardInference(inbound(model))
						assertEquals(response.status, 429)
						assertEquals(response.headers.get("retry-after"), "1")
						const body = await response.json() as {
							error: { message: string; type: string }
							tried: string[]
						}
						assertEquals(body.error.message, "the only upstream is rate limited")
						assertEquals(body.error.type, "rate_limit_error")
						assertEquals(body.tried, [`refresh-${mode}:429`])
						assertEquals(calls, 1)
						assert(disrupted.listCalls() > 3, "the post-wait snapshot was not attempted")
						if (mode === "stall") {
							assertEquals(disrupted.lateReadersSettled(), false)
						}
					} finally {
						globalThis.fetch = originalFetch
						await disrupted.settle()
						await drainHealthSinkForTesting()
						kv.close()
					}
				},
			)
		}
	},
})

Deno.test({
	name: "a Retry-After longer than the wait ceiling is returned rather than waited out",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const model = "long-wait-model"
		await upsertChannel(channel("long-wait", model, 1))
		const originalFetch = globalThis.fetch
		let calls = 0
		globalThis.fetch = (() => {
			calls++
			return Promise.resolve(
				new Response("come back later", {
					status: 429,
					// Far past MAX_RATE_LIMIT_WAIT_MS. Holding a client for this long is
					// worse than answering: the caller can schedule it from Retry-After.
					headers: { "retry-after": "600" },
				}),
			)
		}) as typeof fetch
		try {
			const started = Date.now()
			const response = await forwardInference(inbound(model))
			assertEquals(response.status, 429)
			assertEquals(calls, 1)
			assertEquals(response.headers.get("retry-after"), "600")
			assert(Date.now() - started < 2_000, "must not hold the request for a long Retry-After")
			await response.body?.cancel()
		} finally {
			globalThis.fetch = originalFetch
			await drainHealthSinkForTesting()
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
	name: "client abort while reading an upstream auth error does not penalize the channel",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const model = "abort-auth-body-model"
		const configured = channel("abort-auth-body", model, 1)
		await upsertChannel(configured)
		const originalFetch = globalThis.fetch
		globalThis.fetch = (() =>
			Promise.resolve(
				new Response(new ReadableStream<Uint8Array>({}), {
					status: 401,
					headers: { "content-type": "application/json" },
				}),
			)) as typeof fetch
		const controller = new AbortController()
		try {
			const pending = forwardInference(inbound(model), {}, { signal: controller.signal })
			setTimeout(() => controller.abort(), 5)
			const response = await pending
			assertEquals(response.status, 499)
			assertEquals(await getHealth(configured.id), null)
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
