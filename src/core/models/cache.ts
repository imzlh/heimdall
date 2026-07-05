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
	private inflight: Promise<T> | null = null

	constructor(
		private readonly loader: () => Promise<T>,
		private readonly ttlMs: number,
	) {}

	async get(): Promise<T> {
		if (this.value !== undefined && Date.now() - this.fetchedAt < this.ttlMs) {
			return this.value
		}
		if (this.inflight) return this.inflight
		this.inflight = (async () => {
			try {
				const next = await this.loader()
				this.value = next
				this.fetchedAt = Date.now()
				return next
			} catch (err) {
				if (this.value !== undefined) return this.value // serve stale on failure
				throw err
			} finally {
				this.inflight = null
			}
		})()
		return this.inflight
	}

	/** Last cached value without triggering a refresh (may be stale/undefined). */
	peek(): T | undefined {
		return this.value
	}

	invalidate(): void {
		this.value = undefined
		this.fetchedAt = 0
		this.inflight = null
	}
}
