import type { Channel } from "../types/channel.ts"
import type { ChannelHealth, HealthStatus, RateLimitSnapshot } from "../types/stats.ts"
import type { WireProtocol } from "../types/protocol.ts"
import {
	COOLDOWN_JITTER_RATIO,
	DEAD_RECOVERY_MS,
	MAX_BACKOFF_MS,
	NETWORK_ERROR_MS,
	PROBE_INTERVAL_MS,
	RATE_LIMIT_COOLDOWN_MS,
	SERVICE_UNAVAILABLE_MS,
} from "../config/constants.ts"
import { getKv, KV_KEYS } from "../store/kv.ts"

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
 *   - No status is terminal. `dead` is the longest bench available, not a
 *     grave: it decays back to `uncertain` after `DEAD_RECOVERY_MS`, and only
 *     data-plane failures can put a channel there in the first place. The admin
 *     redemption action can reset health immediately, but every state must also
 *     remain recoverable without human help.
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
	/** Sanitized quota metadata observed on the failed response. */
	rateLimit?: RateLimitSnapshot
	/**
	 * The upstream returned an auth-shaped status but declared a quota problem in
	 * the body. Some gateways report an exhausted shared pool as 403 rather than
	 * 429, and a refill an hour away is not a bad credential.
	 */
	quotaExhausted?: boolean
}

/** Consecutive failures after which a channel is escalated to `dead`. */
export const DEAD_ESCALATION_THRESHOLD = 8

/**
 * Consecutive persistent-class (auth) failures required to escalate to `dead`.
 *
 * A bad key really is persistent, so failing fast is deliberate — waiting for
 * `DEAD_ESCALATION_THRESHOLD` would keep feeding doomed traffic to a channel
 * that cannot answer. But a *single* 401 is not proof of a bad key: a key
 * rotation observed mid-flight, a relay that 401s one unusual request shape, or
 * an upstream briefly returning 401 instead of 429 all produce exactly one.
 * Requiring a second consecutive auth failure keeps the fast-fail (two strikes
 * instead of eight) while making a one-off blip cost a cooldown rather than the
 * channel's place in the pool.
 */
export const AUTH_DEAD_THRESHOLD = 2

/**
 * Floor for any computed cooldown produced by a failure transition.
 *
 * A cooldown that expires at (or before) the instant it is written is not a
 * cooldown: `promoteExpired` immediately turns it into `uncertain`, so the
 * channel that just failed is back in rotation on the very next selection. That
 * turns a hard-failing upstream into a hot retry loop. Computed cooldowns
 * therefore use this floor. An explicit channel-level `cooldownMs: 0` is the
 * operator-controlled exception: it keeps the channel selectable immediately.
 */
export const MIN_COOLDOWN_MS = 1_000

/**
 * Classify an upstream failure into a cooldown kind + whether it is
 * persistent-class evidence.
 *
 * `dead` here means "this failure kind indicates a persistent fault", not "kill
 * the channel now": the caller still requires `AUTH_DEAD_THRESHOLD` consecutive
 * occurrences before escalating, so one transient auth blip cannot bench a
 * channel indefinitely.
 */
