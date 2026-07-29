import { assertEquals } from "@std/assert"
import { createProxyApp } from "./proxy-routes.ts"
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
			await new Promise((r) => setTimeout(r, 30))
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
