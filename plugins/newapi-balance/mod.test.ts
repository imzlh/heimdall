import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert"
import type { Channel } from "../../src/types/channel.ts"
import type { PluginContext } from "../../src/types/plugin.ts"
import { newapiBalanceRegistration } from "./mod.ts"

const MAX_COMPACT_RESPONSE_BYTES = 2 * 1024 * 1024

function context(
	extra: Record<string, unknown>,
	baseUrl = "https://relay.example/v1/",
): PluginContext {
	const channel: Channel = {
		id: "newapi-balance-test",
		name: "New API balance test",
		enabled: true,
		priority: 1,
		apiKey: "channel-secret",
		compat: { openai: { baseUrl, models: ["m"] } },
		pluginId: "newapi-balance",
		pluginExtra: extra,
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	}
	return {
		channel,
		apiKey: channel.apiKey,
		baseUrl,
		extra,
		log: () => {},
		kv: {
			get: async () => null,
			set: async () => {},
		},
	}
}

const plugin = newapiBalanceRegistration.create()

Deno.test("New API balance sends scoped credentials and converts quota units", async () => {
	const originalFetch = globalThis.fetch
	const logs: string[] = []
	const ctx = context({ access_token: "access-secret", user_id: "42", quota_divisor: 100_000 })
	ctx.log = (message) => logs.push(message)
	globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init)
		assertEquals(request.url, "https://relay.example/api/user/self")
		assertEquals(request.headers.get("authorization"), "Bearer access-secret")
		assertEquals(request.headers.get("new-api-user"), "42")
		assertEquals(request.headers.get("cookie"), null)
		assertEquals(init?.redirect, "error")
		return Promise.resolve(
			Response.json({
				success: true,
				data: { group: "pro", quota: 250_000, used_quota: 50_000 },
			}),
		)
	}) as typeof fetch
	try {
		const result = await plugin.queryBalance!(ctx)
		assertEquals(result.remaining, 2.5)
		assertEquals(result.total, 3)
		assertEquals(result.unit, "USD")
		assertStringIncludes(result.summary ?? "", "$2.50")
		assertStringIncludes(result.summary ?? "", "$3.00")
		assertEquals(result.raw, { group: "pro", quota: 250_000, used_quota: 50_000 })
		assertEquals(logs.length, 1)
		assertEquals(logs[0].includes("access-secret"), false)
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("New API balance rejects missing credentials and an invalid divisor before fetch", async () => {
	const originalFetch = globalThis.fetch
	let calls = 0
	globalThis.fetch = (() => {
		calls++
		return Promise.resolve(Response.json({ success: true, data: { quota: 1 } }))
	}) as typeof fetch
	try {
		await assertRejects(
			() => plugin.queryBalance!(context({ user_id: "42" })),
			Error,
			"access_token not configured",
		)
		await assertRejects(
			() => plugin.queryBalance!(context({ access_token: "token" })),
			Error,
			"user_id not configured",
		)
		await assertRejects(
			() =>
				plugin.queryBalance!(
					context({ access_token: "token", user_id: "42", quota_divisor: 0 }),
				),
			Error,
			"quota_divisor must be positive",
		)
		assertEquals(calls, 0)
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("New API balance rejects non-numeric quota fields", async () => {
	const originalFetch = globalThis.fetch
	globalThis.fetch = (() =>
		Promise.resolve(
			Response.json({
				success: true,
				data: { quota: "not-a-number", used_quota: 1 },
			}),
		)) as typeof fetch
	try {
		await assertRejects(
			() => plugin.queryBalance!(context({ access_token: "token", user_id: "42" })),
			Error,
			"quota is invalid",
		)
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("New API balance surfaces provider, JSON, and oversized-body failures", async () => {
	const originalFetch = globalThis.fetch
	const ctx = context({ access_token: "token", user_id: "42" })
	try {
		globalThis.fetch = (() =>
			Promise.resolve(
				Response.json({ success: false, message: "invalid token" }),
			)) as typeof fetch
		await assertRejects(
			() => plugin.queryBalance!(ctx),
			Error,
			"invalid token",
		)

		globalThis.fetch = (() => Promise.resolve(new Response("not json"))) as typeof fetch
		await assertRejects(() => plugin.queryBalance!(ctx), SyntaxError)

		globalThis.fetch = (() =>
			Promise.resolve(new Response("busy", { status: 503 }))) as typeof fetch
		await assertRejects(() => plugin.queryBalance!(ctx), Error, "HTTP 503")

		globalThis.fetch = (() =>
			Promise.resolve(
				new Response("too large", {
					headers: { "content-length": String(MAX_COMPACT_RESPONSE_BYTES + 1) },
				}),
			)) as typeof fetch
		await assertRejects(() => plugin.queryBalance!(ctx), Error, "body exceeds")
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("New API balance requires a base URL", async () => {
	const ctx = context({ access_token: "token", user_id: "42" })
	ctx.baseUrl = undefined
	await assertRejects(() => plugin.queryBalance!(ctx), Error, "channel has no base URL")
})
