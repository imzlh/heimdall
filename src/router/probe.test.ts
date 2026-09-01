import { assertEquals, assertRejects } from "@std/assert"
import type { Channel } from "../types/channel.ts"
import type { ChannelCapabilities } from "../types/capability.ts"
import type { ChannelHealth } from "../types/stats.ts"
import { getCapabilities } from "../store/capabilities.ts"
import { deleteChannel, getHealth } from "../store/channels.ts"
import { closeKv, KV_KEYS, setKvForTesting } from "../store/kv.ts"
import { DEAD_ESCALATION_THRESHOLD } from "./health.ts"
import {
	createProbeSweepRunner,
	PROBE_CONCURRENCY,
	probeChannels,
	startProbeLoop,
} from "./probe.ts"
import { probeOne } from "./probe.ts"

function channel(id: string): Channel {
	return {
		id,
		name: id,
		enabled: true,
		priority: 0,
		apiKey: "test-key",
		compat: {},
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	}
}

Deno.test("probeChannels bounds concurrency and isolates failed upstreams", async () => {
	const channels = Array.from({ length: 7 }, (_, i) => channel(`probe-${i}`))
	let active = 0
	let maxActive = 0
	const completed: string[] = []

	await probeChannels(
		channels,
		async (ch) => {
			active++
			maxActive = Math.max(maxActive, active)
			await new Promise((resolve) => setTimeout(resolve, ch.id === "probe-0" ? 15 : 2))
			active--
			completed.push(ch.id)
			if (ch.id === "probe-1") throw new Error("provider is malformed")
		},
		2,
	)

	assertEquals(maxActive, 2)
	assertEquals(new Set(completed), new Set(channels.map((ch) => ch.id)))
})

Deno.test("probeChannels defaults to a bounded worker pool", async () => {
	let maxActive = 0
	let active = 0
	const channels = Array.from({ length: PROBE_CONCURRENCY + 2 }, (_, i) => channel(`default-${i}`))
	await probeChannels(channels, async () => {
		active++
		maxActive = Math.max(maxActive, active)
		await new Promise((resolve) => setTimeout(resolve, 1))
		active--
	})
	assertEquals(maxActive, PROBE_CONCURRENCY)
})

Deno.test("probeChannels rejects an invalid concurrency setting", async () => {
	await assertRejects(
		() => probeChannels([], async () => {}, 0),
		RangeError,
		"positive integer",
	)
})

Deno.test("startProbeLoop runs one probe sweep immediately", async () => {
	let calls = 0
	let receivedAge = 0
	const stop = startProbeLoop(60_000, async (availableMaxAgeMs) => {
		calls++
		receivedAge = availableMaxAgeMs
	})
	try {
		await Promise.resolve()
		assertEquals(calls, 1)
		assertEquals(receivedAge, 60_000)
	} finally {
		stop()
	}
})

Deno.test("probe sweep runner bounds permanently stalled control-plane generations", async () => {
	let now = 1_000
	let calls = 0
	const never = new Promise<void>(() => {})
	const run = createProbeSweepRunner(10, () => {
		calls++
		return never
	}, () => now)

	run()
	await Promise.resolve()
	now += 10
	const recovery = run()
	await Promise.resolve()
	for (let i = 0; i < 20; i++) {
		now += 10
		assertEquals(run(), recovery)
	}
	assertEquals(calls, 2)
})

Deno.test({
	name: "probeOne discards a result when channel configuration changes mid-probe",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const original = channel("probe-update-race")
		original.compat = { openai: { baseUrl: "https://old.example", models: ["old"] } }
		const newer = {
			...original,
			name: "new configuration",
			compat: { openai: { baseUrl: "https://new.example", models: ["new"] } },
			updatedAt: "2026-01-02T00:00:00.000Z",
		} satisfies Channel
		const staleCaps: ChannelCapabilities = {
			probedAt: 1,
			openai: { reachable: true, endpoints: { chat: true }, models: ["old"] },
		}
		const currentCaps: ChannelCapabilities = {
			probedAt: 2,
			openai: { reachable: true, endpoints: { chat: true }, models: ["new"] },
		}
		let release!: () => void
		let started!: () => void
		const blocked = new Promise<void>((resolve) => {
			release = resolve
		})
		const entered = new Promise<void>((resolve) => {
			started = resolve
		})

		try {
			await kv.set(KV_KEYS.channel(original.id), original)
			const pending = probeOne(original, async (probed) => {
				assertEquals(probed.compat.openai?.baseUrl, "https://old.example")
				started()
				await blocked
				return staleCaps
			})
			await entered
			const saved = await kv.atomic()
				.set(KV_KEYS.channel(original.id), newer)
				.set(KV_KEYS.capability(original.id), currentCaps)
				.commit()
			assertEquals(saved.ok, true)
			release()

			assertEquals(await pending, null)
			assertEquals(await getCapabilities(original.id), currentCaps)
			assertEquals(await getHealth(original.id), null)
		} finally {
			release?.()
			closeKv()
		}
	},
})

