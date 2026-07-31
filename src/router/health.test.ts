import { assert, assertEquals } from "@std/assert"
import type { ChannelHealth } from "../types/stats.ts"
import {
	backoffMs,
	classifyFailure,
	DEAD_ESCALATION_THRESHOLD,
	healthAfterFailure,
	isProbeEligible,
	isSelectable,
	jitteredMs,
	MIN_COOLDOWN_MS,
	promoteExpired,
	recordFailure,
	recordSuccess,
	selectionTier,
} from "./health.ts"
import {
	MAX_BACKOFF_MS,
	RATE_LIMIT_COOLDOWN_MS,
	SERVICE_UNAVAILABLE_MS,
} from "../config/constants.ts"
import { setKvForTesting } from "../store/kv.ts"
import {
	getHealth,
	listRoutingHealth,
	routingHealthKey,
	setHealth,
	upsertChannel,
} from "../store/channels.ts"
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

/** Shared channel fixture for the cooldown-floor tests below. */
const cooldownChannel = (over: Partial<Channel> = {}): Channel =>
	({
		id: "c1",
		name: "c1",
		enabled: true,
		priority: 1,
		apiKey: "k",
		compat: { openai: { baseUrl: "https://x.example", models: ["m"] } },
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		...over,
	}) as Channel

Deno.test("healthAfterFailure: cooldownMs=0 does not produce an already-expired cooldown", () => {
	const now = 1_000_000
	const health = healthAfterFailure(
		cooldownChannel({ cooldownMs: 0 }),
		null,
		{ status: 503 },
		{},
		now,
		() => 0.5,
	)
	assertEquals(health.status, "cooldown")
	// Previously: fixed=0 => cooldownUntil === now, which promoteExpired
	// immediately turned back into `uncertain` — a failed channel returned to
	// rotation instantly and could hammer a broken upstream.
	assert((health.cooldownUntil ?? 0) > now, "cooldown must extend beyond now")
	assert(
		(health.cooldownUntil ?? 0) >= now + MIN_COOLDOWN_MS,
		"cooldown respects the minimum floor",
	)
	// A zero override means "unset", so the computed backoff applies (rng=0.5 =>
	// no net jitter, so exactly the 503 base).
	assertEquals(health.cooldownUntil, now + SERVICE_UNAVAILABLE_MS)
	// And it is genuinely not selectable at `now`.
	assertEquals(promoteExpired(health, now).status, "cooldown")
	assert(!isSelectable(health, now))
})

Deno.test("healthAfterFailure: a positive fixed cooldown stays exact for any magnitude", () => {
	const now = 5_000_000
	// rng=0 would shift a jittered value by −20%; these must be untouched.
	for (const ms of [1, 500, MIN_COOLDOWN_MS, 30_000, MAX_BACKOFF_MS, MAX_BACKOFF_MS * 3]) {
		const health = healthAfterFailure(
			cooldownChannel({ cooldownMs: ms }),
			null,
			{ status: 503 },
			{},
			now,
			() => 0,
		)
		assertEquals(health.cooldownUntil, now + ms, `fixed cooldown ${ms} must be exact`)
	}
})

Deno.test("healthAfterFailure: Retry-After=0 also falls back to computed backoff", () => {
	const now = 2_000_000
	const health = healthAfterFailure(
		cooldownChannel(),
		null,
		{ status: 429, retryAfterMs: 0 },
		{},
		now,
		() => 0.5,
	)
	// An upstream that says "retry immediately" while still refusing traffic must
	// not disable backoff.
	assert((health.cooldownUntil ?? 0) >= now + MIN_COOLDOWN_MS)
	assertEquals(health.cooldownUntil, now + RATE_LIMIT_COOLDOWN_MS)
	// A positive Retry-After is still authoritative and exact.
	const honored = healthAfterFailure(
		cooldownChannel(),
		null,
		{ status: 429, retryAfterMs: 7_000 },
		{},
		now,
		() => 0,
	)
	assertEquals(honored.cooldownUntil, now + 7_000)
})

