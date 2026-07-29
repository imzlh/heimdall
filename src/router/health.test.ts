import { assert, assertEquals } from "@std/assert"
import type { ChannelHealth } from "../types/stats.ts"
import {
	backoffMs,
	classifyFailure,
	healthAfterFailure,
	isProbeEligible,
	isSelectable,
	jitteredMs,
	promoteExpired,
	recordFailure,
	recordSuccess,
	selectionTier,
} from "./health.ts"
import { MAX_BACKOFF_MS, RATE_LIMIT_COOLDOWN_MS } from "../config/constants.ts"
import { setKvForTesting } from "../store/kv.ts"
import { getHealth, upsertChannel } from "../store/channels.ts"
import { setCapabilities } from "../store/capabilities.ts"
import type { Channel } from "../types/channel.ts"
import { selectCandidates } from "./selector.ts"

const h = (over: Partial<ChannelHealth>): ChannelHealth => ({
	channelId: "c1",
	status: "available",
	consecutiveFailures: 0,
	...over,
})

Deno.test("classifyFailure: 429 -> rate_limit, not dead", () => {
	assertEquals(classifyFailure({ status: 429 }, false), { kind: "rate_limit", dead: false })
})

Deno.test("classifyFailure: 401 dead unless treat401AsCooldown", () => {
	assertEquals(classifyFailure({ status: 401 }, false).dead, true)
	assertEquals(classifyFailure({ status: 401 }, true).dead, false)
})

Deno.test("classifyFailure: 5xx/network -> cooldown", () => {
	assertEquals(classifyFailure({ status: 503 }, false), { kind: "unavailable", dead: false })
	assertEquals(classifyFailure({ status: 500 }, false), { kind: "server", dead: false })
	assertEquals(classifyFailure({}, false), { kind: "network", dead: false })
})

Deno.test("backoffMs: exponential, capped", () => {
	assertEquals(backoffMs(RATE_LIMIT_COOLDOWN_MS, 1), RATE_LIMIT_COOLDOWN_MS)
	assertEquals(backoffMs(RATE_LIMIT_COOLDOWN_MS, 2), RATE_LIMIT_COOLDOWN_MS * 2)
	assertEquals(backoffMs(RATE_LIMIT_COOLDOWN_MS, 100), MAX_BACKOFF_MS)
})

Deno.test("jitteredMs: stays within ±ratio and is centered", () => {
	// rng=0 => minimum (−20%), rng=1 => maximum (+20%), rng=0.5 => unchanged.
	assertEquals(jitteredMs(1_000, () => 0.5), 1_000)
	assertEquals(jitteredMs(1_000, () => 0), 800)
	assertEquals(jitteredMs(1_000, () => 1), 1_200)
	assertEquals(jitteredMs(0, () => 0), 0)
})

Deno.test("healthAfterFailure: computed backoff is jittered, fixed cooldown is not", () => {
	const now = 1_000_000
	const base = {
		id: "c1",
		name: "c1",
		enabled: true,
		priority: 1,
		apiKey: "k",
		compat: { openai: { baseUrl: "https://x.example", models: ["m"] } },
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	} as Channel
	// 503 => SERVICE_UNAVAILABLE_MS base backoff, jittered to the −20% floor.
	const jittered = healthAfterFailure(base, null, { status: 503 }, {}, now, () => 0)
	assert(jittered.status === "cooldown")
	assert((jittered.cooldownUntil ?? 0) < now + 2 * 60_000, "jittered below base backoff")
	// Operator-configured fixed cooldown must be exact (no jitter).
	const fixed = healthAfterFailure(
		{ ...base, cooldownMs: 30_000 },
		null,
		{ status: 503 },
		{},
		now,
		() => 0,
	)
	assertEquals(fixed.cooldownUntil, now + 30_000)
})

Deno.test("promoteExpired: expired cooldown -> uncertain", () => {
	const now = 10_000
	const expired = promoteExpired(h({ status: "cooldown", cooldownUntil: 5_000 }), now)
	assertEquals(expired.status, "uncertain")
	assertEquals(expired.cooldownUntil, undefined)
	const active = promoteExpired(h({ status: "cooldown", cooldownUntil: 20_000 }), now)
	assertEquals(active.status, "cooldown")
})

