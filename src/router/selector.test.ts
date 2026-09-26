import { assertEquals, assertRejects, assertStrictEquals } from "@std/assert"
import type { Channel } from "../types/channel.ts"
import type { ChannelCapabilities } from "../types/capability.ts"
import type { ChannelHealth } from "../types/stats.ts"
import { setKvForTesting } from "../store/kv.ts"
import { setHealth, upsertChannel } from "../store/channels.ts"
import { setCapabilities } from "../store/capabilities.ts"
import {
	createRouteSnapshotReader,
	resetRotationForTesting,
	selectCandidates,
	selectCandidatesDetailed,
} from "./selector.ts"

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
	name: "image edits exclude generation-only channels before routing",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const make = (id: string, priority: number): Channel => ({
			id,
			name: id,
			enabled: true,
			priority,
			apiKey: `key-${id}`,
			compat: { openai: { baseUrl: `https://${id}.example`, models: ["image-m"] } },
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
		})
		try {
			const senseNova = make("sensenova", 100)
			const paidEditor = make("paid-editor", 1)
			await upsertChannel(senseNova)
			await upsertChannel(paidEditor)
			await setCapabilities(senseNova.id, {
				probedAt: 1,
				openai: {
					reachable: true,
					endpoints: { images: true, imageEdits: false },
					models: ["image-m"],
				},
			})
			await setCapabilities(paidEditor.id, {
				probedAt: 1,
				openai: {
					reachable: true,
					endpoints: { images: false, imageEdits: true },
					models: ["image-m"],
				},
			})

			const generations = await selectCandidates("openai.images", "image-m", {
				imageOperation: "generations",
			})
			assertEquals(generations.map((entry) => entry.route.channel.id), ["sensenova"])
			const edits = await selectCandidates("openai.images", "image-m", {
				imageOperation: "edits",
			})
			assertEquals(edits.map((entry) => entry.route.channel.id), ["paid-editor"])
		} finally {
			kv.close()
		}
	},
})

Deno.test({
	name: "legacy HTTP candidates carry source binding and operation metadata",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const channel: Channel = {
			id: "source-metadata",
			name: "source metadata",
			enabled: true,
			priority: 1,
			apiKey: "test-key",
			compat: { openai: { baseUrl: "https://source.example", models: ["model"] } },
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
		}
		try {
			await upsertChannel(channel)
			const candidates = await selectCandidates("openai.chat", "model")
			assertEquals(candidates.length, 1)
			assertEquals(candidates[0].route.source, {
				pluginId: "http-openai-compatible",
				role: "source",
				config: {},
			})
			assertEquals(candidates[0].route.operation, "openai.chat")
		} finally {
			kv.close()
		}
	},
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

Deno.test({
	name: "conversation affinity pins a remembered channel to the front without dropping siblings",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const { rememberAffineChannel } = await import("./affinity.ts")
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
			// A prior turn of this conversation was served by channel "c".
			await rememberAffineChannel("conv-1", "c")

			for (let i = 0; i < 3; i++) {
				const { candidates } = await selectCandidatesDetailed("openai.chat", "model", {
					conversationId: "conv-1",
				})
				// The whole failover pool is still present…
				assertEquals(
					[...candidates.map((c) => c.route.channel.id)].sort(),
					["a", "b", "c"],
				)
				// …but "c" leads every time, defeating the round-robin rotation, so
				// the conversation stays on the account that holds its context.
				assertEquals(candidates[0].route.channel.id, "c")
			}

			// A request without the conversation id still rotates freely.
			resetRotationForTesting()
			const plain = await selectCandidates("openai.chat", "model")
			assertEquals(plain[0].route.channel.id, "a")
		} finally {
			kv.close()
		}
	},
})

Deno.test({
	name: "conversation affinity is ignored when the remembered channel is unavailable",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const { rememberAffineChannel } = await import("./affinity.ts")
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
			for (const id of ["a", "b"]) await upsertChannel(mk(id))
			// Remembered channel is not in the pool (disabled/removed/unhealthy).
			await rememberAffineChannel("conv-x", "gone")
			const { candidates } = await selectCandidatesDetailed("openai.chat", "model", {
				conversationId: "conv-x",
			})
			// Falls back to the normal balanced order; nothing is dropped.
			assertEquals(
				[...candidates.map((c) => c.route.channel.id)].sort(),
				["a", "b"],
			)
		} finally {
			kv.close()
		}
	},
})

Deno.test({
	name: "a lone cooling channel is still attempted rather than returning nothing",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const channel: Channel = {
			id: "only-channel",
			name: "only channel",
			enabled: true,
			priority: 1,
			apiKey: "test-key",
			compat: { openai: { baseUrl: "https://only.example", models: ["model"] } },
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
		}
		try {
			resetRotationForTesting()
			await upsertChannel(channel)
			// One mid-stream disconnect classifies as `network`, which cools the
			// channel for ~5 minutes. With nowhere else to send the request, refusing
			// to try turns a transient blip into minutes of total outage.
			await kv.set(["health", channel.id, "openai"], {
				channelId: channel.id,
				status: "cooldown",
				consecutiveFailures: 1,
				cooldownUntil: Date.now() + 291_000,
			})
			const candidates = await selectCandidates("openai.chat", "model")
			assertEquals(candidates.length, 1)
			assertEquals(candidates[0].route.upstreamProtocol, "openai")
			assertEquals(candidates[0].health.status, "cooldown")
		} finally {
			kv.close()
		}
	},
})

