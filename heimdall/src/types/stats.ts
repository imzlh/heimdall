/**
 * Health and statistics types.
 *
 * Health is modeled as an explicit state machine so transitions are auditable
 * and there are no "dead" states that never recover (a legacy bug).
 */

/**
 * Runtime health of a channel.
 * - `available`:  ready to serve.
 * - `cooldown`:   temporarily benched until `cooldownUntil`; auto-probed after.
 * - `uncertain`:  recovered from cooldown but not yet confirmed; MUST be
 *                 eligible for probing (legacy bug: uncertain was never probed).
 * - `dead`:       persistently failing; still probed, but at the back of the
 *                 queue and never auto-selected until a probe succeeds.
 */
export type HealthStatus = "available" | "cooldown" | "uncertain" | "dead"

export interface ChannelHealth {
	channelId: string
	status: HealthStatus
	/** Epoch ms until which the channel stays in cooldown (when applicable). */
	cooldownUntil?: number
	/** Consecutive failure count, used for exponential backoff. */
	consecutiveFailures: number
	/** Last probe/usage outcome timestamps for observability. */
	lastSuccessAt?: number
	lastFailureAt?: number
	lastProbeAt?: number
	/** Human-readable last error, for the admin UI. */
	lastError?: string
}

/** Aggregated counters for a single bucket (a day, or a day+model). */
export interface StatsCounters {
	requests: number
	successes: number
	failures: number
	promptTokens: number
	completionTokens: number
	totalTokens: number
}

export function emptyCounters(): StatsCounters {
	return {
		requests: 0,
		successes: 0,
		failures: 0,
		promptTokens: 0,
		completionTokens: 0,
		totalTokens: 0,
	}
}

/** Token usage extracted from an upstream response. */
export interface Usage {
	promptTokens: number
	completionTokens: number
	totalTokens: number
}

export function emptyUsage(): Usage {
	return { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
}
