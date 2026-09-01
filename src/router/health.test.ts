import { assert, assertEquals } from "@std/assert"
import type { ChannelHealth } from "../types/stats.ts"
import {
	AUTH_DEAD_THRESHOLD,
	backoffMs,
	classifyFailure,
	DEAD_ESCALATION_THRESHOLD,
	healthAfterFailure,
	healthAfterRedemption,
	healthAfterSuccess,
	isProbeEligible,
	isSelectable,
	jitteredMs,
	MIN_COOLDOWN_MS,
	promoteExpired,
	recordFailure,
	recordSuccess,
	redeemHealth,
	selectionTier,
} from "./health.ts"
import {
	DEAD_RECOVERY_MS,
	MAX_BACKOFF_MS,
	PROBE_INTERVAL_MS,
	RATE_LIMIT_COOLDOWN_MS,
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

Deno.test("healthAfterFailure: cooldownMs=0 keeps a failed channel selectable", () => {
	const now = 1_000_000
	const health = healthAfterFailure(
		cooldownChannel({ cooldownMs: 0 }),
		null,
		{ status: 429, retryAfterMs: 60_000 },
		{},
		now,
		() => 0.5,
	)
	assertEquals(health.status, "uncertain")
	assertEquals(health.cooldownUntil, undefined)
	assertEquals(health.consecutiveFailures, 1)
	// The channel remains routable immediately even when the upstream supplied a
	// Retry-After. A healthy sibling still outranks `uncertain` during selection.
	assert(isSelectable(health, now))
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

Deno.test("healthAfterFailure: cooldownMs=0 never escalates to dead", () => {
	const now = 3_000_000
	const channel = cooldownChannel({ cooldownMs: 0 })
	let health: ChannelHealth | null = null
	// Past the ordinary transient-failure threshold: the operator opted out of
	// timed benches, so rate limits and availability failures stay selectable.
	for (let i = 0; i < 8; i++) {
		health = healthAfterFailure(channel, health, { status: 503 }, {}, now, () => 0.5)
	}
	assertEquals(health?.consecutiveFailures, 8)
	assertEquals(health?.status, "uncertain")
	assertEquals(health?.cooldownUntil, undefined)
	assert(isSelectable(health!, now))
	const auth = healthAfterFailure(channel, health, { status: 401 }, {}, now, () => 0.5)
	// A persistent auth verdict is separate from a timed cooldown: endlessly
	// replaying a known-bad key would only waste traffic.
	assertEquals(auth.status, "dead")
	assert(!isSelectable(auth, now))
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
	// A `dead` record with no recorded failure time has no measurable bench time,
	// so it stays out of selection.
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

Deno.test("healthAfterRedemption clears the bench without fabricating observations", () => {
	const rateLimit = {
		provider: "openai" as const,
		observedAt: 8_000,
		requests: { remaining: 0, resetAt: 20_000 },
	}
	const redeemed = healthAfterRedemption(
		"c1",
		h({
			status: "dead",
			consecutiveFailures: 8,
			cooldownUntil: 30_000,
			lastSuccessAt: 1_000,
			lastFailureAt: 9_000,
			lastProbeAt: 7_000,
			lastError: "HTTP 429",
			rateLimit,
		}),
	)
	assertEquals(redeemed, {
		channelId: "c1",
		status: "available",
		consecutiveFailures: 0,
		cooldownUntil: undefined,
		lastSuccessAt: 1_000,
		lastFailureAt: 9_000,
		lastProbeAt: 7_000,
		lastError: undefined,
		rateLimit,
	})
})

Deno.test("promoteExpired: a benched dead channel decays back to uncertain", () => {
	const failedAt = 1_000_000
	const dead = h({ status: "dead", consecutiveFailures: 9, lastFailureAt: failedAt })

	// Still benched one tick before the window closes.
	assertEquals(promoteExpired(dead, failedAt + DEAD_RECOVERY_MS - 1).status, "dead")
	assert(!isSelectable(dead, failedAt + DEAD_RECOVERY_MS - 1))

	// Once the bench time is served it is selectable again, at the back of the
	// order. Without this a `dead` channel needed a probe success to return, and
	// nothing guarantees a probe can ever succeed.
	const recovered = promoteExpired(dead, failedAt + DEAD_RECOVERY_MS)
	assertEquals(recovered.status, "uncertain")
	assertEquals(recovered.cooldownUntil, undefined)
	assert(isSelectable(dead, failedAt + DEAD_RECOVERY_MS))
	// And it stays recoverable arbitrarily far in the future.
	assert(isSelectable(dead, failedAt + 1e12))
})

Deno.test("probe failures alone never escalate a channel to dead", () => {
	const channel = cooldownChannel()
	// An idle channel whose upstream is simply slower than the probe budget: every
	// sweep reports it unreachable and nothing ever resets consecutiveFailures.
	// This used to reach `dead` after DEAD_ESCALATION_THRESHOLD sweeps and then
	// stay there forever, because only a probe success could clear it.
	let health: ChannelHealth | null = null
	let now = 1_000_000
	for (let sweep = 0; sweep < DEAD_ESCALATION_THRESHOLD * 3; sweep++) {
		health = healthAfterFailure(
			channel,
			health,
			{ error: "probe unreachable" },
			{ probe: true },
			now,
			() => 0.5,
		)
		assertEquals(
			health.status,
			"cooldown",
			`sweep ${sweep + 1} must stay in cooldown, not escalate to dead`,
		)
		now += PROBE_INTERVAL_MS
	}
	// The backoff still grew — probe evidence is not ignored, it just cannot be
	// the sole cause of removal from the pool.
	assertEquals(health?.consecutiveFailures, DEAD_ESCALATION_THRESHOLD * 3)
	// The bench is bounded by MAX_BACKOFF_MS rather than permanent: once the last
	// cooldown expires the channel is selectable again with no probe success
	// required, so real traffic gets the chance to settle the question.
	assertEquals(health?.status, "cooldown")
	assert((health?.cooldownUntil ?? 0) <= (health?.lastFailureAt ?? 0) + MAX_BACKOFF_MS)
	assert(isSelectable(health!, (health?.cooldownUntil ?? 0) + 1), "recovers without a probe")
})

Deno.test("a probe auth rejection cools down instead of killing the channel", () => {
	const channel = cooldownChannel()
	const now = 2_000_000
	// The probe posts a synthetic body from the control plane. An upstream that
	// answers it with 401 has not proven that a real request's credential is bad,
	// so this must not be the evidence that removes the channel.
	let health = healthAfterFailure(
		channel,
		null,
		{ status: 401, error: "upstream authentication rejected" },
		{ probe: true },
		now,
		() => 0.5,
	)
	assertEquals(health.status, "cooldown")
	assertEquals(health.cooldownUntil, now + RATE_LIMIT_COOLDOWN_MS)

	// Repeated probe rejections keep it benched but never dead, so the decay
	// anchor cannot be refreshed forever by the probe loop itself.
	for (let i = 0; i < 10; i++) {
		health = healthAfterFailure(
			channel,
			health,
			{ status: 401, error: "upstream authentication rejected" },
			{ probe: true },
			now,
			() => 0.5,
		)
		assertEquals(health.status, "cooldown")
	}

	// Real traffic that succeeds clears it outright.
	const recovered = healthAfterSuccess(channel.id, health, {}, now)
	assertEquals(recovered.status, "available")
	assertEquals(recovered.consecutiveFailures, 0)
})

Deno.test("a single live auth failure cools down; two consecutive escalate to dead", () => {
	const channel = cooldownChannel()
	const now = 4_000_000
	const auth = { status: 401 as const, error: "HTTP 401" }

	// One 401 is a key rotation seen mid-flight or an odd request shape, not proof
	// of a bad key. It costs a cooldown, not the channel's place in the pool.
	const first = healthAfterFailure(channel, null, auth, {}, now, () => 0.5)
	assertEquals(first.status, "cooldown")
	assertEquals(first.consecutiveFailures, 1)
	assertEquals(first.cooldownUntil, now + RATE_LIMIT_COOLDOWN_MS)

	// A success in between proves the credential works and resets the evidence.
	const cleared = healthAfterSuccess(channel.id, first, {}, now)
	const afterClear = healthAfterFailure(channel, cleared, auth, {}, now, () => 0.5)
	assertEquals(afterClear.status, "cooldown")
	assertEquals(afterClear.consecutiveFailures, 1)

	// Two consecutive auth failures still fail fast, well before the generic
	// DEAD_ESCALATION_THRESHOLD.
	const second = healthAfterFailure(channel, first, auth, {}, now, () => 0.5)
	assertEquals(second.consecutiveFailures, AUTH_DEAD_THRESHOLD)
	assertEquals(second.status, "dead")
	assertEquals(second.cooldownUntil, undefined)
	assert(!isSelectable(second, now))

	// ...and that dead state is still recoverable, so a genuinely rotated key that
	// starts working again does not need the channel to be recreated.
	assert(isSelectable(second, now + DEAD_RECOVERY_MS))
	assertEquals(promoteExpired(second, now + DEAD_RECOVERY_MS).status, "uncertain")
})

Deno.test("treat401AsCooldown still avoids dead entirely for live auth failures", () => {
	const channel = cooldownChannel({ treat401AsCooldown: true })
	const now = 6_000_000
	let health: ChannelHealth | null = null
	for (let i = 0; i < AUTH_DEAD_THRESHOLD + 2; i++) {
		health = healthAfterFailure(channel, health, { status: 401 }, {}, now, () => 0.5)
		assertEquals(health.status, "cooldown")
	}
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
	name: "redeemHealth atomically unlocks both origins and preserves real observations",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const channel = splitChannel("split-redemption")
		const openai: ChannelHealth = {
			channelId: channel.id,
			status: "dead",
			consecutiveFailures: 8,
			lastSuccessAt: 101,
			lastFailureAt: 303,
			lastProbeAt: 202,
			lastError: "HTTP 429",
			rateLimit: { provider: "openai", observedAt: 404, requests: { remaining: 0 } },
		}
		const anthropic: ChannelHealth = {
			channelId: channel.id,
			status: "cooldown",
			consecutiveFailures: 3,
			cooldownUntil: Date.now() + 60_000,
			lastSuccessAt: 505,
			lastProbeAt: 606,
			lastError: "HTTP 503",
		}
		try {
			await upsertChannel(channel)
			await setHealth(openai)
			await kv.set(["health", channel.id, "openai"], openai)
			await kv.set(["health", channel.id, "anthropic"], anthropic)

			const aggregate = await redeemHealth(channel)
			const rows = await listRoutingHealth()
			const redeemedOpenAI = rows.get(routingHealthKey(channel.id, "openai"))
			const redeemedAnthropic = rows.get(routingHealthKey(channel.id, "anthropic"))
			assertEquals(aggregate.status, "available")
			assertEquals(redeemedOpenAI?.status, "available")
			assertEquals(redeemedAnthropic?.status, "available")
			assertEquals(redeemedOpenAI?.lastSuccessAt, 101)
			assertEquals(redeemedOpenAI?.lastProbeAt, 202)
			assertEquals(redeemedOpenAI?.rateLimit, openai.rateLimit)
			assertEquals(redeemedAnthropic?.lastSuccessAt, 505)
			assertEquals(redeemedAnthropic?.lastProbeAt, 606)
		} finally {
			kv.close()
		}
	},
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

Deno.test("a 403 declaring a quota is rate limited, not a dead credential", () => {
	// Some gateways report an exhausted shared pool as 403 rather than 429. Reading
	// that as a revoked key benches a working channel for a condition that clears
	// on its own, and skips the cooldown path that would honor the provider's own
	// Retry-After.
	assertEquals(
		classifyFailure({ status: 403, quotaExhausted: true }, false),
		{ kind: "rate_limit", dead: false },
	)
	// Without that explicit declaration an auth status is still an auth failure:
	// a genuinely revoked key must not be retried forever.
	assertEquals(classifyFailure({ status: 403 }, false), { kind: "auth", dead: true })
	assertEquals(classifyFailure({ status: 401 }, false), { kind: "auth", dead: true })
})

Deno.test("upstream billing and proxy-auth failures are never client failures", () => {
	assertEquals(
		classifyFailure({ status: 402, quotaExhausted: true }, false),
		{ kind: "rate_limit", dead: false },
	)
	assertEquals(classifyFailure({ status: 402 }, false), { kind: "auth", dead: true })
	assertEquals(classifyFailure({ status: 407 }, true), { kind: "auth", dead: true })
	assertEquals(classifyFailure({ status: 421 }, false), { kind: "network", dead: false })
})
