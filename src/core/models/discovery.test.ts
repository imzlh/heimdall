import { assertEquals } from "@std/assert"
import type { Channel } from "../../types/channel.ts"
import { channelModels } from "./discovery.ts"

function channel(partial: Partial<Channel>): Channel {
	return {
		id: "c1",
		name: "test",
		enabled: true,
		priority: 0,
		apiKey: "sk-test",
		compat: {},
		createdAt: "",
		updatedAt: "",
		...partial,
	}
}

Deno.test("channelModels exposes requestable model aliases only", () => {
	const ch = channel({
		compat: { openai: { baseUrl: "https://x", models: ["provider-model"] } },
		modelMap: { friendly: "provider-model", dangling: "missing-model" },
	})

	assertEquals(channelModels(ch, undefined).sort(), ["friendly", "provider-model"])
})
