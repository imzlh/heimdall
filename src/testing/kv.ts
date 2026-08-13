/**
 * In-memory KV setup for unit tests.
 *
 * Every store-backed test needs the same three things: a throwaway
 * `Deno.openKv(":memory:")`, that instance installed via `setKvForTesting`, and
 * a `finally` that closes it. Hand-rolling those made the teardown half
 * optional, and the half that kept getting forgotten is the one that costs other
 * tests: the gateway's health and stats writes are deliberately
 * fire-and-forget, so a test that closes its store while a write is still queued
 * leaves a `BadResource` failure behind — attributed to whichever test happens
 * to run next, not to the one that dropped it.
 *
 * Library code only: nothing here registers a `Deno.test`, because
 * `deno task test` runs over `src` and would otherwise execute this module as a
 * suite of its own.
 */
import { setKvForTesting } from "../store/kv.ts"
import { clearRecentRequests } from "../services/logger.ts"
import { drainHealthSinkForTesting } from "../proxy/forward.ts"
import { drainStatsSinkForTesting } from "../proxy/stats-hooks.ts"

/**
 * Wait until nothing is left in the background health and stats paths.
 *
 * Both drains are no-ops when their sinks are idle, so this is safe to call from
 * a test that never touched either one. It must run while the KV that receives
 * those writes is still open: the stats drain flushes the store-level increment
 * buffer through that very connection, so draining after `close()` converts
 * queued work into the `BadResource` error the drain exists to prevent.
 *
 * Exported for the mid-test case as well — a test asserting on persisted health
 * has to wait for the fire-and-forget write before reading it back, exactly as
 * `forward.failover.test.ts` does before checking `getHealth`.
 */
export async function settleBackgroundWrites(): Promise<void> {
	await drainHealthSinkForTesting()
	await drainStatsSinkForTesting()
}

/**
 * Run `fn` against a fresh in-memory KV, then drain and close it.
 *
 * The KV is installed as the process-wide store before `fn` runs, so production
 * code reached from the body sees it through `getKv()` with no injection point of
 * its own. The recent-request ring buffer is cleared for the same reason the
 * store is fresh: it is module-global, and a leftover entry from an earlier test
 * is indistinguishable from one this test produced.
 *
 * Teardown ordering is the point of this helper. Draining happens before the
 * close, and the close happens even if a drain fails, so a test can neither leak
 * the handle nor be blamed for a write another test queued. A drain failure is
 * reported — a stat that never landed is a real defect — but never in place of
 * the assertion failure that caused it, which would hide the actual reason the
 * test went red.
 */
export async function withFreshKv<T>(fn: (kv: Deno.Kv) => T | Promise<T>): Promise<T> {
	const kv = await Deno.openKv(":memory:")
	setKvForTesting(kv)
	clearRecentRequests()
	// The result is held rather than returned from inside the `try`, so the drain
	// failure below can still be raised after cleanup has run. Nothing throws from
	// the `finally` itself: control flow out of a `finally` discards whatever the
	// body was already throwing, which is precisely the assertion failure a reader
	// needs to see.
	let result: T
	let drainError: unknown
	try {
		result = await fn(kv)
	} finally {
		try {
			await settleBackgroundWrites()
		} catch (err) {
			drainError = err
		}
		kv.close()
	}
	// Only reached when the body returned normally, so a queued write that never
	// landed is reported instead of being swallowed.
	if (drainError !== undefined) throw drainError
	return result
}
