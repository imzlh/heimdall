/**
 * In-memory sliding-window rate limiter (per key, fixed 60s window).
 *
 * Three properties matter more than they look:
 *
 * 1. Bounded memory. The bucket map is capped and evicts, because its key space
 *    is chosen by whatever the caller derives from an inbound request. An
 *    uncapped map is a remote-controlled allocator: it grows with request
 *    volume, not with the number of real clients, and its resident size is
 *    bounded only by arrival rate times retention.
 * 2. A clock that only moves forward. Expiry is a time comparison, so reading
 *    wall time directly means an NTP correction changes limiter behaviour. A
 *    backwards step leaves recorded hits in the future, where they never fall
 *    outside the window, and every client at its limit stays denied until wall
 *    time catches up — an outage as long as the step.
 * 3. Bounded work per sweep. The process serves requests on one thread, so a
 *    sweep that walks the whole map blocks request handling for as long as that
 *    takes.
 */

/** Window width. A hit expires exactly `WINDOW_MS` after it was recorded. */
const WINDOW_MS = 60_000

/**
 * Hard ceiling on live buckets for the process-wide limiter.
 *
 * Per-bucket memory is self-limiting (a bucket stops appending once it reaches
 * its limit, so it holds at most `limit` timestamps), which makes the key count
 * the only unbounded dimension. At this cap the worst case is roughly
 * 10k keys x 120 timestamps x 8 bytes ≈ 10 MiB of payload plus container
 * overhead — a fixed cost an operator can reason about, instead of one an
 * attacker sets. Ten thousand simultaneously active source addresses inside a
 * single window is already a very large deployment for this gateway.
 */
export const RATE_LIMIT_MAX_KEYS = 10_000

/**
 * Buckets examined per sweep pass.
 *
 * The sweeper exists to return memory early, not to enforce the bound (the cap
 * does that). Capping the work per pass keeps it off the critical path: a single
 * unbounded pass over a large map blocks the only thread serving requests for
 * as long as the walk takes, turning a maintenance task into a recurring stall.
 */
const DEFAULT_SWEEP_BUDGET = 2_000

/** Interval between sweep passes. */
const SWEEP_INTERVAL_MS = 120_000

/**
 * Idle multiple after which a bucket is reclaimable by the sweeper. A bucket is
 * only worth keeping while it can still deny something, which is one window;
 * two gives a margin so a steady client is not churned in and out.
 */
const SWEEP_RETENTION_MULTIPLE = 2

export interface RateLimiterOptions {
	/**
	 * Time source in milliseconds. Only ever read through a forward-only
	 * wrapper, so a source that jumps cannot corrupt accounting.
	 */
	now?: () => number
	/** Window width in ms. */
	windowMs?: number
	/** Hard cap on live buckets. */
	maxKeys?: number
}

export interface RateLimiter {
	/** True if the call is allowed; false if `key` has exceeded `limit`/window. */
	check(key: string, limit: number): boolean
	/** Reclaim idle buckets, examining at most `maxSweep`. Returns the count removed. */
	sweep(maxSweep?: number): number
	/** Live bucket count. */
	size(): number
	/** Drop all state. */
	reset(): void
}

/**
 * Wrap a possibly-jumping time source so it only ever moves forward.
 *
 * Elapsed time accumulates from positive deltas, so a backwards jump costs at
 * most the observed step and never rewinds recorded history. Freezing at the
 * last-seen reading instead would reproduce the very lockout this avoids: time
 * would stop advancing until the source caught up, holding every limited client
 * denied for the whole duration of the step. `performance.now()` is already
 * monotonic; the wrapper keeps that guarantee from depending on the source, so
 * an injected or platform clock cannot reintroduce the fault.
 */
function forwardOnlyClock(source: () => number): () => number {
	let last = source()
	let elapsed = 0
	return () => {
		const reading = source()
		if (reading > last) elapsed += reading - last
		last = reading
		return elapsed
	}
}

