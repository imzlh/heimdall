import { assertEquals } from "@std/assert"
import { createProxyApp, DEFAULT_RATE_LIMIT_PER_MIN } from "./proxy-routes.ts"
import { setKvForTesting } from "../store/kv.ts"
import { updateSettings } from "../store/settings.ts"
import { resetRateLimits } from "../util/ratelimit.ts"

async function freshProxyApp(
	proxyApiKey = "sk-test",
	chatMessageHandler?: (body: unknown, options?: { signal?: AbortSignal }) => Promise<Response>,
	maxRequestBytes?: number,
) {
	const kv = await Deno.openKv(":memory:")
	setKvForTesting(kv)
	await updateSettings({ proxyApiKey })
	return {
		app: createProxyApp({ rateLimitPerMin: 0, chatMessageHandler, maxRequestBytes }),
		kv,
	}
}

Deno.test({
	name: "/v1/chat/message: rejects missing proxy key",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const { app, kv } = await freshProxyApp()
		try {
			const res = await app.request("/v1/chat/message", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ model: "m", messages: [] }),
			})
			assertEquals(res.status, 401)
			const body = await res.json()
			assertEquals(body.error.type, "auth_error")
		} finally {
			kv.close()
		}
	},
})

Deno.test("public requests share a stalled settings read", async () => {
	let calls = 0
	let resolve!: (settings: Record<PropertyKey, never>) => void
	const stalled = new Promise<Record<PropertyKey, never>>((ok) => resolve = ok)
	const app = createProxyApp({
		rateLimitPerMin: 0,
		loadSettings: () => {
			calls++
			return stalled
		},
	})

	const requests = Array.from({ length: 20 }, () => app.request("/v1/unknown"))
	await Promise.resolve()
	await Promise.resolve()
	assertEquals(calls, 1)
	resolve({})
	assertEquals(
		(await Promise.all(requests)).map((response) => response.status),
		Array(20).fill(404),
	)
})

Deno.test({
	name: "/v1/chat/message: applies a saved rate limit without restarting the app",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		resetRateLimits()
		await updateSettings({ proxyApiKey: "sk-test", rateLimitPerMin: 1 })
		const app = createProxyApp({
			chatMessageHandler: () => Promise.resolve(Response.json({ ok: true })),
		})
		const request = () =>
			app.request("/v1/chat/message", {
				method: "POST",
				headers: { "content-type": "application/json", "x-api-key": "sk-test" },
				body: JSON.stringify({ model: "m", messages: [] }),
			})
		try {
			assertEquals((await request()).status, 200)
			assertEquals((await request()).status, 429)
			await updateSettings({ rateLimitPerMin: 0 })
			assertEquals((await request()).status, 200)
		} finally {
			resetRateLimits()
			kv.close()
		}
	},
})

Deno.test({
	name: "/v1 rate limit cannot be bypassed by rotating forwarded IP headers",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		resetRateLimits()
		await updateSettings({ proxyApiKey: "sk-rate-credential", rateLimitPerMin: 1 })
		const app = createProxyApp({
			chatMessageHandler: () => Promise.resolve(Response.json({ ok: true })),
		})
		const request = (spoofedIp: string, authorization = false) =>
			app.request("/v1/chat/message", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					...(authorization
						? { authorization: "Bearer sk-rate-credential" }
						: { "x-api-key": "sk-rate-credential" }),
					"x-forwarded-for": spoofedIp,
				},
				body: JSON.stringify({ model: "m", messages: [] }),
			})
		try {
			assertEquals((await request("198.51.100.10")).status, 200)
			assertEquals((await request("203.0.113.99", true)).status, 429)
		} finally {
			resetRateLimits()
			kv.close()
		}
	},
})

Deno.test({
	name: "/v1 rate limit cannot be bypassed by rotating the credential when no proxy key is set",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		resetRateLimits()
		// No proxy key configured: the credential is entirely unvalidated, so it
		// carries zero trust and must not be able to widen the budget.
		await updateSettings({ proxyApiKey: "", rateLimitPerMin: 3 })
		const app = createProxyApp({
			chatMessageHandler: () => Promise.resolve(Response.json({ ok: true })),
		})
		const request = (credential: string) =>
			app.request("/v1/chat/message", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					authorization: `Bearer ${credential}`,
				},
				body: JSON.stringify({ model: "m", messages: [] }),
			})
		try {
			const statuses: number[] = []
			for (let i = 0; i < 12; i++) {
				statuses.push((await request(`rotating-credential-${i}`)).status)
			}
			assertEquals(statuses.filter((s) => s === 200).length, 3)
			assertEquals(statuses.filter((s) => s === 429).length, 9)
		} finally {
			resetRateLimits()
			kv.close()
		}
	},
})

