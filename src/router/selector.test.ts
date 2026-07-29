import { assertEquals, assertRejects, assertStrictEquals } from "@std/assert"
import type { Channel } from "../types/channel.ts"
import type { ChannelCapabilities } from "../types/capability.ts"
import type { ChannelHealth } from "../types/stats.ts"
import { setKvForTesting } from "../store/kv.ts"
import { setHealth, upsertChannel } from "../store/channels.ts"
import { createRouteSnapshotReader, resetRotationForTesting, selectCandidates } from "./selector.ts"

interface Deferred<T> {
	promise: Promise<T>
	resolve: (value: T) => void
	reject: (reason: unknown) => void
}

function deferred<T>(): Deferred<T> {
	let resolve!: (value: T) => void
	let reject!: (reason: unknown) => void
	const promise = new Promise<T>((ok, fail) => {
		resolve = ok
		reject = fail
	})
	return { promise, resolve, reject }
}

Deno.test("route snapshot keeps mixed-failure scans in one flight until all settle", async () => {
	const channels = deferred<Channel[]>()
	const capabilities = deferred<Map<string, ChannelCapabilities>>()
	const health = deferred<Map<string, ChannelHealth>>()
	const calls = { channels: 0, capabilities: 0, health: 0 }
	const read = createRouteSnapshotReader({
		channels: () => {
			calls.channels++
			return channels.promise
		},
		capabilities: () => {
			calls.capabilities++
			return capabilities.promise
		},
		health: () => {
			calls.health++
			return health.promise
		},
	})

	const first = read()
	const second = read()
	assertStrictEquals(second, first)
	channels.reject(new Error("channel scan failed"))
	await Promise.resolve()
	assertEquals(calls, { channels: 1, capabilities: 1, health: 1 })

	// The fast failure does not release the flight while sibling scans remain live.
	assertStrictEquals(read(), first)
	assertEquals(calls, { channels: 1, capabilities: 1, health: 1 })
	capabilities.resolve(new Map())
	health.resolve(new Map())
	await assertRejects(() => first, Error, "channel scan failed")
})

Deno.test("route snapshot replaces a poisoned generation after its lease", async () => {
	let now = 10_000
	const never = new Promise<never>(() => {})
	const calls = { channels: 0, capabilities: 0, health: 0 }
	const read = createRouteSnapshotReader(
		{
			channels: () => {
				calls.channels++
				return calls.channels === 1 ? never : Promise.resolve([])
			},
			capabilities: () => {
				calls.capabilities++
				return calls.capabilities === 1 ? never : Promise.resolve(new Map())
			},
			health: () => {
				calls.health++
				return calls.health === 1 ? never : Promise.resolve(new Map())
			},
		},
		1_000,
		() => now,
	)

	const poisoned = read()
	await Promise.resolve()
	now += 999
	assertStrictEquals(read(), poisoned)
	assertEquals(calls, { channels: 1, capabilities: 1, health: 1 })

	now++
	const recovered = read()
	assertEquals(await recovered, {
		channels: [],
		capabilities: new Map(),
		health: new Map(),
	})
	assertEquals(calls, { channels: 2, capabilities: 2, health: 2 })
})

Deno.test("route snapshot bounds permanently stalled generations", async () => {
	let now = 1_000
	const never = new Promise<never>(() => {})
	const calls = { channels: 0, capabilities: 0, health: 0 }
	const read = createRouteSnapshotReader(
		{
			channels: () => {
				calls.channels++
				return never
			},
			capabilities: () => {
				calls.capabilities++
				return never
			},
			health: () => {
				calls.health++
				return never
			},
		},
		10,
		() => now,
	)

	read()
	await Promise.resolve()
	now += 10
	const recoveryAttempt = read()
	await Promise.resolve()
	for (let i = 0; i < 20; i++) {
		now += 10
		assertStrictEquals(read(), recoveryAttempt)
	}
	assertEquals(calls, { channels: 2, capabilities: 2, health: 2 })
})

Deno.test({
	name: "aggregate-only legacy health does not suppress both split-origin protocols",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const channel: Channel = {
			id: "split-legacy-health",
			name: "split legacy health",
			enabled: true,
			priority: 1,
			apiKey: "test-key",
			compat: {
				openai: { baseUrl: "https://openai.example", models: ["model"] },
				anthropic: { baseUrl: "https://anthropic.example", models: ["model"] },
			},
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
		}
		try {
			resetRotationForTesting()
			await upsertChannel(channel)
			await setHealth({
				channelId: channel.id,
				status: "dead",
				consecutiveFailures: 8,
			})
			const candidates = await selectCandidates("openai.chat", "model")
			assertEquals(
				candidates.map((candidate) => candidate.route.upstreamProtocol),
				["openai", "anthropic"],
			)
		} finally {
			kv.close()
		}
	},
})

Deno.test({
	name: "same-priority channels are rotated round-robin to spread load",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const mk = (id: string): Channel => ({
			id,
			name: id,
			enabled: true,
			priority: 5,
			apiKey: "test-key",
			compat: { openai: { baseUrl: `https://${id}.example`, models: ["model"] } },
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
		})
		try {
			resetRotationForTesting()
			for (const id of ["a", "b", "c"]) await upsertChannel(mk(id))

			const firsts: string[] = []
			for (let i = 0; i < 3; i++) {
				const candidates = await selectCandidates("openai.chat", "model")
				// All three channels are always present (failover pool intact)…
				assertEquals(candidates.length, 3)
				assertEquals(
					[...candidates.map((c) => c.route.channel.id)].sort(),
					["a", "b", "c"],
				)
				firsts.push(candidates[0].route.channel.id)
			}
			// …but the head rotates across successive selections.
			assertEquals(firsts, ["a", "b", "c"])
		} finally {
			kv.close()
		}
	},
})
