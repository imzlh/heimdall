/**
 * A tiny single-flight TTL cache.
 *
 * Used for derived, expensive-to-recompute values (currently the aggregated
 * model catalog). Guarantees:
 *   - at most one in-flight refresh at a time (concurrent callers share it);
 *   - on refresh failure, a previously cached value is served stale rather than
 *     throwing (availability over freshness);
 *   - `invalidate()` forces the next `get()` to recompute.
 */
export class TtlCache<T> {
	private value: T | undefined
	private fetchedAt = 0
	private inflight:
		| { promise: Promise<T>; token: object; startedAt: number; generation: number }
		| null = null
	private readonly activeFlights = new Set<object>()
	private generation = 0

	constructor(
		private readonly loader: () => Promise<T>,
		private readonly ttlMs: number,
		private readonly maxInflightAgeMs = ttlMs,
		private readonly now: () => number = Date.now,
	) {
		if (!Number.isFinite(ttlMs) || ttlMs < 0) {
			throw new RangeError("cache TTL must be non-negative")
		}
		if (!Number.isFinite(maxInflightAgeMs) || maxInflightAgeMs <= 0) {
			throw new RangeError("cache in-flight max age must be positive")
		}
	}

	async get(): Promise<T> {
		const now = this.now()
		if (this.value !== undefined && now - this.fetchedAt < this.ttlMs) {
			return this.value
		}
		if (
			this.inflight && this.inflight.generation === this.generation &&
			now - this.inflight.startedAt < this.maxInflightAgeMs
		) return this.inflight.promise
		// The loader itself may not accept cancellation. Keep one stale generation
		// plus one recovery generation, matching the routing snapshot bound.
		if (this.inflight && this.activeFlights.size >= 2) return this.inflight.promise
		const generation = this.generation
		const token = {}
		const pending = (async () => {
			try {
				const next = await this.loader()
				if (this.generation === generation && this.inflight?.token === token) {
					this.value = next
					this.fetchedAt = this.now()
				}
				return next
			} catch (err) {
				if (this.value !== undefined) return this.value // serve stale on failure
				throw err
			} finally {
				this.activeFlights.delete(token)
				if (this.inflight?.token === token) {
					this.inflight = null
				}
			}
		})()
		this.activeFlights.add(token)
		this.inflight = { promise: pending, token, startedAt: now, generation }
		return pending
	}

	/** Last cached value without triggering a refresh (may be stale/undefined). */
	peek(): T | undefined {
		return this.value
	}

	invalidate(): void {
		this.generation++
		this.value = undefined
		this.fetchedAt = 0
	}
}