export function createRateLimiter(options: RateLimiterOptions = {}): RateLimiter {
	const windowMs = options.windowMs ?? WINDOW_MS
	const maxKeys = options.maxKeys ?? RATE_LIMIT_MAX_KEYS
	if (!Number.isSafeInteger(maxKeys) || maxKeys < 1) {
		throw new RangeError("rate limiter maxKeys must be a positive integer")
	}
	if (!Number.isFinite(windowMs) || windowMs <= 0) {
		throw new RangeError("rate limiter windowMs must be a positive number")
	}
	const clock = forwardOnlyClock(options.now ?? (() => performance.now()))

	/**
	 * Hit timestamps per key, in insertion order of last access.
	 *
	 * `Map` preserves insertion order, and every access re-inserts, so iteration
	 * order is least-recently-used first. Eviction and sweeping both exploit
	 * that: the front of the map is where idle buckets accumulate.
	 */
	const buckets = new Map<string, number[]>()

	/** Drop timestamps that have aged out of the window. */
	function prune(ts: number[], now: number): void {
		const cutoff = now - windowMs
		// `<=` is what makes the window exactly `windowMs` wide. With `<`, a hit
		// recorded at the cutoff instant survives and the effective window is
		// windowMs + 1, so a configured budget admits marginally fewer calls per
		// minute than it promises.
		let drop = 0
		while (drop < ts.length && ts[drop] <= cutoff) drop++
		if (drop > 0) ts.splice(0, drop)
	}

	/** True when a bucket holds nothing that can still deny a request. */
	function isExpired(ts: number[], now: number): boolean {
		return ts.length === 0 || ts[ts.length - 1] <= now - windowMs
	}

	/**
	 * Make room for one new bucket.
	 *
	 * Buckets that can no longer deny anything are reclaimed first, so live
	 * accounting is preserved while genuinely dead entries absorb the pressure.
	 * Only when none are dead does this fall back to evicting the
	 * least-recently-used bucket. Eviction hands the evicted key a fresh budget,
	 * so preferring dead buckets is what stops key churn from being a way to
	 * reset an active client's counter.
	 */
	function evictOne(now: number): void {
		for (const [key, ts] of buckets) {
			if (isExpired(ts, now)) {
				buckets.delete(key)
				return
			}
		}
		const oldest = buckets.keys().next()
		if (!oldest.done) buckets.delete(oldest.value)
	}

	return {
		check(key, limit) {
			// A non-positive limit disables limiting. Nothing is recorded, so a
			// deployment that never enables limiting never accumulates buckets.
			if (!Number.isFinite(limit) || limit <= 0) return true
			const now = clock()
			let ts = buckets.get(key)
			if (ts === undefined) {
				if (buckets.size >= maxKeys) evictOne(now)
				ts = []
			} else {
				// Re-insert so this key becomes most-recently-used. This happens on
				// denied calls too: a client sitting at its limit must not drift to
				// the front of the map and get evicted into a fresh budget.
				buckets.delete(key)
			}
			buckets.set(key, ts)
			prune(ts, now)
			if (ts.length >= limit) return false
			ts.push(now)
			return true
		},

		sweep(maxSweep = DEFAULT_SWEEP_BUDGET) {
			const now = clock()
			const cutoff = now - windowMs * SWEEP_RETENTION_MULTIPLE
			let examined = 0
			let removed = 0
			// Least-recently-used first, so the reclaimable buckets are the ones
			// reached first and a bounded pass is also a productive one.
			for (const [key, ts] of buckets) {
				if (examined >= maxSweep) break
				examined++
				if (ts.length === 0 || ts[ts.length - 1] <= cutoff) {
					buckets.delete(key)
					removed++
				}
			}
			return removed
		},

		size() {
			return buckets.size
		},

		reset() {
			buckets.clear()
		},
	}
}

/**
 * Process-wide limiter used by the public gateway. Shared so the budget is per
 * client rather than per route handler.
 */
const sharedLimiter = createRateLimiter()

/** Returns true if the call is allowed; false if `key` exceeded `limit`/min. */
export function checkRateLimit(key: string, limit: number): boolean {
	return sharedLimiter.check(key, limit)
}

/** Live bucket count for the shared limiter. Used by tests and diagnostics. */
export function rateLimitBucketCount(): number {
	return sharedLimiter.size()
}

let sweeper: ReturnType<typeof setInterval> | undefined

/** Start the idle-key sweeper. Returns a stop function. Safe to call once. */
export function startRateLimitSweeper(): () => void {
	if (sweeper !== undefined) return stopRateLimitSweeper
	sweeper = setInterval(() => {
		sharedLimiter.sweep()
	}, SWEEP_INTERVAL_MS)
	return stopRateLimitSweeper
}

export function stopRateLimitSweeper(): void {
	if (sweeper !== undefined) {
		clearInterval(sweeper)
		sweeper = undefined
	}
}

/** For tests. */
export function resetRateLimits(): void {
	sharedLimiter.reset()
}
