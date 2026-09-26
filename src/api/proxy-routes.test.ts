import { assertEquals } from "@std/assert"
import { createProxyApp, DEFAULT_RATE_LIMIT_PER_MIN } from "./proxy-routes.ts"
import { setKvForTesting } from "../store/kv.ts"
import { updateSettings } from "../store/settings.ts"
import { resetRateLimits } from "../util/ratelimit.ts"
import { upsertChannel } from "../store/channels.ts"
import { setCapabilities } from "../store/capabilities.ts"
import { drainHealthSinkForTesting } from "../proxy/forward.ts"
import { drainStatsSinkForTesting } from "../proxy/stats-hooks.ts"
import { getDailyStats } from "../store/stats.ts"
import {
	registerBusinessCapability,
	unregisterBusinessCapability,
} from "../plugins/business/index.ts"

async function freshProxyApp(
	proxyApiKey = "sk-test",
	chatMessageHandler?: (body: unknown, options?: { signal?: AbortSignal }) => Promise<Response>,
	maxRequestBytes?: number,
) {
	// Previous tests may have scheduled fire-and-forget observability writes.
	// Drain them before replacing the process-global test KV so those writes do
	// not target a store that a prior test has already closed.
	await drainStatsSinkForTesting()
	await drainHealthSinkForTesting()
	const kv = await Deno.openKv(":memory:")
	setKvForTesting(kv)
	await updateSettings({ proxyApiKey })
	return {
		app: createProxyApp({ rateLimitPerMin: 0, chatMessageHandler, maxRequestBytes }),
		kv,
	}
}

Deno.test({
	name: "POST /v1/embeddings dispatches through the Phase 8 embedding capability",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const { app, kv } = await freshProxyApp()
		let invoked = false
		registerBusinessCapability({
			id: "operation.embedding",
			role: "operation",
			invoke: (input: { inbound: { endpoint: string; model?: string } }) => {
				invoked = true
				assertEquals(input.inbound.endpoint, "openai.embeddings")
				assertEquals(input.inbound.model, "embedding-model")
				return Promise.resolve(Response.json({ object: "list", data: [] }))
			},
		})
		try {
			const response = await app.request("/v1/embeddings", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-api-key": "sk-test",
				},
				body: JSON.stringify({ model: "embedding-model", input: "hello" }),
			})
			assertEquals(response.status, 200)
			assertEquals(invoked, true)
			assertEquals(await response.json(), { object: "list", data: [] })
		} finally {
			unregisterBusinessCapability("operation.embedding")
			resetRateLimits()
			kv.close()
		}
	},
})

Deno.test({
	name: "/v1 authentication uses the registered business capability active path",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const { app, kv } = await freshProxyApp(
			"sk-expected",
			() => Promise.resolve(Response.json({ ok: true })),
		)
		let receivedInput: { presented: string | null; expected: string } | undefined
		let receivedSignal: AbortSignal | undefined
		let receivedDeadline: number | undefined

		registerBusinessCapability({
			id: "authentication.proxy",
			role: "authentication",
			invoke: (input: { presented: string | null; expected: string }, context) => {
				receivedInput = input
				receivedSignal = context.signal
				receivedDeadline = context.deadline
				return Promise.resolve(true)
			},
		})

		try {
			const response = await app.request("/v1/chat/message", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-api-key": "plugin-accepted",
				},
				body: JSON.stringify({ model: "m", messages: [] }),
			})

			assertEquals(response.status, 200)
			assertEquals(receivedInput, {
				presented: "plugin-accepted",
				expected: "sk-expected",
			})
			assertEquals(receivedSignal instanceof AbortSignal, true)
			assertEquals(typeof receivedDeadline, "number")
			assertEquals((receivedDeadline ?? 0) > Date.now(), true)
		} finally {
			unregisterBusinessCapability("authentication.proxy")
			resetRateLimits()
			kv.close()
		}
	},
})

