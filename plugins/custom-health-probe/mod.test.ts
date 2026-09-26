import { assertEquals } from "@std/assert"
import type { Channel } from "../../src/types/channel.ts"
import { runPluginHealthProbe } from "../../src/plugins/registry.ts"
import { customHealthProbeRegistration } from "./mod.ts"

const customHealthProbe = customHealthProbeRegistration.create()

function channel(extra: Record<string, unknown>): Channel {
	return {
		id: "custom-health",
		name: "custom health",
		enabled: true,
		priority: 1,
		apiKey: "channel-secret",
		compat: { openai: { baseUrl: "https://provider.example/v1", models: ["m"] } },
		pluginId: customHealthProbe.id,
		pluginExtra: extra,
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	}
}

Deno.test("custom HTTP health probe checks auth, status, and a bounded body", async () => {
	const originalFetch = globalThis.fetch
	globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init)
		assertEquals(request.url, "https://provider.example/healthz?mode=full")
		assertEquals(request.headers.get("authorization"), "Bearer channel-secret")
		assertEquals(init?.redirect, "error")
		return Promise.resolve(new Response("service=ready", { status: 202 }))
	}) as typeof fetch
	try {
		const result = await runPluginHealthProbe(
			customHealthProbe,
			channel({
				health_url: "/healthz?mode=full",
				auth_mode: "bearer",
				expected_status: 202,
				response_keyword: "ready",
			}),
			100,
		)
		assertEquals(result?.healthy, true)
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("custom HTTP health probe refuses cross-origin credential forwarding", async () => {
	const originalFetch = globalThis.fetch
	let fetched = false
	globalThis.fetch = (() => {
		fetched = true
		return Promise.resolve(new Response(null, { status: 204 }))
	}) as typeof fetch
	try {
		const result = await runPluginHealthProbe(
			customHealthProbe,
			channel({
				health_url: "https://status.example.net/health",
				auth_mode: "bearer",
			}),
			100,
		)
		assertEquals(result, null)
		assertEquals(fetched, false)
	} finally {
		globalThis.fetch = originalFetch
	}
})
