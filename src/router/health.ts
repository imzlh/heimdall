import type { Channel } from "../types/channel.ts"
import type { ChannelHealth, HealthStatus } from "../types/stats.ts"
import {
	MAX_BACKOFF_MS,
	NETWORK_ERROR_MS,
	RATE_LIMIT_COOLDOWN_MS,
	SERVICE_UNAVAILABLE_MS,
} from "../config/constants.ts"
import { getOrInitHealth, setHealth } from "../store/channels.ts"

/**
 * Channel health state machine.
 *
 * Design goals (fixing legacy bugs):
 *   - `uncertain` and `dead` channels are ALWAYS probe-eligible (legacy left
 *     them stuck forever — see `router/probe.ts`). This module only owns the
 *     transitions; eligibility is computed from status, never from a separate
 *     and easily-desynced flag.
 *   - Cooldown expiry is computed purely (`promoteExpired`) and is NEVER
 *     persisted from the hot selection path (no write-on-read).
 */

export type FailureKind =
	| "rate_limit"
	| "unavailable"
	| "network"
	| "auth"
	| "client"
	| "server"

export interface FailureInfo {
	/** Upstream HTTP status, when there was a response. */
	status?: number
	/** Honor an upstream `Retry-After`, in ms, when present. */
	retryAfterMs?: number
	/** Human-readable error for the admin UI. */
	error?: string
}

/** Consecutive failures after which a channel is escalated to `dead`. */
export const DEAD_ESCALATION_THRESHOLD = 8

/** Classify an upstream failure into a cooldown kind + whether it is fatal. */
export function classifyFailure(
	info: FailureInfo,
	treat401AsCooldown: boolean,
): { kind: FailureKind; dead: boolean } {
	const s = info.status
	if (s === 429) return { kind: "rate_limit", dead: false }
	if (s === 401 || s === 403) {
		// An auth failure is normally a bad key (persistent) -> dead. Some upstreams
		// misuse 401 for transient throttling; `treat401AsCooldown` opts into that.
		return { kind: "auth", dead: !treat401AsCooldown }
	}
	if (s === 503) return { kind: "unavailable", dead: false }
	if (s !== undefined && s >= 500) return { kind: "server", dead: false }
	if (s !== undefined && s >= 400) return { kind: "client", dead: false }
	return { kind: "network", dead: false }
}

function baseCooldownMs(kind: FailureKind): number {
	switch (kind) {
		case "rate_limit":
		case "auth":
			return RATE_LIMIT_COOLDOWN_MS
		case "unavailable":
		case "server":
			return SERVICE_UNAVAILABLE_MS
		case "network":
		case "client":
			return NETWORK_ERROR_MS
	}
}

/** Exponential backoff: base * 2^(failures-1), capped at MAX_BACKOFF_MS. */
export function backoffMs(base: number, failures: number): number {
	const exp = base * 2 ** Math.max(0, failures - 1)
	return Math.min(exp, MAX_BACKOFF_MS)
}

/** Selection ordering: lower is preferred. `dead` is not selectable at all. */
export function selectionTier(status: HealthStatus): number {
	switch (status) {
		case "available":
			return 0
		case "uncertain":
			return 1
		case "cooldown":
			return 2
		case "dead":
			return 3
	}
}

/**
 * Pure cooldown-expiry promotion. A cooldown whose deadline has passed becomes
 * `uncertain` (recovered-but-unconfirmed). Callers use this for in-memory
 * decisions; the probe loop persists the confirmed result.
 */
export function promoteExpired(health: ChannelHealth, now = Date.now()): ChannelHealth {
	if (health.status === "cooldown" && (health.cooldownUntil ?? 0) <= now) {
		return { ...health, status: "uncertain", cooldownUntil: undefined }
	}
	return health
}

/** Is this (already promoted) health record eligible for live selection? */
export function isSelectable(health: ChannelHealth, now = Date.now()): boolean {
	const h = promoteExpired(health, now)
	return h.status === "available" || h.status === "uncertain"
}

/** Is this channel eligible for a recovery probe right now? */
export function isProbeEligible(health: ChannelHealth, now = Date.now()): boolean {
	if (health.status === "uncertain" || health.status === "dead") return true
	if (health.status === "cooldown" && (health.cooldownUntil ?? 0) <= now) return true
	return false
}

// ---------------------------------------------------------------------------
// Persisted transitions
// ---------------------------------------------------------------------------

interface TransitionOpts {
	/** Mark this as the result of a probe (updates `lastProbeAt`). */
	probe?: boolean
}

export async function recordSuccess(
	id: string,
	opts: TransitionOpts = {},
): Promise<ChannelHealth> {
	const prior = await getOrInitHealth(id)
	const now = Date.now()
	const next: ChannelHealth = {
		...prior,
		status: "available",
		consecutiveFailures: 0,
		cooldownUntil: undefined,
		lastSuccessAt: now,
		lastError: undefined,
		lastProbeAt: opts.probe ? now : prior.lastProbeAt,
	}
	await setHealth(next)
	return next
}

export async function recordFailure(
	channel: Channel,
	info: FailureInfo,
	opts: TransitionOpts = {},
): Promise<ChannelHealth> {
	const prior = await getOrInitHealth(channel.id)
	const now = Date.now()
	const failures = prior.consecutiveFailures + 1
	const { kind, dead } = classifyFailure(info, channel.treat401AsCooldown === true)

	let status: HealthStatus
	let cooldownUntil: number | undefined
	if (dead || failures >= DEAD_ESCALATION_THRESHOLD) {
		status = "dead"
		cooldownUntil = undefined
	} else {
		status = "cooldown"
		const fixed = channel.cooldownMs !== undefined && channel.cooldownMs >= 0
			? channel.cooldownMs
			: undefined
		const ms = info.retryAfterMs ??
			(fixed !== undefined ? fixed : backoffMs(baseCooldownMs(kind), failures))
		cooldownUntil = now + ms
	}

	const next: ChannelHealth = {
		...prior,
		status,
		consecutiveFailures: failures,
		cooldownUntil,
		lastFailureAt: now,
		lastError: info.error ?? (info.status !== undefined ? `HTTP ${info.status}` : "network error"),
		lastProbeAt: opts.probe ? now : prior.lastProbeAt,
	}
	await setHealth(next)
	return next
}
