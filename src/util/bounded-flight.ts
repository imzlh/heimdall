/**
 * Share an async read while it is healthy, while bounding the number of
 * generations that can remain alive when the underlying operation cannot be
 * cancelled (for example, a Deno KV list iterator).
 *
 * The returned function does not cache completed values. A generation is
 * replaced once its lease expires, but at most `maxActiveGenerations` loads
 * may remain unresolved at once. This gives callers a recovery opportunity
 * without allowing a permanently stalled dependency to grow work linearly
 * with request rate.
 */
export function createBoundedFlight<T>(
	load: () => Promise<T>,
	maxAgeMs: number,
	now: () => number = Date.now,
	maxActiveGenerations = 2,
): () => Promise<T> {
	if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) {
		throw new RangeError("bounded flight max age must be positive")
	}
	if (!Number.isSafeInteger(maxActiveGenerations) || maxActiveGenerations < 1) {
		throw new RangeError("bounded flight generation limit must be a positive integer")
	}

	type Flight = { startedAt: number; promise: Promise<T> }
	let current: Flight | null = null
	const active = new Set<Flight>()

	return () => {
		const startedAt = now()
		if (current && startedAt - current.startedAt < maxAgeMs) return current.promise
		// An operation which ignores cancellation remains active after its caller
		// deadline. Keep one stale generation plus bounded recovery attempts.
		if (current && active.size >= maxActiveGenerations) return current.promise

		const flight = {} as Flight
		flight.startedAt = startedAt
		flight.promise = Promise.resolve()
			.then(load)
			.finally(() => {
				active.delete(flight)
				if (current === flight) current = null
			})
		active.add(flight)
		current = flight
		return flight.promise
	}
}
