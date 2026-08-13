import { HEALTH_UPDATE_TIMEOUT_MS } from "../config/constants.ts"
import { log } from "../util/log.ts"

/**
 * The bounded sink every upstream health transition is written through.
 *
 * Owns the concurrency and total-pending caps, the rate-limited drop warning,
 * and the two ways a caller hands a write over: awaited under a deadline
 * (`bestEffortHealthUpdate`) or handed off entirely
 * (`fireAndForgetHealthUpdate`). It decides nothing about health itself —
 * `router/health.ts` owns the state machine and `forward.ts` owns which
 * transition each attempt outcome deserves. All this module guarantees is that a
 * stalled control plane can neither delay nor fail a client response.
 */

const HEALTH_ACTION_CONCURRENCY = 4
/** Includes running actions, so stalled KV calls retain only bounded state. */
const MAX_PENDING_HEALTH_ACTIONS = 64
const HEALTH_DROP_LOG_INTERVAL_MS = 30_000

interface PendingHealthAction {
	action: () => Promise<unknown>
	resolve: () => void
	reject: (reason: unknown) => void
}

export interface BestEffortHealthSink {
	enqueue(action: () => Promise<unknown>): Promise<void>
	snapshot(): { active: number; queued: number; dropped: number }
}

/**
 * Run health actions behind fixed concurrency and total-pending limits. A KV
 * call that never settles permanently occupies one worker, but cannot cause
 * later requests to create an unbounded number of additional calls/promises.
 */
export function createBestEffortHealthSink(
	options: {
		concurrency?: number
		maxPending?: number
		onDrop?: (state: { active: number; queued: number; dropped: number }) => void
	} = {},
): BestEffortHealthSink {
	const requestedConcurrency = options.concurrency ?? HEALTH_ACTION_CONCURRENCY
	const requestedMaxPending = options.maxPending ?? MAX_PENDING_HEALTH_ACTIONS
	if (!Number.isSafeInteger(requestedConcurrency) || requestedConcurrency < 1) {
		throw new RangeError("health sink concurrency must be a positive integer")
	}
	if (!Number.isSafeInteger(requestedMaxPending) || requestedMaxPending < 1) {
		throw new RangeError("health sink pending limit must be a positive integer")
	}
	const concurrency = requestedConcurrency
	const maxPending = Math.max(
		concurrency,
		requestedMaxPending,
	)
	const queue: PendingHealthAction[] = []
	let active = 0
	let dropped = 0

	const snapshot = () => ({ active, queued: queue.length, dropped })
	const drain = (): void => {
		while (active < concurrency && queue.length > 0) {
			const job = queue.shift()!
			active++
			void (async () => {
				try {
					await job.action()
					job.resolve()
				} catch (err) {
					job.reject(err)
				} finally {
					active--
					drain()
				}
			})()
		}
	}

	return {
		enqueue(action) {
			if (active + queue.length >= maxPending) {
				dropped++
				try {
					options.onDrop?.(snapshot())
				} catch {
					// Observability must not make the data path fail.
				}
				return Promise.resolve()
			}
			return new Promise<void>((resolve, reject) => {
				queue.push({ action, resolve, reject })
				drain()
			})
		},
		snapshot,
	}
}

let nextHealthDropLogAt = 0
const healthActionSink = createBestEffortHealthSink({
	onDrop: (state) => {
		const now = Date.now()
		if (now < nextHealthDropLogAt) return
		nextHealthDropLogAt = now + HEALTH_DROP_LOG_INTERVAL_MS
		log.warn("upstream health update dropped because the queue is full", state)
	},
})

/**
 * Health is control-plane telemetry. A KV outage must not turn an upstream
 * response into a gateway error or stop us from trying the next channel.
 * Await the bounded sink so healthy writes normally land before returning, but
 * swallow persistence failures and leave the data-plane outcome authoritative.
 *
 * Failure transitions use this: the next candidate's selection should see the
 * penalty, so a bounded wait is worth it. Success transitions instead use
 * `fireAndForgetHealthUpdate` — nothing in the remainder of the request depends
 * on them, so they must not sit in a client's latency tail.
 */
export async function bestEffortHealthUpdate(
	action: () => Promise<unknown>,
	context: Record<string, unknown>,
	timeoutMs = HEALTH_UPDATE_TIMEOUT_MS,
): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined
	let timedOut = false
	try {
		// Attach the rejection handler before racing the deadline. The sink action
		// can reject after its caller has timed out, and must not become an unhandled
		// rejection in that case.
		const completion = healthActionSink.enqueue(action).catch((err) => {
			log.warn("upstream health update failed", { ...context, error: String(err) })
		})
		await Promise.race([
			completion,
			new Promise<void>((resolve) => {
				timer = setTimeout(() => {
					timedOut = true
					resolve()
				}, timeoutMs)
			}),
		])
		if (timedOut) {
			log.warn("upstream health update timed out", {
				...context,
				timeoutMs,
			})
		}
	} finally {
		if (timer) clearTimeout(timer)
	}
}

/**
 * Enqueue a health write without holding the response.
 *
 * `bestEffortHealthUpdate` bounds a stalled write at `HEALTH_UPDATE_TIMEOUT_MS`,
 * but that bound is still paid on the way out: when the control plane slows
 * down, EVERY successful response grows a tail of up to a second for data the
 * client never observes. "Best effort" is taken literally here — the write is
 * handed to the bounded sink and the data plane moves on. The sink keeps
 * concurrency and total pending work capped, and the rejection handler is
 * attached immediately so a KV failure cannot surface as an unhandled rejection.
 */
export function fireAndForgetHealthUpdate(
	action: () => Promise<unknown>,
	context: Record<string, unknown>,
): void {
	void healthActionSink.enqueue(action).catch((err) => {
		log.warn("upstream health update failed", { ...context, error: String(err) })
	})
}

/**
 * Test-only: wait until the shared health sink is idle.
 *
 * Success-path health writes are fire-and-forget, so a test that asserts the
 * persisted state (or closes its KV) must first wait for the write to land.
 * This is a deadline-based wait, not a relaxed assertion: the health protocol
 * and granularity are still asserted exactly.
 */
export async function drainHealthSinkForTesting(timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		const { active, queued } = healthActionSink.snapshot()
		if (active === 0 && queued === 0) return
		await new Promise((resolve) => setTimeout(resolve, 5))
	}
}

/**
 * Sleep, resolving early and reporting it if the client goes away.
 *
 * Returns whether the full delay elapsed. A held request must stay cancellable:
 * waiting out a rate limit occupies a connection for seconds, and a caller that
 * hangs up in the meantime should not be kept for the remainder of it.
 */
export function waitUnlessAborted(ms: number, signal?: AbortSignal): Promise<boolean> {
	if (signal?.aborted) return Promise.resolve(false)
	return new Promise<boolean>((resolve) => {
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort)
			resolve(true)
		}, ms)
		function onAbort() {
			clearTimeout(timer)
			resolve(false)
		}
		signal?.addEventListener("abort", onAbort, { once: true })
	})
}