Deno.test("isSelectable: dead never, active cooldown never, uncertain yes", () => {
	const now = 10_000
	assert(!isSelectable(h({ status: "dead" }), now))
	assert(!isSelectable(h({ status: "cooldown", cooldownUntil: 20_000 }), now))
	assert(isSelectable(h({ status: "uncertain" }), now))
	assert(isSelectable(h({ status: "available" }), now))
	// expired cooldown is promoted then selectable
	assert(isSelectable(h({ status: "cooldown", cooldownUntil: 5_000 }), now))
})

Deno.test("isProbeEligible: recovery states and stale available channels", () => {
	const now = 10_000
	assert(isProbeEligible(h({ status: "uncertain" }), now))
	assert(isProbeEligible(h({ status: "dead" }), now))
	assert(isProbeEligible(h({ status: "cooldown", cooldownUntil: 5_000 }), now))
	assert(!isProbeEligible(h({ status: "cooldown", cooldownUntil: 20_000 }), now))
	assert(isProbeEligible(h({ status: "available" }), now, 1_000))
	assert(!isProbeEligible(h({ status: "available", lastProbeAt: 9_500 }), now, 1_000))
	assert(isProbeEligible(h({ status: "available", lastSuccessAt: 9_500 }), now, 1_000))
	assert(isProbeEligible(h({ status: "available", lastProbeAt: 8_000 }), now, 1_000))
})

Deno.test("selectionTier ordering", () => {
	assert(selectionTier("available") < selectionTier("uncertain"))
	assert(selectionTier("uncertain") < selectionTier("cooldown"))
	assert(selectionTier("cooldown") < selectionTier("dead"))
})

Deno.test({
	name: "recordFailure preserves concurrent increments with KV compare-and-set",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const channel: Channel = {
			id: "concurrent",
			name: "concurrent",
			enabled: true,
			priority: 0,
			apiKey: "",
			compat: {},
			createdAt: "",
			updatedAt: "",
		}
		try {
			await upsertChannel(channel)
			const results = await Promise.all(
				Array.from({ length: 6 }, () => recordFailure(channel, { status: 503 })),
			)
			assertEquals(Math.max(...results.map((health) => health.consecutiveFailures)), 6)
		} finally {
			kv.close()
		}
	},
})

Deno.test({
	name: "a live failure on one split protocol does not suppress its healthy sibling",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const channel: Channel = {
			id: "split-live-health",
			name: "split live health",
			enabled: true,
			priority: 1,
			apiKey: "key",
			compat: {
				openai: { baseUrl: "https://openai.example", models: ["shared"] },
				anthropic: { baseUrl: "https://anthropic.example", models: ["shared"] },
			},
			createdAt: "",
			updatedAt: "",
		}
		try {
			await upsertChannel(channel)
			await setCapabilities(channel.id, {
				probedAt: Date.now(),
				openai: { reachable: true, endpoints: { chat: true }, models: ["shared"] },
				anthropic: { reachable: true, endpoints: { messages: true }, models: ["shared"] },
			})

			await recordFailure(channel, { status: 503 }, { protocol: "openai" })
			assertEquals((await getHealth(channel.id))?.status, "available")
			const openaiFallback = await selectCandidates("openai.chat", "shared")
			assertEquals(openaiFallback.length, 1)
			assertEquals(openaiFallback[0].route.upstreamProtocol, "anthropic")
			assertEquals(openaiFallback[0].route.requiresConversion, true)
			const anthropic = await selectCandidates("anthropic.messages", "shared")
			assertEquals(anthropic.length, 1)
			assertEquals(anthropic[0].route.upstreamProtocol, "anthropic")

			await recordSuccess(channel, { protocol: "openai" })
			const recovered = await selectCandidates("openai.chat", "shared")
			assertEquals(
				recovered.map((candidate) => candidate.route.upstreamProtocol),
				["openai", "anthropic"],
			)
		} finally {
			kv.close()
		}
	},
})
