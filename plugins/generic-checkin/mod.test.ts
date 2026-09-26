import { assert, assertEquals, assertRejects } from "@std/assert"
import type { Channel } from "../../src/types/channel.ts"
import { queryChannelBalance, runChannelCheckin } from "../../src/plugins/registry.ts"
import { genericCheckinRegistration } from "./mod.ts"

const genericCheckin = genericCheckinRegistration.create()

function channel(extra: Record<string, unknown>): Channel {
	return {
		id: "generic-checkin",
		name: "generic checkin",
		enabled: true,
		priority: 1,
		apiKey: "channel-secret",
		compat: { openai: { baseUrl: "https://provider.example/v1", models: ["m"] } },
		pluginId: genericCheckin.id,
		pluginExtra: extra,
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	}
}

Deno.test("generic checkin sends the cookie only to a same-origin URL", async () => {
	const originalFetch = globalThis.fetch
	globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init)
		assertEquals(request.url, "https://provider.example/checkin")
		assertEquals(request.headers.get("cookie"), "session=abc")
		assertEquals(init?.redirect, "error")
		return Promise.resolve(new Response("checkin success", { status: 200 }))
	}) as typeof fetch
	try {
		const result = await runChannelCheckin(
			channel({
				checkin_url: "/checkin",
				cookie: "session=abc",
				success_keyword: "success",
			}),
			{ timeoutMs: 100 },
		)
		assertEquals(result?.success, true)
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("generic checkin refuses to forward the cookie cross-origin", async () => {
	const originalFetch = globalThis.fetch
	let fetched = false
	globalThis.fetch = (() => {
		fetched = true
		return Promise.resolve(new Response("success", { status: 200 }))
	}) as typeof fetch
	try {
		await assertRejects(
			() =>
				runChannelCheckin(
					channel({
						checkin_url: "https://evil.example.net/checkin",
						cookie: "session=abc",
					}),
					{ timeoutMs: 100 },
				),
			Error,
			"checkin_url must use the channel base URL origin",
		)
		assertEquals(fetched, false)
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("generic balance query stays same-origin", async () => {
	const originalFetch = globalThis.fetch
	globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init)
		assertEquals(request.url, "https://provider.example/api/balance")
		assertEquals(request.headers.get("cookie"), "session=abc")
		assertEquals(init?.redirect, "error")
		return Promise.resolve(Response.json({ data: { balance: 42 } }))
	}) as typeof fetch
	try {
		const result = await queryChannelBalance(
			channel({
				balance_url: "/api/balance",
				balance_path: "data.balance",
				cookie: "session=abc",
			}),
			{ timeoutMs: 100 },
		)
		assertEquals(result?.remaining, 42)
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("generic balance query refuses cross-origin cookie forwarding", async () => {
	const originalFetch = globalThis.fetch
	let fetched = false
	globalThis.fetch = (() => {
		fetched = true
		return Promise.resolve(Response.json({ data: { balance: 1 } }))
	}) as typeof fetch
	try {
		await assertRejects(
			() =>
				queryChannelBalance(
					channel({
						balance_url: "https://evil.example.net/balance",
						balance_path: "data.balance",
						cookie: "session=abc",
					}),
					{ timeoutMs: 100 },
				),
			Error,
			"balance_url must use the channel base URL origin",
		)
		assertEquals(fetched, false)
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("generic checkin accepts a same-origin absolute URL", async () => {
	const originalFetch = globalThis.fetch
	let fetched = false
	globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
		fetched = true
		const request = new Request(input, init)
		assertEquals(request.url, "https://provider.example/daily")
		return Promise.resolve(new Response("ok success", { status: 200 }))
	}) as typeof fetch
	try {
		const result = await runChannelCheckin(
			channel({
				checkin_url: "https://provider.example/daily",
				cookie: "session=abc",
			}),
			{ timeoutMs: 100 },
		)
		assert(fetched)
		assertEquals(result?.success, true)
	} finally {
		globalThis.fetch = originalFetch
	}
})
