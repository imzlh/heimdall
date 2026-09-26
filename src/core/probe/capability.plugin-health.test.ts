import { assert, assertEquals, assertLess } from "@std/assert"
import type { Channel } from "../../types/channel.ts"
import { probeChannel } from "./capability.ts"

function channel(extra: Record<string, unknown>): Channel {
	return {
		id: "plugin-health-channel",
		name: "plugin health channel",
		enabled: true,
		priority: 1,
		apiKey: "channel-key",
		compat: { openai: { baseUrl: "https://provider.example", models: ["manual-model"] } },
		pluginId: "custom-health-probe",
		pluginExtra: extra,
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	}
}

Deno.test({
	name: "plugin health can correct an upstream that rejects generic endpoint probes",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		globalThis.fetch = ((input: RequestInfo | URL) => {
			const url = typeof input === "string"
				? input
				: input instanceof URL
				? input.href
				: input.url
			if (url === "https://provider.example/healthz") {
				return Promise.resolve(new Response(null, { status: 204 }))
			}
			return Promise.resolve(new Response("not found", { status: 404 }))
		}) as typeof fetch
		try {
			const caps = await probeChannel(
				channel({ health_url: "/healthz", auth_mode: "bearer" }),
			)
			assertEquals(caps.openai?.reachable, true)
			assertEquals(caps.openai?.endpoints.chat, false)
			assertEquals(caps.pluginHealth?.pluginId, "custom-health-probe")
			assertEquals(caps.pluginHealth?.healthy, true)
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "an explicit unhealthy plugin result vetoes the generic reachability result",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		globalThis.fetch = ((input: RequestInfo | URL) => {
			const url = typeof input === "string"
				? input
				: input instanceof URL
				? input.href
				: input.url
			if (url === "https://provider.example/healthz") {
				return Promise.resolve(new Response("maintenance", { status: 503 }))
			}
			if (url.endsWith("/v1/models")) {
				return Promise.resolve(Response.json({ data: [{ id: "standard-model" }] }))
			}
			return Promise.resolve(new Response("invalid body", { status: 400 }))
		}) as typeof fetch
		try {
			const caps = await probeChannel(channel({ health_url: "/healthz", auth_mode: "none" }))
			assertEquals(caps.openai?.endpoints.chat, true)
			assertEquals(caps.openai?.reachable, false)
			assertEquals(caps.pluginHealth?.healthy, false)
			assertEquals(caps.openai?.error, "health endpoint returned HTTP 503")
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "plugin health exceptions preserve the default probe result",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		globalThis.fetch = ((input: RequestInfo | URL) => {
			const url = typeof input === "string"
				? input
				: input instanceof URL
				? input.href
				: input.url
			if (url.endsWith("/v1/models")) {
				return Promise.resolve(Response.json({ data: [{ id: "standard-model" }] }))
			}
			return Promise.resolve(new Response("invalid body", { status: 400 }))
		}) as typeof fetch
		try {
			const caps = await probeChannel(
				channel({ health_url: "https://different.example/health", auth_mode: "bearer" }),
			)
			assertEquals(caps.openai?.reachable, true)
			assertEquals(caps.pluginHealth, undefined)
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "a healthy plugin cannot mask explicit inference authentication rejection",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		globalThis.fetch = ((input: RequestInfo | URL) => {
			const url = typeof input === "string"
				? input
				: input instanceof URL
				? input.href
				: input.url
			if (url === "https://provider.example/healthz") {
				return Promise.resolve(new Response(null, { status: 204 }))
			}
			if (url.endsWith("/chat/completions")) {
				return Promise.resolve(new Response("invalid key", { status: 401 }))
			}
			return Promise.resolve(new Response("not found", { status: 404 }))
		}) as typeof fetch
		try {
			const caps = await probeChannel(channel({ health_url: "/healthz", auth_mode: "none" }))
			assertEquals(caps.pluginHealth?.healthy, true)
			assertEquals(caps.openai?.reachable, false)
			assertEquals(caps.openai?.error, "upstream authentication rejected")
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "channel deadline cancels plugin health IO without discarding completed core results",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		let healthSignal: AbortSignal | undefined
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string"
				? input
				: input instanceof URL
				? input.href
				: input.url
			if (url === "https://provider.example/healthz") {
				healthSignal = init?.signal ?? undefined
				assert(healthSignal)
				return new Promise<Response>((_resolve, reject) => {
					const abort = () =>
						reject(healthSignal?.reason ?? new DOMException("Aborted", "AbortError"))
					if (healthSignal?.aborted) abort()
					else healthSignal?.addEventListener("abort", abort, { once: true })
				})
			}
			if (url.endsWith("/v1/models")) {
				return Promise.resolve(Response.json({ data: [{ id: "standard-model" }] }))
			}
			return Promise.resolve(new Response("invalid body", { status: 400 }))
		}) as typeof fetch
		try {
			const startedAt = performance.now()
			const caps = await probeChannel(
				channel({ health_url: "/healthz", auth_mode: "none" }),
				{ timeoutMs: 20 },
			)
			assertLess(performance.now() - startedAt, 500)
			assertEquals(healthSignal?.aborted, true)
			assertEquals(caps.error, "channel capability probe timed out after 20ms")
			assertEquals(caps.openai?.reachable, true)
			assertEquals(caps.openai?.models, ["standard-model"])
			assertEquals(caps.pluginHealth, undefined)
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})