Deno.test("healthAfterFailure: repeated cooldownMs=0 failures still escalate to dead", () => {
	const now = 3_000_000
	const channel = cooldownChannel({ cooldownMs: 0 })
	let health: ChannelHealth | null = null
	for (let i = 0; i < 8; i++) {
		health = healthAfterFailure(channel, health, { status: 503 }, {}, now, () => 0.5)
	}
	assertEquals(health?.consecutiveFailures, 8)
	assertEquals(health?.status, "dead")
	assertEquals(health?.cooldownUntil, undefined)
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

const splitChannel = (id: string): Channel => ({
	id,
	name: id,
	enabled: true,
	priority: 1,
	apiKey: "key",
	compat: {
		openai: { baseUrl: "https://openai.example", models: ["shared"] },
		anthropic: { baseUrl: "https://anthropic.example", models: ["shared"] },
	},
	createdAt: "",
	updatedAt: "",
})

Deno.test({
	name: "split-origin: a first protocol write does not inherit the aggregate's failures",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const channel = splitChannel("split-prior-bleed")
		try {
			await upsertChannel(channel)
			// Only the aggregate row exists — the state after legacy traffic, a
			// migration, or channel-level (protocol-less) failures. It is one step
			// away from the dead threshold.
			await setHealth({
				channelId: channel.id,
				status: "cooldown",
				consecutiveFailures: DEAD_ESCALATION_THRESHOLD - 1,
				cooldownUntil: Date.now() + 60_000,
				lastError: "HTTP 503",
			})

			// The very first protocol-scoped failure for openai.
			const next = await recordFailure(channel, { status: 503 }, { protocol: "openai" })

			// It starts from a FRESH record, so this is failure #1 — not #8. Seeding
			// from the aggregate used to escalate a never-failed protocol to `dead`
			// on its first hiccup.
			assertEquals(next.consecutiveFailures, 1)
			assertEquals(next.status, "cooldown")

			const rows = await listRoutingHealth()
			const openai = rows.get(routingHealthKey(channel.id, "openai"))
			const anthropic = rows.get(routingHealthKey(channel.id, "anthropic"))
			assertEquals(openai?.consecutiveFailures, 1)
			assertEquals(openai?.status, "cooldown")
			// The sibling that was never touched is clean, NOT a copy of the
			// aggregate's 7 failures.
			assertEquals(anthropic?.consecutiveFailures, 0)
			assertEquals(anthropic?.status, "available")
			assertEquals(anthropic?.lastError, undefined)
			assertEquals(anthropic?.cooldownUntil, undefined)
			// The aggregate projects the healthy side, so the channel stays usable.
			assertEquals((await getHealth(channel.id))?.status, "available")
		} finally {
			kv.close()
		}
	},
})

Deno.test({
	name: "split-origin: neither protocol inherits the other's failure count",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const channel = splitChannel("split-no-cross-bleed")
		try {
			await upsertChannel(channel)
			// Drive openai close to dead through protocol-scoped failures only.
			for (let i = 0; i < 5; i++) {
				await recordFailure(channel, { status: 503 }, { protocol: "openai" })
			}
			let rows = await listRoutingHealth()
			assertEquals(rows.get(routingHealthKey(channel.id, "openai"))?.consecutiveFailures, 5)
			assertEquals(rows.get(routingHealthKey(channel.id, "anthropic"))?.consecutiveFailures, 0)

			// anthropic's own first failure is still #1.
			const anthropicFirst = await recordFailure(
				channel,
				{ status: 503 },
				{ protocol: "anthropic" },
			)
			assertEquals(anthropicFirst.consecutiveFailures, 1)

			// A success on one side does not reset the other.
			await recordSuccess(channel, { protocol: "anthropic" })
			rows = await listRoutingHealth()
			assertEquals(rows.get(routingHealthKey(channel.id, "openai"))?.consecutiveFailures, 5)
			assertEquals(rows.get(routingHealthKey(channel.id, "anthropic"))?.consecutiveFailures, 0)
			assertEquals(rows.get(routingHealthKey(channel.id, "anthropic"))?.status, "available")
		} finally {
			kv.close()
		}
	},
})
