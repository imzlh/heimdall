import { assert, assertEquals } from "@std/assert"
import {
	checkRateLimit,
	createRateLimiter,
	RATE_LIMIT_MAX_KEYS,
	rateLimitBucketCount,
	resetRateLimits,
} from "./ratelimit.ts"

/** Manual monotonic clock, so window behaviour is tested without sleeping. */
function fakeClock(start = 0) {
	let t = start
	return {
		now: () => t,
		advance: (ms: number) => {
			t += ms
		},
		set: (ms: number) => {
			t = ms
		},
	}
}

Deno.test("checkRateLimit: admits exactly the configured budget", () => {
	const clock = fakeClock()
	const limiter = createRateLimiter({ now: clock.now })
	const results = Array.from({ length: 5 }, () => limiter.check("k", 3))
	assertEquals(results, [true, true, true, false, false])
})

Deno.test("checkRateLimit: a non-positive limit disables limiting", () => {
	const clock = fakeClock()
	const limiter = createRateLimiter({ now: clock.now })
	for (let i = 0; i < 50; i++) assert(limiter.check("k", 0))
	for (let i = 0; i < 50; i++) assert(limiter.check("k", -1))
	// A disabled limiter must not retain state either, or it becomes a memory
	// leak on a deployment that never enables limiting.
	assertEquals(limiter.size(), 0)
})

Deno.test("checkRateLimit: the window is exactly windowMs wide, not one ms wider", () => {
	const clock = fakeClock(1_000)
	const limiter = createRateLimiter({ now: clock.now, windowMs: 60_000 })
	assert(limiter.check("k", 1))
	// One ms short of the full window: the first hit must still be counted.
	clock.advance(59_999)
	assertEquals(limiter.check("k", 1), false)
	// Exactly windowMs after the recorded hit, that hit has aged out. An
	// off-by-one here (`<` instead of `<=`) silently makes every window
	// windowMs+1 wide, so a 60/min limit admits slightly fewer than 60/min.
	clock.advance(1)
	assert(limiter.check("k", 1))
})

Deno.test("checkRateLimit: budget recovers as the window rolls over", () => {
	const clock = fakeClock(10_000)
	const limiter = createRateLimiter({ now: clock.now, windowMs: 60_000 })
	// Spend the whole budget spread across the window.
	assert(limiter.check("k", 3))
	clock.advance(20_000)
	assert(limiter.check("k", 3))
	clock.advance(20_000)
	assert(limiter.check("k", 3))
	assertEquals(limiter.check("k", 3), false)

	// Only the oldest hit has expired, so exactly one slot frees up.
	clock.advance(20_001)
	assert(limiter.check("k", 3))
	assertEquals(limiter.check("k", 3), false)

	// Well past the window: the full budget is available again.
	clock.advance(60_001)
	assertEquals(
		Array.from({ length: 4 }, () => limiter.check("k", 3)),
		[true, true, true, false],
	)
})

Deno.test("checkRateLimit: keys are independent", () => {
	const clock = fakeClock()
	const limiter = createRateLimiter({ now: clock.now })
	assert(limiter.check("a", 1))
	assertEquals(limiter.check("a", 1), false)
	// A different key must have its own untouched budget.
	assert(limiter.check("b", 1))
})

Deno.test("checkRateLimit: bucket count is capped and oldest keys are evicted", () => {
	const clock = fakeClock()
	const limiter = createRateLimiter({ now: clock.now, maxKeys: 100 })
	for (let i = 0; i < 5_000; i++) {
		limiter.check(`key-${i}`, 10)
		clock.advance(1)
	}
	// Without a cap this map is a remote-controlled allocator: 500k distinct
	// keys held ~150 MiB resident, bounded only by arrival rate.
	assert(limiter.size() <= 100, `expected <= 100 buckets, got ${limiter.size()}`)
})

Deno.test("checkRateLimit: eviction preserves the budget of an actively used key", () => {
	const clock = fakeClock()
	const limiter = createRateLimiter({ now: clock.now, maxKeys: 50 })
	// A steady client spends its budget.
	assert(limiter.check("victim", 2))
	assert(limiter.check("victim", 2))
	assertEquals(limiter.check("victim", 2), false)

	// Churn well past the cap. Eviction is least-recently-used, and the victim
	// keeps getting touched, so its spent budget must survive: if eviction
	// dropped it, an attacker could reset anyone's counter by flooding new keys.
	for (let i = 0; i < 500; i++) {
		limiter.check(`churn-${i}`, 10)
		clock.advance(1)
		assertEquals(limiter.check("victim", 2), false)
	}
	assert(limiter.size() <= 50)
})

Deno.test("checkRateLimit: expired buckets are reclaimed before live ones", () => {
	const clock = fakeClock()
	const limiter = createRateLimiter({ now: clock.now, maxKeys: 10, windowMs: 60_000 })
	for (let i = 0; i < 10; i++) limiter.check(`stale-${i}`, 5)
	assertEquals(limiter.size(), 10)
	// Everything above is now outside the window; new arrivals should reuse that
	// space rather than evicting keys that still hold live state.
	clock.advance(60_001)
	assert(limiter.check("fresh", 1))
	assertEquals(limiter.check("fresh", 1), false)
	assert(limiter.size() <= 10)
})

