import { assertEquals } from "@std/assert"
import type { Channel } from "../types/channel.ts"
import { saveChannelWithProbe } from "../core/probe/save.ts"
import { getCapabilities } from "../store/capabilities.ts"
import { closeKv, setKvForTesting } from "../store/kv.ts"
import { getHealth } from "../store/channels.ts"
import { probeOne } from "./probe.ts"

Deno.test({
	name: "save and recovery probes persist refreshed plugin model catalogs",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		let revision = 1
		globalThis.fetch = ((input: RequestInfo | URL) => {
			const url = typeof input === "string"
				? input
				: input instanceof URL
				? input.href
				: input.url
			if (url === "https://catalog.example.com/models") {
				return Promise.resolve(Response.json({
					data: [{ id: revision === 1 ? "plugin-v1" : "plugin-v2" }],
				}))
			}
			if (url.endsWith("/v1/models")) {
				return Promise.resolve(Response.json({ data: [{ id: "standard" }] }))
			}
			return Promise.resolve(new Response("invalid body", { status: 400 }))
		}) as typeof fetch

		const channel: Channel = {
			id: "plugin-channel",
			name: "plugin channel",
			enabled: true,
			priority: 1,
			apiKey: "channel-key",
			compat: { openai: { baseUrl: "https://api.example.com" } },
			pluginId: "custom-model-discovery",
			pluginExtra: {
				models_url: "https://catalog.example.com/models",
				auth_mode: "none",
			},
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
		}

		try {
			const saved = await saveChannelWithProbe(channel, { expectedVersionstamp: null })
			assertEquals(saved.capabilities.openai?.models, ["standard", "plugin-v1"])
			assertEquals((await getCapabilities(channel.id))?.openai?.models, [
				"standard",
				"plugin-v1",
			])

			revision = 2
			await probeOne(channel)
			assertEquals((await getCapabilities(channel.id))?.openai?.models, [
				"standard",
				"plugin-v2",
			])
			assertEquals((await getHealth(channel.id))?.status, "available")
		} finally {
			globalThis.fetch = originalFetch
			closeKv()
		}
	},
})
