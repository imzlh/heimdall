import { assert, assertEquals, assertLess } from "@std/assert"
import type { Channel } from "../../src/types/channel.ts"
import type { Plugin } from "../../src/types/plugin.ts"
import { runPluginHealthProbe } from "./registry.ts"

function channel(partial: Partial<Channel> = {}): Channel {
	return {
		id: "health-test",
		name: "health test",
		enabled: true,
		priority: 1,
		apiKey: "secret-key",
		compat: { openai: { baseUrl: "https://provider.example" } },
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		...partial,
	}
}

Deno.test("plugin health probe has a hard deadline and receives cancellation", async () => {
	let signal: AbortSignal | undefined
	const plugin: Plugin = {
		id: "stalled-health",
		name: "stalled health",
		fields: [],
		healthProbe(ctx) {
			signal = ctx.signal
			return new Promise(() => {})
		},
	}
	const started = performance.now()
	const result = await runPluginHealthProbe(plugin, channel(), 10)
	assertEquals(result, null)
	assert(signal?.aborted)
	assertLess(performance.now() - started, 250)
})

Deno.test("plugin health probe failures and malformed results fall back", async () => {
	const throwing: Plugin = {
		id: "throwing-health",
		name: "throwing health",
		fields: [],
		healthProbe: () => Promise.reject(new Error("provider payload is malformed")),
	}
	const malformed: Plugin = {
		id: "malformed-health",
		name: "malformed health",
		fields: [],
		healthProbe: (() => Promise.resolve({ healthy: "yes" })) as unknown as NonNullable<
			Plugin["healthProbe"]
		>,
	}
	assertEquals(await runPluginHealthProbe(throwing, channel(), 50), null)
	assertEquals(await runPluginHealthProbe(malformed, channel(), 50), null)
})

Deno.test("plugin health probe normalizes untrusted metadata", async () => {
	const plugin: Plugin = {
		id: "normalized-health",
		name: "normalized health",
		fields: [],
		healthProbe: () =>
			Promise.resolve({
				healthy: true,
				latencyMs: -1,
				message: `  ${"x".repeat(600)}  `,
			}),
	}
	const result = await runPluginHealthProbe(plugin, channel(), 50)
	assertEquals(result?.healthy, true)
	assert((result?.latencyMs ?? -1) >= 0)
	assertEquals(result?.message?.length, 512)
})

Deno.test("plugin health metadata redacts channel and password-field secrets", async () => {
	const plugin: Plugin = {
		id: "secret-health",
		name: "secret health",
		fields: [{ key: "secret", label: "Secret", type: "password" }],
		healthProbe: () =>
			Promise.resolve({ healthy: false, message: "key-channel-secret extra-field-secret" }),
	}
	const result = await runPluginHealthProbe(
		plugin,
		channel({ apiKey: "key-channel-secret", pluginExtra: { secret: "extra-field-secret" } }),
		50,
	)
	assertEquals(result?.message, "[redacted] [redacted]")
})

Deno.test("plugin health bounds cancellation-ignoring generations per channel", async () => {
	let calls = 0
	let release!: (value: { healthy: boolean }) => void
	const raw = new Promise<{ healthy: boolean }>((resolve) => release = resolve)
	const plugin: Plugin = {
		id: "bounded-health",
		name: "bounded health",
		fields: [],
		healthProbe: () => {
			calls++
			return raw
		},
	}
	const current = channel({ id: "bounded-health-channel" })
	const first = runPluginHealthProbe(plugin, current, 1_000)
	const second = runPluginHealthProbe(plugin, current, 1_000)
	await Promise.resolve()
	const started = performance.now()
	assertEquals(await runPluginHealthProbe(plugin, current, 1_000), null)
	assertLess(performance.now() - started, 100)
	assertEquals(calls, 2)
	release({ healthy: true })
	assertEquals((await first)?.healthy, true)
	assertEquals((await second)?.healthy, true)
})