Deno.test({
	name: "/v1 rate limit cannot be bypassed by rotating the x-api-key header",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		resetRateLimits()
		await updateSettings({ proxyApiKey: "", rateLimitPerMin: 3 })
		const app = createProxyApp({
			chatMessageHandler: () => Promise.resolve(Response.json({ ok: true })),
		})
		try {
			const statuses: number[] = []
			for (let i = 0; i < 12; i++) {
				const res = await app.request("/v1/chat/message", {
					method: "POST",
					headers: { "content-type": "application/json", "x-api-key": `rotating-${i}` },
					body: JSON.stringify({ model: "m", messages: [] }),
				})
				statuses.push(res.status)
			}
			assertEquals(statuses.filter((s) => s === 200).length, 3)
			assertEquals(statuses.filter((s) => s === 429).length, 9)
		} finally {
			resetRateLimits()
			kv.close()
		}
	},
})

Deno.test({
	name: "/v1: failed authentication consumes rate-limit budget",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		resetRateLimits()
		await updateSettings({ proxyApiKey: "sk-correct", rateLimitPerMin: 3 })
		const app = createProxyApp({
			chatMessageHandler: () => Promise.resolve(Response.json({ ok: true })),
		})
		const guess = (attempt: number) =>
			app.request("/v1/chat/message", {
				method: "POST",
				headers: { "content-type": "application/json", "x-api-key": `sk-guess-${attempt}` },
				body: JSON.stringify({ model: "m", messages: [] }),
			})
		try {
			const statuses: number[] = []
			for (let i = 0; i < 10; i++) statuses.push((await guess(i)).status)
			// Guessing is metered: only the first few attempts are answered at all.
			assertEquals(statuses.filter((s) => s === 401).length, 3)
			assertEquals(statuses.filter((s) => s === 429).length, 7)
		} finally {
			resetRateLimits()
			kv.close()
		}
	},
})

Deno.test({
	name: "/v1: brute-force attempts do not starve a valid credential's budget",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		resetRateLimits()
		await updateSettings({ proxyApiKey: "sk-correct", rateLimitPerMin: 2 })
		const app = createProxyApp({
			chatMessageHandler: () => Promise.resolve(Response.json({ ok: true })),
		})
		try {
			for (let i = 0; i < 5; i++) {
				await app.request("/v1/chat/message", {
					method: "POST",
					headers: { "content-type": "application/json", "x-api-key": `sk-guess-${i}` },
					body: JSON.stringify({ model: "m", messages: [] }),
				})
			}
			// Authenticated traffic is metered on its own bucket, so a burst of
			// rejected guesses from the same peer cannot deny service to the
			// operator's real key.
			const ok = await app.request("/v1/chat/message", {
				method: "POST",
				headers: { "content-type": "application/json", "x-api-key": "sk-correct" },
				body: JSON.stringify({ model: "m", messages: [] }),
			})
			assertEquals(ok.status, 200)
		} finally {
			resetRateLimits()
			kv.close()
		}
	},
})

Deno.test({
	name: "GET /v1/models is rate limited",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		resetRateLimits()
		await updateSettings({ proxyApiKey: "sk-models", rateLimitPerMin: 1 })
		const app = createProxyApp()
		const request = () => app.request("/v1/models", { headers: { "x-api-key": "sk-models" } })
		try {
			assertEquals((await request()).status, 200)
			const limited = await request()
			assertEquals(limited.status, 429)
			assertEquals((await limited.json()).error.type, "rate_limit_error")
		} finally {
			resetRateLimits()
			kv.close()
		}
	},
})

Deno.test({
	name: "/v1: a malformed stored rate limit falls back to the default, not to unlimited",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		resetRateLimits()
		await updateSettings({ proxyApiKey: "sk-test" })
		// A corrupt or hand-edited store can yield a non-numeric limit. The
		// limiter reads any non-finite limit as "unlimited", so an unsanitized
		// value would leave every public route unmetered while still appearing
		// configured.
		const app = createProxyApp({
			loadSettings: () =>
				Promise.resolve({
					proxyApiKey: "sk-test",
					rateLimitPerMin: Number.NaN,
				}),
			chatMessageHandler: () => Promise.resolve(Response.json({ ok: true })),
		})
		const request = () =>
			app.request("/v1/chat/message", {
				method: "POST",
				headers: { "content-type": "application/json", "x-api-key": "sk-test" },
				body: JSON.stringify({ model: "m", messages: [] }),
			})
		try {
			const statuses: number[] = []
			for (let i = 0; i < DEFAULT_RATE_LIMIT_PER_MIN + 5; i++) {
				statuses.push((await request()).status)
			}
			assertEquals(statuses.filter((s) => s === 200).length, DEFAULT_RATE_LIMIT_PER_MIN)
			assertEquals(statuses.filter((s) => s === 429).length, 5)
		} finally {
			resetRateLimits()
			kv.close()
		}
	},
})

