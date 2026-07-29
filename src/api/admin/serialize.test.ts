import { assertEquals } from "@std/assert"
import type { Channel } from "../../types/channel.ts"
import { SECRET_MASK, serializeChannel } from "./serialize.ts"

Deno.test("serializeChannel never exposes reusable credentials", () => {
	const channel: Channel = {
		id: "c1",
		name: "secret channel",
		notes: "operator note",
		enabled: true,
		priority: 1,
		apiKey: "sk-live-secret",
		compat: { openai: { baseUrl: "https://example.com", models: ["m"] } },
		pluginId: "generic-checkin",
		pluginExtra: {
			cookie: "session=secret",
			checkin_url: "https://example.com/checkin",
		},
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	}
	const serialized = serializeChannel(channel)
	assertEquals(serialized.hasApiKey, true)
	assertEquals(serialized.apiKeyMasked, SECRET_MASK)
	assertEquals(serialized.notes, "operator note")
	assertEquals(serialized.pluginExtra?.cookie, SECRET_MASK)
	assertEquals(serialized.pluginExtra?.checkin_url, "https://example.com/checkin")
	assertEquals(JSON.stringify(serialized).includes("sk-live-secret"), false)
	assertEquals(JSON.stringify(serialized).includes("session=secret"), false)
})
