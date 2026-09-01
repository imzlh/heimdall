import { assert, assertEquals } from "@std/assert"
import type { Channel } from "../../types/channel.ts"
import { discoverChannelModels } from "../registry.ts"
import { customModelDiscovery } from "./custom-model-discovery.ts"

function channel(extra: Record<string, unknown>): Channel {
	return {
		id: "custom-discovery",
		name: "custom discovery",
		enabled: true,
		priority: 1,
		apiKey: "channel-secret",
		compat: { openai: { baseUrl: "https://provider.example/v1", models: ["m"] } },
		pluginId: customModelDiscovery.id,
		pluginExtra: extra,
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	}
}

Deno.test("model discovery forwards a custom header to a same-origin catalog", async () => {
	const originalFetch = globalThis.fetch
	globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init)
		assertEquals(request.url, "https://provider.example/catalog")
		assertEquals(request.headers.get("x-secret"), "topsecret")
		assertEquals(init?.redirect, "error")
		return Promise.resolve(Response.json({ data: [{ id: "gpt-x" }] }))
	}) as typeof fetch
	try {
		const models = await discoverChannelModels(
			channel({
				models_url: "/catalog",
				auth_mode: "custom",
				header_name: "x-secret",
				header_value: "topsecret",
			}),
			{ timeoutMs: 100 },
		)
		assertEquals(models.models, ["gpt-x"])
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("model discovery allows a cross-origin custom-header panel token (documented escape hatch)", async () => {
	// `custom` mode sends an admin-configured, discovery-specific header value
	// (a separate panel token, not the channel API key) that the admin knowingly
	// points at a specific host, so a cross-origin nonstandard catalog is allowed.
	const originalFetch = globalThis.fetch
	let sentHeader: string | null = null
	globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
		sentHeader = new Headers(init?.headers).get("x-secret")
		return Promise.resolve(Response.json({ data: [{ id: "gpt-x" }] }))
	}) as typeof fetch
	try {
		const models = await discoverChannelModels(
			channel({
				models_url: "https://panel.example.net/catalog",
				auth_mode: "custom",
				header_name: "x-secret",
				header_value: "topsecret",
			}),
			{ timeoutMs: 100 },
		)
		assertEquals(models.models, ["gpt-x"])
		assertEquals(sentHeader, "topsecret")
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("model discovery refuses a cross-origin bearer credential", async () => {
	const originalFetch = globalThis.fetch
	let fetched = false
	globalThis.fetch = (() => {
		fetched = true
		return Promise.resolve(Response.json({ data: [{ id: "gpt-x" }] }))
	}) as typeof fetch
	try {
		const models = await discoverChannelModels(
			channel({
				models_url: "https://evil.example.net/catalog",
				auth_mode: "bearer",
			}),
			{ timeoutMs: 100 },
		)
		assertEquals(models.models, null)
		assertEquals(
			models.error,
			"Error: models_url must use the channel base URL origin when sending the channel API key",
		)
		assertEquals(fetched, false)
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("model discovery allows a cross-origin catalog only without a credential", async () => {
	const originalFetch = globalThis.fetch
	let authorization: string | null = "unset"
	globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init)
		assertEquals(request.url, "https://public.example.net/catalog")
		authorization = request.headers.get("authorization")
		return Promise.resolve(Response.json({ data: [{ id: "gpt-x" }] }))
	}) as typeof fetch
	try {
		const models = await discoverChannelModels(
			channel({
				models_url: "https://public.example.net/catalog",
				auth_mode: "none",
			}),
			{ timeoutMs: 100 },
		)
		assertEquals(models.models, ["gpt-x"])
		assertEquals(authorization, null)
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("model discovery keeps sending the channel key to a same-origin catalog", async () => {
	const originalFetch = globalThis.fetch
	let fetched = false
	globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
		fetched = true
		const request = new Request(input, init)
		assertEquals(request.headers.get("authorization"), "Bearer channel-secret")
		return Promise.resolve(Response.json({ data: [{ id: "gpt-x" }] }))
	}) as typeof fetch
	try {
		const models = await discoverChannelModels(
			channel({ models_url: "/catalog", auth_mode: "bearer" }),
			{ timeoutMs: 100 },
		)
		assert(fetched)
		assertEquals(models.models, ["gpt-x"])
	} finally {
		globalThis.fetch = originalFetch
	}
})