Deno.test({
	name: "/v1/chat/message: rejects bodies that exceed the configured limit",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		let called = false
		const { app, kv } = await freshProxyApp("sk-test", () => {
			called = true
			return Promise.resolve(Response.json({ ok: true }))
		}, 32)
		try {
			const res = await app.request("/v1/chat/message", {
				method: "POST",
				headers: { "content-type": "application/json", "x-api-key": "sk-test" },
				body: JSON.stringify({ model: "m", messages: [], padding: "x".repeat(64) }),
			})
			assertEquals(res.status, 413)
			assertEquals(called, false)
			assertEquals((await res.json()).error.type, "request_too_large")
		} finally {
			kv.close()
		}
	},
})

Deno.test({
	name: "/v1/chat/message: accepts proxy key and passes valid payload to compat handler",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		let captured: unknown
		const { app, kv } = await freshProxyApp("sk-test", (body) => {
			captured = body
			return Promise.resolve(Response.json({ ok: true }))
		})
		try {
			const payload = { model: "m", messages: [{ role: "user", content: "hi" }] }
			const res = await app.request("/v1/chat/message", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-api-key": "sk-test",
				},
				body: JSON.stringify(payload),
			})
			assertEquals(res.status, 200)
			assertEquals(await res.json(), { ok: true })
			assertEquals(captured, payload)
		} finally {
			kv.close()
		}
	},
})

Deno.test({
	name: "/v1/chat/message: accepts proxy key and returns stable validation errors",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const { app, kv } = await freshProxyApp()
		try {
			const res = await app.request("/v1/chat/message", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"authorization": "Bearer sk-test",
				},
				body: JSON.stringify({ messages: [] }),
			})
			assertEquals(res.status, 400)
			const body = await res.json()
			assertEquals(body.error.message, "model and messages are required")
			assertEquals(body.error.type, "invalid_request_error")
		} finally {
			kv.close()
		}
	},
})

Deno.test({
	name: "/v1/chat/message: successful completion records stats via shipped handler wiring",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const { getDailyStats } = await import("../store/stats.ts")
		const { ChatOrchestrator } = await import("../chat/orchestrator.ts")
		const { clearRecentRequests } = await import("../services/logger.ts")
		const { drainStatsSinkForTesting } = await import("../proxy/stats-hooks.ts")
		clearRecentRequests()

		const usage = { promptTokens: 8, completionTokens: 2, totalTokens: 10 }
		const orchestrator = new ChatOrchestrator(async (_inbound, hooks) => {
			await hooks?.onResult?.({
				channelId: "ch",
				channelName: "N",
				requestedModel: "proxy-lite",
				upstreamProtocol: "openai",
				stream: false,
				status: 200,
				terminal: "success",
				usage,
			})
			return new Response(
				JSON.stringify({ choices: [{ message: { content: "hi" } }] }),
				{ headers: { "content-type": "application/json" } },
			)
		})

		const { app, kv } = await freshProxyApp(
			"sk-test",
			(body, options) => orchestrator.forwardV1ChatMessage(body, options),
		)
		try {
			const before = await getDailyStats()
			const res = await app.request("/v1/chat/message", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-api-key": "sk-test",
				},
				body: JSON.stringify({
					model: "proxy-lite",
					messages: [{ role: "user", content: "hi" }],
				}),
			})
			assertEquals(res.status, 200)
			// Stats are fire-and-forget so they never delay a response, which means a
			// fixed sleep races the write: under load the commit lands after the read
			// and the assertion sees zero. Drain the sink and the per-date buffer so
			// "nothing left to write" is observed rather than guessed.
			await drainStatsSinkForTesting()
			const after = await getDailyStats()
			assertEquals(after.counters.requests - before.counters.requests, 1)
			assertEquals(after.counters.successes - before.counters.successes, 1)
			assertEquals(after.counters.totalTokens - before.counters.totalTokens, 10)
			assertEquals(after.counters.promptTokens - before.counters.promptTokens, 8)
		} finally {
			kv.close()
		}
	},
})

/**
 * Seed one enabled channel so the catalog has entries, and clear the discovery
 * cache so the listing reflects this store rather than a previous test's.
 */