Deno.test({
	name: "/v1 rate limiting uses the registered business capability active path",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		let handlerCalled = false
		const { app, kv } = await freshProxyApp("sk-test", () => {
			handlerCalled = true
			return Promise.resolve(Response.json({ ok: true }))
		})
		let receivedInput: {
			key: string
			limit: number
			category: "authentication" | "request"
		} | undefined
		let receivedSignal: AbortSignal | undefined
		let receivedDeadline: number | undefined

		registerBusinessCapability({
			id: "rate-limit.proxy",
			role: "rate-limit",
			invoke: (input: {
				key: string
				limit: number
				category: "authentication" | "request"
			}, context) => {
				receivedInput = input
				receivedSignal = context.signal
				receivedDeadline = context.deadline
				return Promise.resolve(false)
			},
		})

		try {
			const response = await app.request("/v1/chat/message", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-api-key": "sk-test",
				},
				body: JSON.stringify({ model: "m", messages: [] }),
			})

			assertEquals(response.status, 429)
			assertEquals(handlerCalled, false)
			assertEquals(receivedInput?.category, "request")
			assertEquals(receivedInput?.limit, 0)
			assertEquals(typeof receivedInput?.key, "string")
			assertEquals(receivedSignal instanceof AbortSignal, true)
			assertEquals(typeof receivedDeadline, "number")
			assertEquals((receivedDeadline ?? 0) > Date.now(), true)
		} finally {
			unregisterBusinessCapability("rate-limit.proxy")
			resetRateLimits()
			kv.close()
		}
	},
})

Deno.test({
	name: "POST /v1/images/edits accepts OpenAI multipart without losing the image",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const { app, kv } = await freshProxyApp()
		const originalFetch = globalThis.fetch
		const seen: string[] = []
		try {
			await upsertChannel({
				id: "multipart-editor",
				name: "paid editor",
				enabled: true,
				priority: 1,
				apiKey: "sk-upstream",
				compat: {
					openai: {
						baseUrl: "https://paid-editor.example/v1",
						models: ["provider-image"],
					},
				},
				modelMap: { "public-image": "provider-image" },
				createdAt: "",
				updatedAt: "",
			})
			await setCapabilities("multipart-editor", {
				probedAt: Date.now(),
				openai: {
					reachable: true,
					endpoints: { images: true, imageEdits: true },
					models: ["provider-image"],
				},
			})
			globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
				seen.push(String(input instanceof Request ? input.url : input))
				const headers = new Headers(init?.headers)
				assertEquals(headers.has("content-type"), false)
				const form = init?.body as FormData
				assertEquals(form.get("model"), "provider-image")
				assertEquals(form.get("prompt"), "make it blue")
				const image = form.get("image") as File
				assertEquals(image.name, "source.png")
				assertEquals(image.type, "image/png")
				assertEquals([...new Uint8Array(await image.arrayBuffer())], [137, 80, 78, 71])
				return Response.json({ data: [{ b64_json: "AA==" }] })
			}) as typeof fetch

			const form = new FormData()
			form.set("model", "public-image")
			form.set("prompt", "make it blue")
			form.set(
				"image",
				new File([new Uint8Array([137, 80, 78, 71])], "source.png", {
					type: "image/png",
				}),
			)
			const before = (await getDailyStats()).counters
			const response = await app.request("/v1/images/edits", {
				method: "POST",
				headers: { "x-api-key": "sk-test" },
				body: form,
			})

			assertEquals(response.status, 200)
			assertEquals(await response.json(), { data: [{ b64_json: "AA==" }] })
			assertEquals(seen, ["https://paid-editor.example/v1/images/edits"])
			// The data plane intentionally records stats off the response path. Wait
			// until this request's two producers have both reached the test sink before
			// closing its in-memory KV.
			let counters = (await getDailyStats()).counters
			for (
				let i = 0;
				i < 100 &&
				(counters.requests - before.requests !== 1 ||
					counters.successes - before.successes !== 1);
				i++
			) {
				await new Promise((resolve) => setTimeout(resolve, 5))
				await drainStatsSinkForTesting()
				counters = (await getDailyStats()).counters
			}
			assertEquals(counters.requests - before.requests, 1)
			assertEquals(counters.successes - before.successes, 1)
		} finally {
			globalThis.fetch = originalFetch
			await drainHealthSinkForTesting()
			await drainStatsSinkForTesting()
			kv.close()
		}
	},
})