Deno.test({
	name: "a cooling channel attempted as a last resort is reported as such",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const channel: Channel = {
			id: "only-channel",
			name: "only channel",
			enabled: true,
			priority: 1,
			apiKey: "test-key",
			compat: { openai: { baseUrl: "https://only.example", models: ["model"] } },
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
		}
		try {
			resetRotationForTesting()
			await upsertChannel(channel)
			await kv.set(["health", channel.id, "openai"], {
				channelId: channel.id,
				status: "cooldown",
				consecutiveFailures: 1,
				cooldownUntil: Date.now() + 291_000,
			})
			const detailed = await selectCandidatesDetailed("openai.chat", "model")
			// Returned AND flagged. Without the flag, a failure on this attempt reads as
			// "all upstreams failed" — true but misleading, because the only upstream
			// tried was one already known to be struggling. An operator needs that
			// difference to decide between waiting and inspecting the channel.
			assertEquals(detailed.candidates.length, 1)
			assertEquals(detailed.candidates[0].health.status, "cooldown")
			assertEquals(detailed.exclusions, [{
				channelId: "only-channel",
				protocol: "openai",
				status: "cooldown",
			}])
		} finally {
			kv.close()
		}
	},
})

Deno.test({
	name: "a healthy channel is preferred over a cooling one",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const mk = (id: string): Channel => ({
			id,
			name: id,
			enabled: true,
			priority: 1,
			apiKey: "test-key",
			compat: { openai: { baseUrl: `https://${id}.example`, models: ["model"] } },
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
		})
		try {
			resetRotationForTesting()
			await upsertChannel(mk("cooling"))
			await upsertChannel(mk("healthy"))
			await kv.set(["health", "cooling", "openai"], {
				channelId: "cooling",
				status: "cooldown",
				consecutiveFailures: 3,
				cooldownUntil: Date.now() + 600_000,
			})
			// The last-resort path must not fire while a healthy channel exists, and
			// must not smuggle the cooling one in alongside it.
			const candidates = await selectCandidates("openai.chat", "model")
			assertEquals(candidates.map((c) => c.route.channel.id), ["healthy"])
			// No exclusion either. `cooldown` in that list is what makes the gateway
			// blame a benched channel, so a pool that had a healthy option must not
			// carry the flag — a later failure here is an ordinary upstream failure.
			const detailed = await selectCandidatesDetailed("openai.chat", "model")
			assertEquals(detailed.exclusions, [])
		} finally {
			kv.close()
		}
	},
})

Deno.test({
	name: "the cooling channel closest to recovery is the one attempted",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const mk = (id: string): Channel => ({
			id,
			name: id,
			enabled: true,
			priority: 1,
			apiKey: "test-key",
			compat: { openai: { baseUrl: `https://${id}.example`, models: ["model"] } },
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
		})
		try {
			resetRotationForTesting()
			await upsertChannel(mk("far"))
			await upsertChannel(mk("near"))
			await kv.set(["health", "far", "openai"], {
				channelId: "far",
				status: "cooldown",
				consecutiveFailures: 4,
				cooldownUntil: Date.now() + 1_800_000,
			})
			await kv.set(["health", "near", "openai"], {
				channelId: "near",
				status: "cooldown",
				consecutiveFailures: 1,
				cooldownUntil: Date.now() + 30_000,
			})
			const candidates = await selectCandidates("openai.chat", "model")
			assertEquals(candidates.map((c) => c.route.channel.id), ["near"])
		} finally {
			kv.close()
		}
	},
})

Deno.test({
	name: "a dead channel stays excluded even when it is the only one",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const channel: Channel = {
			id: "dead-only",
			name: "dead only",
			enabled: true,
			priority: 1,
			apiKey: "test-key",
			compat: { openai: { baseUrl: "https://dead.example", models: ["model"] } },
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
		}
		try {
			resetRotationForTesting()
			await upsertChannel(channel)
			// `dead` means a persistent fault such as a rejected key. Retrying it
			// cannot succeed, so the last-resort path must not resurrect it.
			await kv.set(["health", channel.id, "openai"], {
				channelId: channel.id,
				status: "dead",
				consecutiveFailures: 8,
			})
			assertEquals((await selectCandidates("openai.chat", "model")).length, 0)
			const detailed = await selectCandidatesDetailed("openai.chat", "model")
			assertEquals(detailed.candidates.length, 0)
			assertEquals(detailed.exclusions, [{
				channelId: channel.id,
				protocol: "openai",
				status: "dead",
			}])
		} finally {
			kv.close()
		}
	},
})

Deno.test({
	name: "zero cooldown immediately makes a stale dead row selectable",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const channel: Channel = {
			id: "dead-now-unlimited",
			name: "dead now unlimited",
			enabled: true,
			priority: 1,
			apiKey: "test-key",
			cooldownMs: 0,
			compat: { openai: { baseUrl: "https://retry.example", models: ["model"] } },
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
		}
		try {
			await upsertChannel(channel)
			await kv.set(["health", channel.id, "openai"], {
				channelId: channel.id,
				status: "dead",
				consecutiveFailures: 8,
			})
			const candidates = await selectCandidates("openai.chat", "model")
			assertEquals(candidates.length, 1)
			assertEquals(candidates[0].route.channel.id, channel.id)
			assertEquals(candidates[0].health.status, "uncertain")

			// A new persistent failure after the zero-cooldown config was saved is
			// still a real dead verdict, not stale policy state.
			await kv.set(["health", channel.id, "openai"], {
				channelId: channel.id,
				status: "dead",
				consecutiveFailures: 2,
				lastFailureAt: Date.now(),
				lastError: "HTTP 401",
			})
			assertEquals((await selectCandidates("openai.chat", "model")).length, 0)
		} finally {
			kv.close()
		}
	},
})