async function freshCatalogApp(models: string[]) {
	const { upsertChannel } = await import("../store/channels.ts")
	const { invalidateModelCatalog } = await import("../core/models/discovery.ts")
	const kv = await Deno.openKv(":memory:")
	setKvForTesting(kv)
	resetRateLimits()
	await updateSettings({ proxyApiKey: "sk-catalog", rateLimitPerMin: 0 })
	if (models.length > 0) {
		await upsertChannel({
			id: "catalog-channel",
			name: "catalog",
			enabled: true,
			priority: 0,
			apiKey: "sk-upstream",
			compat: { openai: { baseUrl: "https://upstream.invalid", models } },
			createdAt: "",
			updatedAt: "",
		})
	}
	invalidateModelCatalog()
	return { app: createProxyApp(), kv }
}

Deno.test({
	name: "GET /v1/models: an OpenAI client receives the OpenAI catalog shape",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const { app, kv } = await freshCatalogApp(["model-a", "model-b"])
		try {
			const res = await app.request("/v1/models", { headers: { "x-api-key": "sk-catalog" } })
			assertEquals(res.status, 200)
			assertEquals(await res.json(), {
				object: "list",
				data: [
					{ id: "model-a", object: "model", created: 0, owned_by: "heimdall" },
					{ id: "model-b", object: "model", created: 0, owned_by: "heimdall" },
				],
			})
		} finally {
			resetRateLimits()
			kv.close()
		}
	},
})

Deno.test({
	name: "GET /v1/models: an Anthropic client receives the Anthropic catalog shape",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const { app, kv } = await freshCatalogApp(["model-a", "model-b"])
		try {
			const res = await app.request("/v1/models", {
				headers: { "x-api-key": "sk-catalog", "anthropic-version": "2023-06-01" },
			})
			assertEquals(res.status, 200)
			assertEquals(await res.json(), {
				data: [
					{
						id: "model-a",
						type: "model",
						display_name: "model-a",
						created_at: "1970-01-01T00:00:00Z",
					},
					{
						id: "model-b",
						type: "model",
						display_name: "model-b",
						created_at: "1970-01-01T00:00:00Z",
					},
				],
				has_more: false,
				first_id: "model-a",
				last_id: "model-b",
			})
		} finally {
			resetRateLimits()
			kv.close()
		}
	},
})

Deno.test({
	name: "GET /v1/models: an empty catalog is well-formed in both shapes",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const { app, kv } = await freshCatalogApp([])
		try {
			const openai = await app.request("/v1/models", { headers: { "x-api-key": "sk-catalog" } })
			assertEquals(openai.status, 200)
			assertEquals(await openai.json(), { object: "list", data: [] })

			const anthropic = await app.request("/v1/models", {
				headers: { "x-api-key": "sk-catalog", "anthropic-version": "2023-06-01" },
			})
			assertEquals(anthropic.status, 200)
			assertEquals(await anthropic.json(), {
				data: [],
				has_more: false,
				first_id: null,
				last_id: null,
			})
		} finally {
			resetRateLimits()
			kv.close()
		}
	},
})

Deno.test({
	name: "GET /v1/models: Anthropic pagination fields agree with the returned data",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const { app, kv } = await freshCatalogApp(["m1", "m2", "m3"])
		try {
			const res = await app.request("/v1/models", {
				headers: { "x-api-key": "sk-catalog", "anthropic-version": "2023-06-01" },
			})
			const body = await res.json() as {
				data: Array<{ id: string }>
				has_more: boolean
				first_id: string | null
				last_id: string | null
			}
			assertEquals(body.data.map((entry) => entry.id), ["m1", "m2", "m3"])
			assertEquals(body.first_id, body.data[0].id)
			assertEquals(body.last_id, body.data[body.data.length - 1].id)
			assertEquals(body.has_more, false)
		} finally {
			resetRateLimits()
			kv.close()
		}
	},
})

Deno.test({
	name: "GET /v1/models: a per-model path keeps serving the protocol-matched catalog",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		// `/v1/models/<id>` classifies as a listing, so it must not fall through to
		// upstream forwarding and must still answer in the caller's protocol.
		const { app, kv } = await freshCatalogApp(["model-a"])
		try {
			const res = await app.request("/v1/models/model-a", {
				headers: { "x-api-key": "sk-catalog", "anthropic-version": "2023-06-01" },
			})
			assertEquals(res.status, 200)
			const body = await res.json() as { data: Array<{ type: string }> }
			assertEquals(body.data[0].type, "model")
		} finally {
			resetRateLimits()
			kv.close()
		}
	},
})