Deno.test("checkRateLimit: a backwards clock step does not lock a client out", () => {
	const clock = fakeClock(10_000_000)
	const limiter = createRateLimiter({ now: clock.now, windowMs: 60_000 })
	assert(limiter.check("k", 1))
	assertEquals(limiter.check("k", 1), false)

	// An NTP correction steps wall time 10 minutes backwards. With a raw
	// wall-clock reading, recorded timestamps sit far in the "future" and never
	// fall before the cutoff, so the client stays denied until real time catches
	// up — a self-inflicted outage lasting as long as the step.
	clock.set(10_000_000 - 600_000)
	assertEquals(limiter.check("k", 1), false)

	// Recovery must track elapsed time from the clamped position, not the step.
	clock.advance(60_001)
	assert(limiter.check("k", 1))
})

Deno.test("checkRateLimit: a backwards clock step cannot grant extra budget", () => {
	const clock = fakeClock(1_000_000)
	const limiter = createRateLimiter({ now: clock.now, windowMs: 60_000 })
	assert(limiter.check("k", 2))
	assert(limiter.check("k", 2))
	assertEquals(limiter.check("k", 2), false)
	// Stepping backwards repeatedly must not roll the window open early.
	for (let i = 0; i < 5; i++) {
		clock.set(1_000_000 - i * 100_000)
		assertEquals(limiter.check("k", 2), false)
	}
})

Deno.test("checkRateLimit: the default clock actually drives expiry", async () => {
	// The step tests above inject a clock, which cannot catch a default clock
	// that is wired up wrongly (never advancing, or read at the wrong scale).
	// A short real window covers that without a slow sleep.
	const limiter = createRateLimiter({ windowMs: 20 })
	assert(limiter.check("k", 1))
	assertEquals(limiter.check("k", 1), false)
	await new Promise((r) => setTimeout(r, 40))
	assert(limiter.check("k", 1), "budget must recover once the real window elapses")
})

Deno.test("rotation: distinct keys each get their own budget", () => {
	const clock = fakeClock()
	const limiter = createRateLimiter({ now: clock.now, maxKeys: 10_000 })
	// This is the limiter's contract, and precisely why the route layer must not
	// derive a key from anything a client can freely change: rotating the key
	// input multiplies the effective budget by the number of variants.
	let allowed = 0
	for (let i = 0; i < 12; i++) {
		if (limiter.check(`rotating-${i}`, 3)) allowed++
	}
	assertEquals(allowed, 12)
	// The same key, by contrast, is held to the budget.
	let stable = 0
	for (let i = 0; i < 12; i++) {
		if (limiter.check("stable", 3)) stable++
	}
	assertEquals(stable, 3)
})

Deno.test("sweep: reclaims idle buckets without unbounded work per pass", () => {
	const clock = fakeClock()
	const limiter = createRateLimiter({ now: clock.now, maxKeys: 1_000, windowMs: 60_000 })
	for (let i = 0; i < 300; i++) limiter.check(`idle-${i}`, 5)
	assertEquals(limiter.size(), 300)

	// Nothing has expired yet, so a sweep must not discard live state.
	limiter.sweep()
	assertEquals(limiter.size(), 300)

	clock.advance(60_000 * 2 + 1)
	// A bounded pass reclaims at most `maxSweep` keys, so the sweeper cannot
	// block the single request-serving thread proportionally to map size.
	const removed = limiter.sweep(100)
	assertEquals(removed, 100)
	assertEquals(limiter.size(), 200)
	// Repeated passes converge.
	while (limiter.sweep(100) > 0) { /* drain */ }
	assertEquals(limiter.size(), 0)
})

Deno.test("sweep: resumes across passes instead of rescanning the same prefix", () => {
	const clock = fakeClock()
	const limiter = createRateLimiter({ now: clock.now, maxKeys: 1_000, windowMs: 60_000 })
	for (let i = 0; i < 50; i++) limiter.check(`k-${i}`, 5)
	clock.advance(60_000 * 2 + 1)
	let total = 0
	for (let pass = 0; pass < 10; pass++) total += limiter.sweep(5)
	assertEquals(total, 50)
	assertEquals(limiter.size(), 0)
})

Deno.test("module-level limiter: reset clears state and exposes its cap", () => {
	resetRateLimits()
	assertEquals(rateLimitBucketCount(), 0)
	assert(checkRateLimit("shared-key", 1))
	assertEquals(checkRateLimit("shared-key", 1), false)
	assertEquals(rateLimitBucketCount(), 1)
	resetRateLimits()
	assertEquals(rateLimitBucketCount(), 0)
	// The process-wide limiter must be capped too; an uncapped default is the
	// production configuration that actually ships.
	assert(RATE_LIMIT_MAX_KEYS > 0)
	assert(Number.isSafeInteger(RATE_LIMIT_MAX_KEYS))
})

Deno.test("module-level limiter: enforces the shared cap", () => {
	resetRateLimits()
	try {
		for (let i = 0; i < RATE_LIMIT_MAX_KEYS + 500; i++) checkRateLimit(`k-${i}`, 5)
		assertEquals(rateLimitBucketCount(), RATE_LIMIT_MAX_KEYS)
	} finally {
		resetRateLimits()
	}
})
