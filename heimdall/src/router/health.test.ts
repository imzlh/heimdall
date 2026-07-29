import { assert, assertEquals } from "jsr:@std/assert"
import type { ChannelHealth } from "../types/stats.ts"
import {
	backoffMs,
	classifyFailure,
	isProbeEligible,
	isSelectable,
	promoteExpired,
	selectionTier,
} from "./health.ts"
import { MAX_BACKOFF_MS, RATE_LIMIT_COOLDOWN_MS } from "../config/constants.ts"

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

Deno.test("isProbeEligible: uncertain + dead + expired-cooldown", () => {
	const now = 10_000
	assert(isProbeEligible(h({ status: "uncertain" }), now))
	assert(isProbeEligible(h({ status: "dead" }), now))
	assert(isProbeEligible(h({ status: "cooldown", cooldownUntil: 5_000 }), now))
	assert(!isProbeEligible(h({ status: "cooldown", cooldownUntil: 20_000 }), now))
	assert(!isProbeEligible(h({ status: "available" }), now))
})

Deno.test("selectionTier ordering", () => {
	assert(selectionTier("available") < selectionTier("uncertain"))
	assert(selectionTier("uncertain") < selectionTier("cooldown"))
	assert(selectionTier("cooldown") < selectionTier("dead"))
})
