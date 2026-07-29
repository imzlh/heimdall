import { READINESS_TIMEOUT_MS } from "../config/constants.ts"
import { listChannels } from "../store/channels.ts"
import { createBoundedFlight } from "../util/bounded-flight.ts"
import { log, summarizeError } from "../util/log.ts"

type KvReadiness = "ok" | "timeout" | "unavailable"

/** Operator-facing severity. Coarse enough to be safe on an open endpoint. */
export type ReadinessState = "ok" | "degraded" | "unready"

/**
 * Why the gateway is not fully serving. A classification, never an upstream or
 * store error string: `/ready` is unauthenticated, so the payload must not
 * describe internals (paths, driver messages, inventory).
 */
export type ReadinessReason =
	| "ok"
	| "no_channels_configured"
	| "no_enabled_channels"
	| "store_timeout"
	| "store_unavailable"

const REASON_SUMMARY: Record<ReadinessReason, string> = {
	ok: "control-plane store reachable and at least one channel is enabled",
	no_channels_configured: "control-plane store reachable but no channels are configured",
	no_enabled_channels: "control-plane store reachable but every configured channel is disabled",
	store_timeout: "control-plane store did not respond within the readiness deadline",
	store_unavailable: "control-plane store could not be read",
}

export interface ReadinessBody {
	/**
	 * Orchestrator gate. Tracks only what restarting/removing this instance can
	 * fix — i.e. store health. An empty or fully-disabled channel inventory is a
	 * configuration fact, so it reports `degraded` while staying `ready`:
	 * flapping the gate on config would evict healthy instances pointlessly.
	 */
	status: "ready" | "not_ready"
	state: ReadinessState
	reason: ReadinessReason
	summary: string
	dependencies: { kv: KvReadiness }
	/** Inventory counts. Only present for authenticated callers. */
	channels?: { configured: number; enabled: number }
	latencyMs: number
	timeoutMs: number
	ts: number
}

export interface ReadinessResult {
	httpStatus: 200 | 503
	body: ReadinessBody
}

export interface ReadinessFailureEvent {
	reason: ReadinessReason
	latencyMs: number
	timeoutMs: number
	error: unknown
}

export interface ReadinessOptions {
	timeoutMs?: number
	loadChannels?: () => Promise<ReadonlyArray<{ enabled: boolean }>>
	now?: () => number
	/**
	 * Include channel inventory counts. Callers on authenticated routes only:
	 * inventory size is useful reconnaissance for an unauthenticated prober.
	 */
	includeInventory?: boolean
	/** Override dependency-failure reporting (tests). */
	report?: (event: ReadinessFailureEvent) => void
}

/** Build a bounded channel reader for readiness checks and tests. */
export function createReadinessChannelReader(
	loadChannels: () => Promise<ReadonlyArray<{ enabled: boolean }>>,
	maxAgeMs = READINESS_TIMEOUT_MS,
	now: () => number = Date.now,
): () => Promise<ReadonlyArray<{ enabled: boolean }>> {
	return createBoundedFlight(loadChannels, maxAgeMs, now)
}

// The default KV list iterator is not cancellable. Keep its generations shared
// across concurrent /ready requests rather than creating one per health check.
const readReadinessChannels = createReadinessChannelReader(listChannels)

class ReadinessTimeoutError extends Error {
	constructor() {
		super("readiness check timed out")
		this.name = "ReadinessTimeoutError"
	}
}

/**
 * `/ready` is unauthenticated and typically polled every few seconds. Log the
 * underlying store failure (operators need it) but throttle it so a probe loop
 * cannot be used to flood the console.
 */
const FAILURE_LOG_INTERVAL_MS = 30_000
let nextFailureLogAt = 0
let suppressedFailures = 0

function reportFailure(event: ReadinessFailureEvent): void {
	const now = Date.now()
	if (now < nextFailureLogAt) {
		suppressedFailures++
		return
	}
	nextFailureLogAt = now + FAILURE_LOG_INTERVAL_MS
	log.error("readiness check failed", {
		reason: event.reason,
		latencyMs: event.latencyMs,
		timeoutMs: event.timeoutMs,
		suppressed: suppressedFailures,
		error: summarizeError(event.error),
	})
	suppressedFailures = 0
}

/** Reset the failure-log throttle. Test seam. */
export function resetReadinessFailureLogThrottle(): void {
	nextFailureLogAt = 0
	suppressedFailures = 0
}

/**
 * Verify that the control-plane store can enumerate channel inventory within
 * a fixed deadline. This is deliberately not a live upstream probe: channel
 * reachability is asynchronous health state and must not make orchestrator
 * probes fan out to third parties.
 */
export async function checkReadiness(options: ReadinessOptions = {}): Promise<ReadinessResult> {
	const timeoutMs = options.timeoutMs ?? READINESS_TIMEOUT_MS
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		throw new RangeError("readiness timeout must be positive")
	}
	const loadChannels = options.loadChannels ?? readReadinessChannels
	const now = options.now ?? Date.now
	const report = options.report ?? reportFailure
	const started = now()
	let timer: ReturnType<typeof setTimeout> | undefined

	try {
		const channels = await Promise.race([
			loadChannels(),
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new ReadinessTimeoutError()), timeoutMs)
			}),
		])
		const configured = channels.length
		const enabled = channels.filter((channel) => channel.enabled).length
		const reason: ReadinessReason = enabled > 0
			? "ok"
			: configured === 0
			? "no_channels_configured"
			: "no_enabled_channels"
		return {
			httpStatus: 200,
			body: {
				status: "ready",
				state: reason === "ok" ? "ok" : "degraded",
				reason,
				summary: REASON_SUMMARY[reason],
				dependencies: { kv: "ok" },
				...(options.includeInventory ? { channels: { configured, enabled } } : {}),
				latencyMs: Math.max(0, now() - started),
				timeoutMs,
				ts: now(),
			},
		}
	} catch (error) {
		const timedOut = error instanceof ReadinessTimeoutError
		const reason: ReadinessReason = timedOut ? "store_timeout" : "store_unavailable"
		const latencyMs = Math.max(0, now() - started)
		// The store's own error text can carry filesystem paths or connection
		// strings. It goes to the log, never to the response body.
		report({ reason, latencyMs, timeoutMs, error })
		return {
			httpStatus: 503,
			body: {
				status: "not_ready",
				state: "unready",
				reason,
				summary: REASON_SUMMARY[reason],
				dependencies: { kv: timedOut ? "timeout" : "unavailable" },
				latencyMs,
				timeoutMs,
				ts: now(),
			},
		}
	} finally {
		if (timer) clearTimeout(timer)
	}
}
