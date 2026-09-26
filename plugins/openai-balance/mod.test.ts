import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert"
import type { Channel } from "../../src/types/channel.ts"
import type { PluginContext } from "../../src/types/plugin.ts"
import { openaiBalanceRegistration } from "./mod.ts"

const MAX_COMPACT_RESPONSE_BYTES = 2 * 1024 * 1024

function context(baseUrl = "https://provider.example/v1"): PluginContext {
	const channel: Channel = {
		id: "openai-balance-test",
		name: "OpenAI balance test",
		enabled: true,
		priority: 1,
		apiKey: "channel-secret",
		compat: { openai: { baseUrl, models: ["m"] } },
		pluginId: "openai-balance",
		pluginExtra: {},
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	}
	return {
		channel,
		apiKey: channel.apiKey,
		baseUrl,
		extra: {},
		log: () => {},
		kv: {
			get: async () => null,
			set: async () => {},
		},
	}
}

const plugin = openaiBalanceRegistration.create()

Deno.test("OpenAI balance normalizes the base URL and sends only the channel bearer", async () => {
	const originalFetch = globalThis.fetch
	const logs: string[] = []
	const ctx = context("https://provider.example/v1/")
	ctx.log = (message) => logs.push(message)
	globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init)
		assertEquals(request.url, "https://provider.example/dashboard/billing/credit_grants")
		assertEquals(request.headers.get("authorization"), "Bearer channel-secret")
		assertEquals(request.headers.get("cookie"), null)
		assertEquals(init?.redirect, "error")
		return Promise.resolve(Response.json({ total_available: 12.5, total_granted: 20 }))
	}) as typeof fetch
	try {
		const result = await plugin.queryBalance!(ctx)
		assertEquals(result.remaining, 12.5)
		assertEquals(result.total, 20)
		assertEquals(result.unit, "USD")
		assertEquals(result.summary, "$12.50 / $20.00")
		assertEquals(result.raw, { total_available: 12.5, total_granted: 20 })
		assertEquals(logs.length, 1)
		assertStringIncludes(logs[0], "credit_grants")
		assertEquals(logs[0].includes("channel-secret"), false)
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("OpenAI balance accepts a missing total while preserving a numeric string", async () => {
	const originalFetch = globalThis.fetch
	globalThis.fetch =
		(() => Promise.resolve(Response.json({ total_available: "7.25" }))) as typeof fetch
	try {
		const result = await plugin.queryBalance!(context())
		assertEquals(result.remaining, 7.25)
		assertEquals(result.total, undefined)
		assertEquals(result.summary, "$7.25")
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("OpenAI balance rejects a non-numeric provider amount", async () => {
	const originalFetch = globalThis.fetch
	globalThis.fetch = (() =>
		Promise.resolve(
			Response.json({ total_available: "not-a-number", total_granted: 20 }),
		)) as typeof fetch
	try {
		await assertRejects(
			() => plugin.queryBalance!(context()),
			Error,
			"total_available is invalid",
		)
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("OpenAI balance surfaces HTTP, JSON, and oversized-body failures", async () => {
	const originalFetch = globalThis.fetch
	try {
		globalThis.fetch = (() =>
			Promise.resolve(new Response("busy", { status: 502 }))) as typeof fetch
		await assertRejects(
			() => plugin.queryBalance!(context()),
			Error,
			"HTTP 502",
		)

		globalThis.fetch = (() => Promise.resolve(new Response("not json"))) as typeof fetch
		await assertRejects(() => plugin.queryBalance!(context()), SyntaxError)

		globalThis.fetch = (() =>
			Promise.resolve(
				new Response("too large", {
					headers: { "content-length": String(MAX_COMPACT_RESPONSE_BYTES + 1) },
				}),
			)) as typeof fetch
		await assertRejects(
			() => plugin.queryBalance!(context()),
			Error,
			"body exceeds",
		)
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("OpenAI balance refuses to run without a base URL", async () => {
	const ctx = context()
	ctx.baseUrl = undefined
	await assertRejects(
		() => plugin.queryBalance!(ctx),
		Error,
		"channel has no OpenAI base URL",
	)
})
