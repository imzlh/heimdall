import { assertEquals } from "@std/assert"
import type { Channel } from "../types/channel.ts"
import type { Plugin } from "../types/plugin.ts"
import { runPluginHealthProbe } from "../plugins/registry.ts"
import { probeChannels } from "./probe.ts"

function channel(id: string): Channel {
	return {
		id,
		name: id,
		enabled: true,
		priority: 1,
		apiKey: "key",
		compat: { openai: { baseUrl: "https://provider.example", models: ["m"] } },
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	}
}

Deno.test("a stalled plugin health hook cannot stop the remaining probe sweep", async () => {
	const stalled: Plugin = {
		id: "stalled",
		name: "stalled",
		fields: [],
		healthProbe: () => new Promise(() => {}),
	}
	const healthy: Plugin = {
		id: "healthy",
		name: "healthy",
		fields: [],
		healthProbe: () => Promise.resolve({ healthy: true }),
	}
	const visited: string[] = []
	const results: Array<boolean | null> = []

	await probeChannels(
		[channel("slow"), channel("next")],
		async (current) => {
			visited.push(current.id)
			const result = await runPluginHealthProbe(
				current.id === "slow" ? stalled : healthy,
				current,
				10,
			)
			results.push(result?.healthy ?? null)
		},
		1,
	)

	assertEquals(visited, ["slow", "next"])
	assertEquals(results, [null, true])
})