Deno.test({
	name: "probeOne does not let an older concurrent probe overwrite a newer result",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const probedChannel = channel("probe-generation-race")
		probedChannel.compat = {
			openai: { baseUrl: "https://generation.example", models: ["fresh-model"] },
		}
		const oldCaps: ChannelCapabilities = {
			probedAt: 1,
			openai: {
				reachable: false,
				endpoints: { chat: false },
				models: ["stale-model"],
				error: "stale failure",
			},
		}
		const freshCaps: ChannelCapabilities = {
			// Keep capability times equal so this specifically exercises lastProbeAt.
			probedAt: 1,
			openai: { reachable: true, endpoints: { chat: true }, models: ["fresh-model"] },
		}
		let releaseOld!: () => void
		let oldEntered!: () => void
		let oldEnteredAt = 0
		const blocked = new Promise<void>((resolve) => {
			releaseOld = resolve
		})
		const entered = new Promise<void>((resolve) => {
			oldEntered = resolve
		})

		try {
			await kv.set(KV_KEYS.channel(probedChannel.id), probedChannel)
			const older = probeOne(probedChannel, async () => {
				oldEnteredAt = Date.now()
				oldEntered()
				await blocked
				return oldCaps
			})
			await entered
			while (Date.now() <= oldEnteredAt) {
				await new Promise((resolve) => setTimeout(resolve, 1))
			}

			const newer = await probeOne(probedChannel, async () => freshCaps)
			assertEquals(newer?.status, "available")
			releaseOld()

			assertEquals(await older, null)
			assertEquals(await getCapabilities(probedChannel.id), freshCaps)
			assertEquals((await getHealth(probedChannel.id))?.status, "available")
		} finally {
			releaseOld?.()
			closeKv()
		}
	},
})

Deno.test({
	name: "probeOne orders concurrent starts even when the wall clock does not advance",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const probedChannel = channel("probe-same-millisecond-race")
		probedChannel.compat = {
			openai: { baseUrl: "https://same-time.example", models: ["fresh-model"] },
		}
		const fixedNow = Date.now() + 60_000
		const originalNow = Date.now
		const oldCaps: ChannelCapabilities = {
			probedAt: fixedNow,
			openai: { reachable: false, endpoints: { chat: false }, models: ["stale-model"] },
		}
		const freshCaps: ChannelCapabilities = {
			probedAt: fixedNow,
			openai: { reachable: true, endpoints: { chat: true }, models: ["fresh-model"] },
		}
		let releaseOld!: () => void
		let markOldStarted!: () => void
		const blocked = new Promise<void>((resolve) => releaseOld = resolve)
		const oldStarted = new Promise<void>((resolve) => markOldStarted = resolve)

		try {
			Date.now = () => fixedNow
			await kv.set(KV_KEYS.channel(probedChannel.id), probedChannel)
			const older = probeOne(probedChannel, async () => {
				markOldStarted()
				await blocked
				return oldCaps
			})
			await oldStarted
			const newer = await probeOne(probedChannel, async () => freshCaps)
			assertEquals(newer?.status, "available")
			releaseOld()

			assertEquals(await older, null)
			assertEquals(await getCapabilities(probedChannel.id), freshCaps)
			assertEquals((await getHealth(probedChannel.id))?.status, "available")
		} finally {
			Date.now = originalNow
			releaseOld?.()
			closeKv()
		}
	},
})

Deno.test({
	name: "probeOne preserves a newer capability snapshot even without probe health",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const probedChannel = channel("probe-capability-generation-race")
		probedChannel.compat = {
			openai: { baseUrl: "https://capability.example", models: ["current"] },
		}
		const staleCaps: ChannelCapabilities = {
			probedAt: 10,
			openai: { reachable: false, endpoints: { chat: false }, models: ["stale"] },
		}
		const currentCaps: ChannelCapabilities = {
			probedAt: 20,
			openai: { reachable: true, endpoints: { chat: true }, models: ["current"] },
		}
		let release!: () => void
		let started!: () => void
		const blocked = new Promise<void>((resolve) => {
			release = resolve
		})
		const entered = new Promise<void>((resolve) => {
			started = resolve
		})

		try {
			await kv.set(KV_KEYS.channel(probedChannel.id), probedChannel)
			const stale = probeOne(probedChannel, async () => {
				started()
				await blocked
				return staleCaps
			})
			await entered
			await kv.set(KV_KEYS.capability(probedChannel.id), currentCaps)
			release()

			assertEquals(await stale, null)
			assertEquals(await getCapabilities(probedChannel.id), currentCaps)
			assertEquals(await getHealth(probedChannel.id), null)
		} finally {
			release?.()
			closeKv()
		}
	},
})