Deno.test({
	name: "malformed image-edit multipart is rejected before any paid upstream",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const { app, kv } = await freshProxyApp()
		const originalFetch = globalThis.fetch
		let fetched = false
		globalThis.fetch = (() => {
			fetched = true
			return Promise.resolve(Response.json({ data: [] }))
		}) as typeof fetch
		try {
			const response = await app.request("/v1/images/edits", {
				method: "POST",
				headers: {
					"content-type": "multipart/form-data; boundary=broken",
					"x-api-key": "sk-test",
				},
				body: "not a multipart body",
			})
			assertEquals(response.status, 400)
			assertEquals(fetched, false)
		} finally {
			globalThis.fetch = originalFetch
			kv.close()
		}
	},
})

Deno.test({
	name: "non-multipart image edits are rejected before any paid upstream",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const { app, kv } = await freshProxyApp()
		const originalFetch = globalThis.fetch
		let fetched = false
		globalThis.fetch = (() => {
			fetched = true
			return Promise.resolve(Response.json({ data: [] }))
		}) as typeof fetch
		try {
			const response = await app.request("/v1/images/edits", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-api-key": "sk-test",
				},
				body: JSON.stringify({
					model: "public-image",
					prompt: "make it blue",
					image: "data:image/png;base64,iVBORw0KGgo=",
				}),
			})
			assertEquals(response.status, 400)
			assertEquals(await response.json(), {
				error: {
					message: "image edits require multipart/form-data",
					type: "invalid_request_error",
				},
			})
			assertEquals(fetched, false)
		} finally {
			globalThis.fetch = originalFetch
			kv.close()
		}
	},
})

Deno.test({
	name: "incomplete image-edit multipart is rejected before any paid upstream",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const { app, kv } = await freshProxyApp()
		const originalFetch = globalThis.fetch
		let fetched = false
		globalThis.fetch = (() => {
			fetched = true
			return Promise.resolve(Response.json({ data: [] }))
		}) as typeof fetch
		try {
			const noImage = new FormData()
			noImage.set("model", "public-image")
			noImage.set("prompt", "make it blue")
			const noPrompt = new FormData()
			noPrompt.set("model", "public-image")
			noPrompt.set("image", new File([new Uint8Array([137, 80, 78, 71])], "source.png"))

			for (const form of [noImage, noPrompt]) {
				const response = await app.request("/v1/images/edits", {
					method: "POST",
					headers: { "x-api-key": "sk-test" },
					body: form,
				})
				assertEquals(response.status, 400)
			}
			assertEquals(fetched, false)
		} finally {
			globalThis.fetch = originalFetch
			kv.close()
		}
	},
})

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
	name: "/v1: registered authentication plugin controls the active proxy path",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const { app, kv } = await freshProxyApp(
			"sk-core",
			() => Promise.resolve(Response.json({ ok: true })),
		)
		let invocations = 0
		registerBusinessCapability({
			id: "authentication.proxy",
			role: "authentication",
			invoke: (input) => {
				invocations++
				const { presented, expected } = input as {
					presented?: string
					expected: string
				}
				assertEquals(expected, "sk-core")
				return Promise.resolve(presented === "sk-plugin")
			},
		})
		try {
			const accepted = await app.request("/v1/chat/message", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-api-key": "sk-plugin",
				},
				body: JSON.stringify({ model: "m", messages: [] }),
			})
			assertEquals(accepted.status, 200)

			const rejected = await app.request("/v1/chat/message", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-api-key": "sk-core",
				},
				body: JSON.stringify({ model: "m", messages: [] }),
			})
			assertEquals(rejected.status, 401)
			assertEquals(invocations, 2)
		} finally {
			unregisterBusinessCapability("authentication.proxy")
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
	name: "GET /v1/models uses the registered catalog aggregation capability",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const { app, kv } = await freshCatalogApp(["legacy-model"])
		let invocations = 0
		registerBusinessCapability({
			id: "catalog.public",
			role: "catalog",
			invoke: (input) => {
				invocations++
				assertEquals(input, { endpoint: "openai.models" })
				return Promise.resolve(["plugin-model"])
			},
		})
		try {
			const res = await app.request("/v1/models", {
				headers: { "x-api-key": "sk-catalog" },
			})
			assertEquals(res.status, 200)
			const body = await res.json() as { data: Array<{ id: string }> }
			assertEquals(body.data.map((entry) => entry.id), ["plugin-model"])
			assertEquals(invocations, 1)
		} finally {
			unregisterBusinessCapability("catalog.public")
			resetRateLimits()
			kv.close()
		}
	},
})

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
			const openai = await app.request("/v1/models", {
				headers: { "x-api-key": "sk-catalog" },
			})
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
