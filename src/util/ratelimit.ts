/**
 * In-memory sliding-window rate limiter (per key, fixed 60s window).
 *
 * Ported from the legacy implementation but de-duplicated into a single util.
 * A background sweep purges idle keys so the map can't grow unbounded.
 */

const WINDOW_MS = 60_000
const buckets = new Map<string, number[]>()

/** Returns true if the call is allowed; false if `key` exceeded `limit`/min. */
export function checkRateLimit(key: string, limit: number): boolean {
	if (limit <= 0) return true
	const now = Date.now()
	const cutoff = now - WINDOW_MS
	let ts = buckets.get(key)
	if (!ts) {
		ts = []
		buckets.set(key, ts)
	}
	while (ts.length > 0 && ts[0] < cutoff) ts.shift()
	if (ts.length >= limit) return false
	ts.push(now)
	return true
}

let sweeper: ReturnType<typeof setInterval> | undefined

/** Start the idle-key sweeper. Returns a stop function. Safe to call once. */
export function startRateLimitSweeper(): () => void {
	if (sweeper !== undefined) return stopRateLimitSweeper
	sweeper = setInterval(() => {
		const cutoff = Date.now() - WINDOW_MS * 2
		for (const [key, ts] of buckets) {
			while (ts.length > 0 && ts[0] < cutoff) ts.shift()
			if (ts.length === 0) buckets.delete(key)
		}
	}, 120_000)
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
	buckets.clear()
}