Deno.test({
	name: "probeOne does not persist a caller-cancelled probe as an upstream failure",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const probedChannel = channel("probe-caller-abort")
		probedChannel.compat = {
			openai: { baseUrl: "https://abort.example", models: ["current"] },
		}
		const currentCaps: ChannelCapabilities = {
			probedAt: 1,
			openai: { reachable: true, endpoints: { chat: true }, models: ["current"] },
		}
		const currentHealth = {
			channelId: probedChannel.id,
			status: "available" as const,
			consecutiveFailures: 0,
			lastProbeAt: 1,
		}
		const controller = new AbortController()

		try {
			await kv.atomic()
				.set(KV_KEYS.channel(probedChannel.id), probedChannel)
				.set(KV_KEYS.capability(probedChannel.id), currentCaps)
				.set(KV_KEYS.health(probedChannel.id), currentHealth)
				.commit()
			const result = await probeOne(
				probedChannel,
				async () => {
					controller.abort(new Error("admin request disconnected"))
					return {
						probedAt: 2,
						openai: {
							reachable: false,
							endpoints: {},
							error: "channel capability probe aborted",
						},
						error: "channel capability probe aborted",
					}
				},
				{ signal: controller.signal },
			)

			assertEquals(result, null)
			assertEquals(await getCapabilities(probedChannel.id), currentCaps)
			assertEquals(await getHealth(probedChannel.id), currentHealth)
			assertEquals(
				(await kv.get(KV_KEYS.protocolHealth(probedChannel.id, "openai"))).value,
				null,
			)
		} finally {
			closeKv()
		}
	},
})

Deno.test({
	name: "probeOne benches an authentication rejection without killing the channel",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const authChannel = channel("probe-auth-rejected")
		authChannel.compat = {
			openai: { baseUrl: "https://auth.example", models: ["model"] },
		}
		const networkChannel = channel("probe-network-failure")
		networkChannel.compat = {
			openai: { baseUrl: "https://network.example", models: ["model"] },
		}

		try {
			await kv.atomic()
				.set(KV_KEYS.channel(authChannel.id), authChannel)
				.set(KV_KEYS.channel(networkChannel.id), networkChannel)
				.commit()
			const authResult = await probeOne(authChannel, async () => ({
				probedAt: 1,
				openai: {
					reachable: false,
					endpoints: {},
					error: "upstream authentication rejected",
				},
			}))
			const networkResult = await probeOne(networkChannel, async () => ({
				probedAt: 1,
				openai: {
					reachable: false,
					endpoints: {},
					error: "upstream inference endpoints are unavailable",
				},
			}))

			// A probe sends a synthetic request from the control plane, so a 401 to
			// *it* is not proof that a real request's credential is rejected — some
			// relays 401 an empty probe body, and some answer probes from a
			// different auth path entirely. Escalating on that evidence removed a
			// working channel from the pool with no way back, because leaving `dead`
			// required the very probe that kept failing to start succeeding.
			// A cooldown still benches the channel immediately; the `dead` verdict
			// is reserved for repeated failures of real traffic.
			assertEquals(authResult?.status, "cooldown")
			assertEquals(networkResult?.status, "cooldown")
			const authProtocol = await kv.get<ChannelHealth>(
				KV_KEYS.protocolHealth(authChannel.id, "openai"),
			)
			const networkProtocol = await kv.get<ChannelHealth>(
				KV_KEYS.protocolHealth(networkChannel.id, "openai"),
			)
			assertEquals(authProtocol.value?.status, "cooldown")
			assertEquals(networkProtocol.value?.status, "cooldown")
			// The auth failure is still recorded and still classified as auth, so the
			// admin UI shows the real reason and the backoff uses the auth base.
			assertEquals(authProtocol.value?.lastError, "upstream authentication rejected")
		} finally {
			closeKv()
		}
	},
})