export function classifyFailure(
	info: FailureInfo,
	treat401AsCooldown: boolean,
): { kind: FailureKind; dead: boolean } {
	const s = info.status
	if (s === 429) return { kind: "rate_limit", dead: false }
	if (s === 402) {
		// Payment Required is about the gateway operator's upstream account, never
		// the end client's request. Only an explicit quota code is temporary; card,
		// subscription, and other billing failures need the persistent-fault path.
		return info.quotaExhausted ? { kind: "rate_limit", dead: false } : { kind: "auth", dead: true }
	}
	if (s === 407) {
		// Proxy authentication is channel transport configuration. The public
		// client cannot repair it and the `treat401AsCooldown` compatibility escape
		// hatch must not keep a broken proxy credential in hot rotation.
		return { kind: "auth", dead: true }
	}
	if (s === 421) return { kind: "network", dead: false }
	if (s === 401 || s === 403) {
		// An upstream that answers with an auth status but declares a quota problem
		// in its body is rate limited, not misconfigured. Shared free pools do this:
		// a 403 whose `error.type` is `rate_limit_error`, carrying a `Retry-After`
		// naming the reset. Reading it as a bad credential benches a working channel
		// for a condition that clears on its own, and throws away the provider's own
		// instruction about when to retry.
		if (info.quotaExhausted) return { kind: "rate_limit", dead: false }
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

/**
 * Apply ± `COOLDOWN_JITTER_RATIO` random jitter around `ms` so channels sharing
 * an upstream do not cool down and recover in lockstep (thundering herd). Only
 * used for computed backoff, never for an authoritative Retry-After or an
 * operator-configured fixed cooldown. `rng` is injectable for deterministic
 * tests.
 */
export function jitteredMs(ms: number, rng: () => number = Math.random): number {
	if (!(ms > 0) || COOLDOWN_JITTER_RATIO <= 0) return ms
	const delta = ms * COOLDOWN_JITTER_RATIO * (rng() * 2 - 1)
	return Math.max(0, Math.round(ms + delta))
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
 * Pure expiry promotion. A cooldown whose deadline has passed becomes
 * `uncertain` (recovered-but-unconfirmed), and so does a `dead` channel that has
 * been benched for `DEAD_RECOVERY_MS`. Callers use this for in-memory decisions;
 * the probe loop persists the confirmed result.
 *
 * The `dead` decay is what makes `dead` recoverable at all. `consecutiveFailures`
 * decays only on success, and a `dead` channel is excluded from live selection,
 * so it can never earn that success from traffic — leaving a probe success as the
 * sole exit. When probes cannot succeed (a stalled or probe-hostile upstream, or
 * simply a probe budget tighter than the upstream's real latency) that exit does
 * not exist and the channel is gone until someone deletes and recreates it.
 * Decaying to `uncertain` returns it to the back of the selection order, where a
 * single real request can either restore it or re-bench it on the evidence of
 * actual traffic.
 *
 * `lastFailureAt` is the anchor, so a channel that keeps failing keeps getting
 * re-benched for another full window instead of flapping back every interval. A
 * record with no `lastFailureAt` has no measurable bench time and stays `dead`.
 */
export function promoteExpired(health: ChannelHealth, now = Date.now()): ChannelHealth {
	if (health.status === "cooldown" && (health.cooldownUntil ?? 0) <= now) {
		return { ...health, status: "uncertain", cooldownUntil: undefined }
	}
	if (health.status === "dead" && isDeadRecoverable(health, now)) {
		return { ...health, status: "uncertain", cooldownUntil: undefined }
	}
	return health
}

/** Has a `dead` channel served its bench time and earned another attempt? */
function isDeadRecoverable(health: ChannelHealth, now: number): boolean {
	const since = health.lastFailureAt
	if (since === undefined || !Number.isFinite(since)) return false
	return now - since >= DEAD_RECOVERY_MS
}

/** Is this (already promoted) health record eligible for live selection? */
export function isSelectable(health: ChannelHealth, now = Date.now()): boolean {
	const h = promoteExpired(health, now)
	return h.status === "available" || h.status === "uncertain"
}

/** Is this channel eligible for a recovery or stale-availability probe right now? */
export function isProbeEligible(
	health: ChannelHealth,
	now = Date.now(),
	availableMaxAgeMs = PROBE_INTERVAL_MS,
): boolean {
	if (health.status === "uncertain" || health.status === "dead") return true
	if (health.status === "cooldown" && (health.cooldownUntil ?? 0) <= now) return true
	if (health.status === "available") {
		return health.lastProbeAt === undefined || now - health.lastProbeAt >= availableMaxAgeMs
	}
	return false
}

// ---------------------------------------------------------------------------
// Persisted transitions
// ---------------------------------------------------------------------------

interface TransitionOpts {
	/** Mark this as the result of a probe (updates `lastProbeAt`). */
	probe?: boolean
	/** Scope a live transition to the actual upstream protocol used by a route. */
	protocol?: WireProtocol
	/** Sanitized quota metadata observed on a successful response. */
	rateLimit?: RateLimitSnapshot
}

function initialHealth(id: string): ChannelHealth {
	return { channelId: id, status: "available", consecutiveFailures: 0 }
}

/** Pure success transition shared by ordinary traffic and atomic probe commits. */
export function healthAfterSuccess(
	id: string,
	prior: ChannelHealth | null,
	opts: TransitionOpts = {},
	now = Date.now(),
): ChannelHealth {
	const current = prior ?? initialHealth(id)
	return {
		...current,
		status: "available",
		consecutiveFailures: 0,
		cooldownUntil: undefined,
		lastSuccessAt: now,
		lastError: undefined,
		lastProbeAt: opts.probe ? now : current.lastProbeAt,
		rateLimit: opts.rateLimit ?? current.rateLimit,
	}
}

/**
 * Pure operator-redemption transition. Redemption is permission to try the
 * channel again, not evidence that the upstream succeeded, so observation
 * timestamps and quota metadata are deliberately preserved.
 */
export function healthAfterRedemption(
	id: string,
	prior: ChannelHealth | null,
): ChannelHealth {
	const current = prior ?? initialHealth(id)
	return {
		...current,
		channelId: id,
		status: "available",
		consecutiveFailures: 0,
		cooldownUntil: undefined,
		lastError: undefined,
	}
}

/** Pure failure transition shared by ordinary traffic and atomic probe commits. */
export function healthAfterFailure(
	channel: Channel,
	prior: ChannelHealth | null,
	info: FailureInfo,
	opts: TransitionOpts = {},
	now = Date.now(),
	rng: () => number = Math.random,
): ChannelHealth {
	const current = prior ?? initialHealth(channel.id)
	const { kind, dead } = classifyFailure(info, channel.treat401AsCooldown === true)
	const failures = current.consecutiveFailures + 1
	// `dead` is reserved for data-plane evidence. A probe is a cheap synthetic
	// liveness check and is never the sole reason a channel leaves the pool:
	//
	//   - Probe failures alone used to accumulate on a perfectly idle channel.
	//     Nothing resets `consecutiveFailures` without a success, and a `dead`
	//     channel gets no traffic that could produce one, so ~8 sweeps of pure
	//     idleness permanently removed a channel no real request had ever failed.
	//   - The probe's request shape is not a real request's. An upstream that
	//     rejects an empty probe body with 401, or that answers the probe from a
	//     different auth path, is not evidence that a live credential is bad.
	//
	// Probe failures still drive the backoff below — growing the bench when an
	// upstream looks unreachable is correct — but the verdict that removes a
	// channel from selection outright waits for real traffic.
	const threshold = dead ? AUTH_DEAD_THRESHOLD : DEAD_ESCALATION_THRESHOLD
	// A finite channel-level value is an explicit operator policy. Zero means
	// no bench at all: keep the failure evidence, but leave the route in the
	// lower-ranked `uncertain` tier so another healthy channel still wins.
	// Positive values are used verbatim and are neither jittered nor capped.
	const fixed = channel.cooldownMs !== undefined && Number.isFinite(channel.cooldownMs) &&
			channel.cooldownMs >= 0
		? channel.cooldownMs
		: undefined
	// `cooldownMs: 0` waives the timed bench, not the verdict. The two are
	// different claims: a cooldown says "not this second", while `dead` says the
	// route is broken in a way retrying cannot fix. An operator asking for no
	// cooldown is asking for the first — a 503 or a timeout should be retried
	// immediately rather than benched — and eight of those still must not convert
	// "always retry" into thirty minutes of "no available upstream".
	//
	// Persistent-class evidence is exempt. Only 401/403 reaches here with `dead`
	// set, and `classifyFailure` has already diverted the 403-that-means-quota
	// case to `rate_limit`, so what remains is a credential that is genuinely
	// wrong. That does not recover by being retried: honouring the waiver would
	// spend a real request on a certain 401 on every selection, forever, while
	// another channel in the pool could have answered. `DEAD_RECOVERY_MS` decay
	// still applies, so a replaced key needs no operator action to come back.
	const escalate = (fixed !== 0 || dead) && !opts.probe && failures >= threshold
	let status: HealthStatus
	let cooldownUntil: number | undefined
	if (escalate) {
		status = "dead"
		cooldownUntil = undefined
	} else if (fixed === 0) {
		status = "uncertain"
		cooldownUntil = undefined
	} else {
		status = "cooldown"
		// Same reasoning for `Retry-After: 0`, which some upstreams send while
		// still refusing traffic.
		const retryAfterMs = info.retryAfterMs !== undefined &&
				Number.isFinite(info.retryAfterMs) && info.retryAfterMs > 0
			? Math.min(info.retryAfterMs, MAX_BACKOFF_MS)
			: undefined
		// Retry-After and operator-configured fixed cooldowns are authoritative;
		// only the computed backoff gets jitter to avoid synchronized recovery.
		const ms = fixed ??
			retryAfterMs ??
			Math.max(MIN_COOLDOWN_MS, jitteredMs(backoffMs(baseCooldownMs(kind), failures), rng))
		cooldownUntil = now + ms
	}
	return {
		...current,
		status,
		consecutiveFailures: failures,
		cooldownUntil,
		lastFailureAt: now,
		lastError: info.error ??
			(info.status !== undefined ? `HTTP ${info.status}` : "network error"),
		lastProbeAt: opts.probe ? now : current.lastProbeAt,
		rateLimit: info.rateLimit ?? current.rateLimit,
	}
}

function deepEqual(a: unknown, b: unknown): boolean {
	if (a === b) return true
	if (a === null || b === null || a === undefined || b === undefined) return false
	if (typeof a !== typeof b) return false
	if (typeof a !== "object") return false
	if (Array.isArray(a) !== Array.isArray(b)) return false
	if (Array.isArray(a) && Array.isArray(b)) {
		if (a.length !== b.length) return false
		for (let i = 0; i < a.length; i++) {
			if (!deepEqual(a[i], b[i])) return false
		}
		return true
	}
	const aObj = a as Record<string, unknown>
	const bObj = b as Record<string, unknown>
	const aKeys = Object.keys(aObj).sort()
	const bKeys = Object.keys(bObj).sort()
	if (aKeys.length !== bKeys.length) return false
	for (let i = 0; i < aKeys.length; i++) {
		if (aKeys[i] !== bKeys[i]) return false
		if (!deepEqual(aObj[aKeys[i]], bObj[bKeys[i]])) return false
	}
	return true
}

async function updateHealth(
	id: string,
	transition: (prior: ChannelHealth) => ChannelHealth,
	channel?: Channel,
): Promise<ChannelHealth> {
	const kv = getKv()
	for (let attempt = 0; attempt < 8; attempt++) {
		const channelEntry = channel ? await kv.get<Channel>(KV_KEYS.channel(id)) : null
		if (channel && channelEntry) {
			if (!channelEntry.value) return initialHealth(id)
			if (!deepEqual(channelEntry.value, channel)) {
				return (await kv.get<ChannelHealth>(KV_KEYS.health(id))).value ?? initialHealth(id)
			}
		}
		const entry = await kv.get<ChannelHealth>(KV_KEYS.health(id))
		const next = transition(entry.value ?? initialHealth(id))
		let atomic = kv.atomic().check(entry)
		if (channelEntry) atomic = atomic.check(channelEntry)
		const result = await atomic.set(KV_KEYS.health(id), next).commit()
		if (result.ok) return next
	}
	throw new Error(`health update contention for channel ${id}`)
}

export function healthProtocols(channel: Channel): WireProtocol[] {
	const protocols: WireProtocol[] = []
	for (const protocol of ["openai", "anthropic"] as const) {
		const compat = channel.compat[protocol]
		if (compat?.level !== "none" && compat?.baseUrl?.trim()) protocols.push(protocol)
	}
	return protocols
}

/** Pick the best usable protocol state for the channel-level admin/scheduler row. */
export function aggregateProtocolHealth(
	id: string,
	states: readonly ChannelHealth[],
): ChannelHealth {
	if (states.length === 0) return initialHealth(id)
	const best = [...states].sort((a, b) => {
		const tier = selectionTier(a.status) - selectionTier(b.status)
		if (tier !== 0) return tier
		return (a.cooldownUntil ?? Number.POSITIVE_INFINITY) -
			(b.cooldownUntil ?? Number.POSITIVE_INFINITY)
	})[0]
	return { ...best, channelId: id }
}

async function updateProtocolHealth(
	channel: Channel,
	protocol: WireProtocol,
	transition: (prior: ChannelHealth) => ChannelHealth,
): Promise<ChannelHealth> {
	const kv = getKv()
	const protocols = healthProtocols(channel)
	if (!protocols.includes(protocol)) protocols.push(protocol)

	for (let attempt = 0; attempt < 8; attempt++) {
		const channelEntry = await kv.get<Channel>(KV_KEYS.channel(channel.id))
		if (!channelEntry.value) return initialHealth(channel.id)
		if (!deepEqual(channelEntry.value, channel)) {
			return (await kv.get<ChannelHealth>(KV_KEYS.health(channel.id))).value ??
				initialHealth(channel.id)
		}
		const [aggregateEntry, ...protocolEntries] = await Promise.all([
			kv.get<ChannelHealth>(KV_KEYS.health(channel.id)),
			...protocols.map((item) => kv.get<ChannelHealth>(KV_KEYS.protocolHealth(channel.id, item))),
		])
		const states = protocolEntries.map((entry, index) => {
			const item = protocols[index]
			// Fall back to a FRESH record, never to the aggregate row. The
			// aggregate is a projection of the *other* protocol until this row
			// exists, so seeding from it imported a sibling's consecutiveFailures
			// (and cooldown) into a protocol that had never failed — a healthy
			// origin could start life pre-escalated toward `dead`.
			const prior = entry.value ?? initialHealth(channel.id)
			return item === protocol ? transition(prior) : prior
		})
		const next = states[protocols.indexOf(protocol)]
		const aggregate = aggregateProtocolHealth(channel.id, states)

		let atomic = kv.atomic().check(aggregateEntry)
		atomic = atomic.check(channelEntry)
		for (const entry of protocolEntries) atomic = atomic.check(entry)
		for (let index = 0; index < protocols.length; index++) {
			atomic = atomic.set(
				KV_KEYS.protocolHealth(channel.id, protocols[index]),
				states[index],
			)
		}
		const result = await atomic.set(KV_KEYS.health(channel.id), aggregate).commit()
		if (result.ok) return next
	}
	throw new Error(`protocol health update contention for channel ${channel.id}`)
}

export async function recordSuccess(
	channel: Channel,
	opts: TransitionOpts = {},
): Promise<ChannelHealth> {
	const now = Date.now()
	if (opts.protocol) {
		return updateProtocolHealth(
			channel,
			opts.protocol,
			(prior) => healthAfterSuccess(channel.id, prior, opts, now),
		)
	}
	return updateHealth(
		channel.id,
		(prior) => healthAfterSuccess(channel.id, prior, opts, now),
		channel,
	)
}

/**
 * Atomically redeem a channel and every configured protocol health row.
 *
 * This is intentionally separate from `recordSuccess`: an operator action must
 * not fabricate `lastSuccessAt`, overwrite probe evidence, or erase observed
 * rate-limit metadata. All rows commit together so split-origin channels can
 * never be left half-redeemed.
 */
export async function redeemHealth(channel: Channel): Promise<ChannelHealth> {
	const kv = getKv()
	const protocols = healthProtocols(channel)

	for (let attempt = 0; attempt < 8; attempt++) {
		const channelEntry = await kv.get<Channel>(KV_KEYS.channel(channel.id))
		if (!channelEntry.value) return initialHealth(channel.id)
		if (!deepEqual(channelEntry.value, channel)) {
			return (await kv.get<ChannelHealth>(KV_KEYS.health(channel.id))).value ??
				initialHealth(channel.id)
		}
		const [aggregateEntry, ...protocolEntries] = await Promise.all([
			kv.get<ChannelHealth>(KV_KEYS.health(channel.id)),
			...protocols.map((protocol) =>
				kv.get<ChannelHealth>(KV_KEYS.protocolHealth(channel.id, protocol))
			),
		])
		const aggregatePrior = aggregateEntry.value ?? initialHealth(channel.id)
		const states = protocolEntries.map((entry) =>
			healthAfterRedemption(
				channel.id,
				entry.value ?? (protocols.length === 1 ? aggregatePrior : initialHealth(channel.id)),
			)
		)
		const aggregate = protocols.length === 0
			? healthAfterRedemption(channel.id, aggregatePrior)
			: aggregateProtocolHealth(channel.id, states)

		let atomic = kv.atomic().check(channelEntry).check(aggregateEntry)
		for (const entry of protocolEntries) atomic = atomic.check(entry)
		for (let index = 0; index < protocols.length; index++) {
			atomic = atomic.set(
				KV_KEYS.protocolHealth(channel.id, protocols[index]),
				states[index],
			)
		}
		const result = await atomic.set(KV_KEYS.health(channel.id), aggregate).commit()
		if (result.ok) return aggregate
	}
	throw new Error(`health redemption contention for channel ${channel.id}`)
}

export async function recordFailure(
	channel: Channel,
	info: FailureInfo,
	opts: TransitionOpts = {},
): Promise<ChannelHealth> {
	const now = Date.now()
	if (opts.protocol) {
		return updateProtocolHealth(
			channel,
			opts.protocol,
			(prior) => healthAfterFailure(channel, prior, info, opts, now),
		)
	}
	return updateHealth(
		channel.id,
		(prior) => healthAfterFailure(channel, prior, info, opts, now),
		channel,
	)
}