Deno.test({
	name: "probeOne does not seed a missing split-origin row from aggregate health",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const split = channel("probe-split-origin-seed")
		split.compat = {
			openai: { baseUrl: "https://openai-seed.example", models: ["model"] },
			anthropic: { baseUrl: "https://anthropic-seed.example", models: ["model"] },
		}

		try {
			await kv.atomic()
				.set(KV_KEYS.channel(split.id), split)
				// This aggregate row represents the other origin's old failures. There
				// are intentionally no protocol rows yet, as on a migrated store.
				.set(KV_KEYS.health(split.id), {
					channelId: split.id,
					status: "cooldown",
					consecutiveFailures: 7,
					cooldownUntil: Date.now() + 60_000,
					lastFailureAt: Date.now(),
				})
				.commit()

			await probeOne(split, async () => ({
				probedAt: 1,
				openai: {
					reachable: false,
					endpoints: {},
					error: "upstream inference endpoints are unavailable",
				},
				anthropic: { reachable: true, endpoints: { messages: true }, models: ["model"] },
			}))

			const openai = await kv.get<ChannelHealth>(
				KV_KEYS.protocolHealth(split.id, "openai"),
			)
			const anthropic = await kv.get<ChannelHealth>(
				KV_KEYS.protocolHealth(split.id, "anthropic"),
			)
			assertEquals(openai.value?.consecutiveFailures, 1)
			assertEquals(anthropic.value?.consecutiveFailures, 0)
		} finally {
			closeKv()
		}
	},
})

Deno.test({
	name: "repeated probe sweeps never remove an idle channel from the pool",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const slow = channel("probe-idle-never-dies")
		slow.compat = { openai: { baseUrl: "https://slow.example", models: ["model"] } }

		try {
			await kv.set(KV_KEYS.channel(slow.id), slow)
			// An upstream slower than the probe budget: unreachable on every sweep,
			// with no live traffic to ever reset the failure counter. This is the
			// idle-channel death spiral — enough sweeps used to reach `dead`, and
			// `dead` could only be left via a probe success that never came.
			let last: ChannelHealth | null = null
			for (let sweep = 0; sweep < DEAD_ESCALATION_THRESHOLD * 2; sweep++) {
				last = await probeOne(slow, async () => ({
					probedAt: sweep + 1,
					openai: {
						reachable: false,
						endpoints: {},
						error: "channel capability probe timed out after 30000ms",
					},
				}))
				assertEquals(last?.status, "cooldown", `sweep ${sweep + 1} must not be dead`)
			}
			assertEquals(last?.consecutiveFailures, DEAD_ESCALATION_THRESHOLD * 2)

			// And a later success fully restores it.
			const recovered = await probeOne(slow, async () => ({
				probedAt: 999,
				openai: { reachable: true, endpoints: { chat: true }, models: ["model"] },
			}))
			assertEquals(recovered?.status, "available")
			assertEquals(recovered?.consecutiveFailures, 0)
		} finally {
			closeKv()
		}
	},
})

Deno.test({
	name: "probeOne honors treat401AsCooldown for channel-level authentication rejection",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const tolerant = channel("probe-auth-cooldown")
		tolerant.treat401AsCooldown = true
		tolerant.compat = {
			openai: { baseUrl: "https://auth-cooldown.example", models: ["model"] },
		}

		try {
			await kv.set(KV_KEYS.channel(tolerant.id), tolerant)
			const result = await probeOne(tolerant, async () => ({
				probedAt: 1,
				openai: { reachable: false, endpoints: {} },
				error: "upstream authentication rejected",
			}))

			assertEquals(result?.status, "cooldown")
			const protocol = await kv.get<ChannelHealth>(
				KV_KEYS.protocolHealth(tolerant.id, "openai"),
			)
			assertEquals(protocol.value?.status, "cooldown")
		} finally {
			closeKv()
		}
	},
})

Deno.test({
	name: "probeOne cannot recreate capabilities or health after channel deletion",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const removed = channel("probe-delete-race")
		removed.compat = { openai: { baseUrl: "https://removed.example", models: ["old"] } }
		let release!: () => void
		let started!: () => void
		const blocked = new Promise<void>((resolve) => {
			release = resolve
		})
		const entered = new Promise<void>((resolve) => {
			started = resolve
		})

		try {
			await kv.set(KV_KEYS.channel(removed.id), removed)
			const pending = probeOne(removed, async () => {
				started()
				await blocked
				return {
					probedAt: 1,
					openai: { reachable: true, endpoints: { chat: true }, models: ["old"] },
				}
			})
			await entered
			await deleteChannel(removed.id)
			release()

			assertEquals(await pending, null)
			assertEquals(await getCapabilities(removed.id), null)
			assertEquals(await getHealth(removed.id), null)
		} finally {
			release?.()
			closeKv()
		}
	},
})
