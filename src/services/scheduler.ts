import type { Channel } from "../types/channel.ts"
import type { CheckinResult } from "../types/plugin.ts"
import { type CheckinOutcome, listChannels, recordCheckinOutcome } from "../store/channels.ts"
import { getKv, KV_KEYS } from "../store/kv.ts"
import { getSettings, type Settings } from "../store/settings.ts"
import { collectChannelSecrets, getPlugin, runChannelCheckin } from "../plugins/registry.ts"
import { notifyCheckin } from "./notify.ts"
import { invokeBusinessCapability } from "../plugins/business/index.ts"
import { log } from "../util/log.ts"
import { pruneOldStats } from "../store/stats.ts"
import {
	pruneOldChatConversations,
	pruneOldChatRuns,
	reconcileOrphanAssetFiles,
	sweepStaleStreamingMessages,
} from "../store/chat.ts"
import {
	CHECKIN_RETRY_DELAY_MS,
	CHECKIN_SWEEP_TIMEOUT_MS,
	MAINTENANCE_INTERVAL_MS,
	MAX_CHECKIN_ATTEMPTS_PER_DAY,
	STATS_PRUNE_MAX_DELETES,
	STATS_PRUNE_MAX_ROUNDS,
	STATS_RETENTION_DAYS,
} from "../config/constants.ts"

/**
 * Daily check-in scheduler. Rather than a full cron parser (the legacy code
 * carried one but Settings only exposes an hour), this fires once per day at
 * `settings.checkinHour` local time. A 15s tick polls the clock; successful
 * per-channel timestamps in KV make retries idempotent across restarts.
 */

const TICK_MS = 15_000
export const CHECKIN_CONCURRENCY = 4

/**
 * Hard cap on bounded run-prune passes per maintenance sweep. Mirrors the stats
 * round cap: a backlog is drained over successive sweeps rather than in one
 * unbounded burst, so reclamation can never hold the chat write lock for long.
 */
export const CHAT_RUN_PRUNE_MAX_ROUNDS = 20

/**
 * Hard cap on conversation-prune passes per sweep.
 *
 * Far lower than the run cap because each pass here deletes whole conversations
 * with their messages and unlinks asset files, which is much heavier per row than
 * reclaiming an event. A large backlog drains over successive sweeps instead of
 * one burst, so enabling retention on a long-lived instance never stalls chat.
 */
export const CHAT_CONVERSATION_PRUNE_MAX_ROUNDS = 4

let timer: ReturnType<typeof setInterval> | null = null
let maintenanceTimer: ReturnType<typeof setInterval> | null = null

export interface MaintenanceOptions {
	retentionDays?: number
	maxDeletes?: number
	maxRounds?: number
	/** Age gate for orphan asset files; defaults to the store's own gate. */
	orphanMinAgeMs?: number
	/** Retention window for finished runs; defaults to the store's own window. */
	runRetentionMs?: number
	/** Runs removed per prune pass; defaults to the store's own budget. */
	runMaxDeletes?: number
	/** Hard cap on prune passes per maintenance run. */
	runMaxRounds?: number
	/**
	 * Conversation retention in days. Defaults to the operator's setting, and to
	 * never when that is unset — this pass deletes authored content, so it stays off
	 * until asked for. Pass 0 to disable explicitly.
	 */
	chatRetentionDays?: number
	/** Conversations removed per prune pass; defaults to the store's own budget. */
	conversationMaxDeletes?: number
	/** Hard cap on conversation-prune passes per maintenance run. */
	conversationMaxRounds?: number
}

export interface MaintenanceResult {
	prunedDaily: number
	prunedModelDaily: number
	pruneDone: boolean
	finalizedStreams: number
	removedOrphanFiles: number
	prunedRuns: number
	prunedEvents: number
	runPruneDone: boolean
	prunedConversations: number
	prunedConversationAssets: number
	conversationPruneDone: boolean
}

/**
 * One background maintenance pass: reclaim expired stats buckets, expired chat
 * runs and their events, durably finalize abandoned `streaming` rows (the read
 * path no longer writes), and delete asset files that have no DB row.
 *
 * Every step is independently best-effort: a failure is logged and the remaining
 * steps still run, because these are pure reclamation and must never be able to
 * wedge each other.
 */
export async function runMaintenance(
	options: MaintenanceOptions = {},
): Promise<MaintenanceResult> {
	const retentionDays = options.retentionDays ?? STATS_RETENTION_DAYS
	const maxDeletes = options.maxDeletes ?? STATS_PRUNE_MAX_DELETES
	const maxRounds = options.maxRounds ?? STATS_PRUNE_MAX_ROUNDS
	const runMaxRounds = options.runMaxRounds ?? CHAT_RUN_PRUNE_MAX_ROUNDS
	const result: MaintenanceResult = {
		prunedDaily: 0,
		prunedModelDaily: 0,
		pruneDone: false,
		finalizedStreams: 0,
		removedOrphanFiles: 0,
		prunedRuns: 0,
		prunedEvents: 0,
		runPruneDone: false,
		prunedConversations: 0,
		prunedConversationAssets: 0,
		// True until a retention window says otherwise: with the feature off there is
		// nothing to drain, and reporting "not done" would describe a backlog that
		// does not exist.
		conversationPruneDone: true,
	}

	// Stats retention. One pass is budget-capped, so loop until drained with a
	// hard round cap to bound a large backlog.
	try {
		for (let round = 0; round < maxRounds; round++) {
			const pass = await pruneOldStats(retentionDays, { maxDeletes })
			result.prunedDaily += pass.deletedDaily
			result.prunedModelDaily += pass.deletedModelDaily
			result.pruneDone = pass.done
			if (pass.done) break
		}
	} catch (err) {
		log.warn("maintenance: stats prune failed", { error: String(err) })
	}

	// Run/event retention. Same shape as stats: each pass is bounded, so loop
	// until drained under a round cap. Without this the tables grow forever and
	// keep full message copies far longer than the operator ever agreed to.
	try {
		for (let round = 0; round < runMaxRounds; round++) {
			const pass = pruneOldChatRuns({
				olderThanMs: options.runRetentionMs,
				maxDeletes: options.runMaxDeletes,
			})
			result.prunedRuns += pass.deletedRuns
			result.prunedEvents += pass.deletedEvents
			result.runPruneDone = pass.done
			if (pass.done) break
		}
	} catch (err) {
		log.warn("maintenance: chat run prune failed", { error: String(err) })
	}

	// Conversation retention, off unless the operator set a window. Deliberately
	// after the run prune and before the orphan-file reconcile: deleting a
	// conversation is what creates unreferenced asset files, so a failed unlink here
	// is picked up in the same sweep rather than surviving until the next one.
	try {
		const days = options.chatRetentionDays ??
			(await getSettings().catch(() => ({} as Settings))).chatRetentionDays ?? 0
		if (days > 0) {
			const olderThanMs = days * 24 * 60 * 60_000
			const rounds = options.conversationMaxRounds ?? CHAT_CONVERSATION_PRUNE_MAX_ROUNDS
			result.conversationPruneDone = false
			for (let round = 0; round < rounds; round++) {
				const pass = await pruneOldChatConversations({
					olderThanMs,
					maxDeletes: options.conversationMaxDeletes,
				})
				result.prunedConversations += pass.deletedConversations
				result.prunedConversationAssets += pass.deletedAssets
				result.conversationPruneDone = pass.done
				if (pass.done) break
			}
			// Logged at info rather than debug, unlike the other passes: this is the one
			// that removes content the operator wrote, so it should be visible in the
			// log without turning debug on.
			if (result.prunedConversations > 0) {
				log.info("maintenance: reclaimed expired conversations", {
					conversations: result.prunedConversations,
					assets: result.prunedConversationAssets,
					retentionDays: days,
				})
			}
		}
	} catch (err) {
		log.warn("maintenance: conversation prune failed", { error: String(err) })
	}

	try {
		result.finalizedStreams = sweepStaleStreamingMessages().length
	} catch (err) {
		log.warn("maintenance: stale stream sweep failed", { error: String(err) })
	}

	try {
		result.removedOrphanFiles = options.orphanMinAgeMs === undefined
			? await reconcileOrphanAssetFiles()
			: await reconcileOrphanAssetFiles(options.orphanMinAgeMs)
	} catch (err) {
		log.warn("maintenance: orphan asset reconcile failed", { error: String(err) })
	}

	return result
}

export interface RunCheckinOptions {
	runCheckin?: typeof runChannelCheckin
	notify?: typeof notifyCheckin
}

const checkinFlights = new Map<string, Promise<CheckinResult>>()

function localDayKey(d: Date): string {
	// Use UTC so channels are deduped by a consistent day boundary regardless of
	// the server's local timezone. A machine moved between time zones or a
	// deployment across regions will not double-fire or skip check-ins.
	return `${d.getUTCFullYear()}-${d.getUTCMonth() + 1}-${d.getUTCDate()}`
}

/**
 * `CheckinResult.message` is the leading bytes of an upstream response body, and
 * the notification carrying it goes to email — a destination an operator cannot
 * revoke or purge. Only this layer still holds the `Channel`, so it is the last
 * place the channel's own credentials can be handed to the notifier for exact
 * masking; below here the message is just a string, and a panel that echoes a
 * bare cookie back at us would be indistinguishable from ordinary prose.
 */
function dispatchNotification(
	notify: typeof notifyCheckin,
	channel: Channel,
	success: boolean,
	message: string,
): void {
	try {
		const secrets = collectChannelSecrets(getPlugin(channel.pluginId), channel)
		void invokeBusinessCapability(
			"notification.checkin",
			{ channelName: channel.name, success, message, secrets },
			{ deadline: Date.now() + CHECKIN_SWEEP_TIMEOUT_MS },
			({ channelName, success, message, secrets }) =>
				notify(channelName, success, message, secrets),
		).catch((err) => {
			log.warn("checkin notification failed", { channel: channel.name, error: String(err) })
		})
	} catch (err) {
		log.warn("checkin notification failed", { channel: channel.name, error: String(err) })
	}
}

async function performCheckin(
	channelId: string,
	options: RunCheckinOptions,
): Promise<CheckinResult> {
	const kv = getKv()
	const channelEntry = await kv.get<Channel>(KV_KEYS.channel(channelId))
	const channel = channelEntry.value
	if (!channel?.pluginId) return { success: false, message: "no plugin configured" }
	const notify = options.notify ?? notifyCheckin
	try {
		const result = await (options.runCheckin ?? runChannelCheckin)(channel)
		if (result === null) return { success: false, message: "plugin has no check-in" }
		log.info(`checkin: ${result.message ?? ""}`, { channel: channel.id })
		await notifyOnOutcomeChange(
			notify,
			channel,
			channelEntry.versionstamp,
			result.success ? "success" : "failure",
			result.message ?? "",
		)
		return result
	} catch (err) {
		const message = `异常: ${String(err instanceof Error ? err.message : err)}`
		log.error(message, { channel: channel.id })
		await notifyOnOutcomeChange(notify, channel, channelEntry.versionstamp, "failure", message)
		return { success: false, message }
	}
}

/**
 * Persist the attempt outcome, then notify only when it differs from the last
 * outcome we recorded. This stops a channel that keeps failing from emitting a
 * notification every sweep; success→failure, failure→success, and the first
 * result after a channel appears still notify. A stale write (channel deleted
 * or superseded mid-flight) is dropped without notifying.
 */
async function notifyOnOutcomeChange(
	notify: typeof notifyCheckin,
	channel: Channel,
	channelVersionstamp: string,
	outcome: CheckinOutcome,
	message: string,
): Promise<void> {
	const { persisted, changed } = await recordCheckinOutcome(
		channel.id,
		channelVersionstamp,
		outcome,
	)
	if (!persisted) {
		log.info("discarded stale checkin result", { channel: channel.id })
		return
	}
	if (changed) dispatchNotification(notify, channel, outcome === "success", message)
}

/** Manual and scheduled callers share one provider side effect per channel. */
export function runCheckinForChannel(
	channelId: string,
	options: RunCheckinOptions = {},
): Promise<CheckinResult> {
	const existing = checkinFlights.get(channelId)
	if (existing) return existing
	const current = performCheckin(channelId, options)
	checkinFlights.set(channelId, current)
	const release = () => {
		if (checkinFlights.get(channelId) === current) checkinFlights.delete(channelId)
	}
	void current.then(release, release)
	return current
}

export interface CheckinBatchResult {
	eligible: number
	attempted: number
	succeeded: number
	failed: number
}

export interface RunDueCheckinsOptions {
	/** Test seam; production uses the channel singleflight wrapper above. */
	runCheckin?: (channelId: string) => Promise<CheckinResult>
	now?: () => Date
}

/** Run check-in for every eligible channel that hasn't checked in today. */
export async function runDueCheckins(
	options: RunDueCheckinsOptions = {},
): Promise<CheckinBatchResult> {
	const channels = await listChannels()
	const today = options.now?.() ?? new Date()
	const todayStart = new Date(today.getTime())
	todayStart.setHours(0, 0, 0, 0)
	const result: CheckinBatchResult = { eligible: 0, attempted: 0, succeeded: 0, failed: 0 }
	const eligible = channels.filter(isEligible)
	result.eligible = eligible.length
	if (eligible.length === 0) return result
	const runCheckin = options.runCheckin ??
		((channelId: string) => runCheckinForChannel(channelId))
	let next = 0
	const worker = async (): Promise<void> => {
		while (true) {
			const index = next++
			if (index >= eligible.length) return
			const channel = eligible[index]
			const rec = await getKv().get<{ lastCheckinAt: number }>(KV_KEYS.checkin(channel.id))
			if (rec.value && rec.value.lastCheckinAt >= todayStart.getTime()) continue
			result.attempted++
			const checkin = await runCheckin(channel.id)
			if (checkin.success) result.succeeded++
			else result.failed++
		}
	}
	const workers = Array.from(
		{ length: Math.min(CHECKIN_CONCURRENCY, eligible.length) },
		() => worker(),
	)
	// Wait for every worker, even when one fails. This prevents a fast KV error
	// from returning while sibling provider side effects are still in flight.
	const settled = await Promise.allSettled(workers)
	const failure = settled.find(
		(item): item is PromiseRejectedResult => item.status === "rejected",
	)
	if (failure) throw failure.reason
	return result
}

function isEligible(ch: Channel): boolean {
	return ch.enabled && !!ch.checkinEnabled && !!ch.pluginId
}

export function scheduledCheckinsDue(now: Date, hour: number, firedDay: string): boolean {
	return now.getHours() >= hour && firedDay !== localDayKey(now)
}

export interface CheckinSchedulerState {
	lastFiredDay: string
	nextAttemptAt: number
	running: boolean
	activeGenerations: number
}

export interface CheckinSchedulerRunner {
	tick(): Promise<void>
	snapshot(): CheckinSchedulerState
}

export interface CheckinSchedulerOptions {
	loadSettings?: () => Promise<Settings>
	runDue?: () => Promise<CheckinBatchResult>
	now?: () => Date
	retryDelayMs?: number
	timeoutMs?: number
	/** Failed sweeps allowed per day before attempts stop until tomorrow. */
	maxFailedAttemptsPerDay?: number
}

export const MAX_ACTIVE_CHECKIN_GENERATIONS = 2

class CheckinSweepTimeoutError extends Error {
	constructor(timeoutMs: number) {
		super(`scheduled check-in sweep timed out after ${timeoutMs}ms`)
		this.name = "CheckinSweepTimeoutError"
	}
}

type SchedulerGenerationResult =
	| { kind: "idle" }
	| { kind: "complete"; dayKey: string; result: CheckinBatchResult }

interface SchedulerGeneration {
	expired: boolean
	raw: Promise<SchedulerGenerationResult>
}

/** Scheduler state machine separated from setInterval so retries are testable. */
export function createCheckinSchedulerRunner(
	options: CheckinSchedulerOptions = {},
): CheckinSchedulerRunner {
	const loadSettings = options.loadSettings ?? getSettings
	const runDue = options.runDue ?? runDueCheckins
	const now = options.now ?? (() => new Date())
	const retryDelayMs = options.retryDelayMs ?? CHECKIN_RETRY_DELAY_MS
	const timeoutMs = options.timeoutMs ?? CHECKIN_SWEEP_TIMEOUT_MS
	const maxFailedAttemptsPerDay = options.maxFailedAttemptsPerDay ?? MAX_CHECKIN_ATTEMPTS_PER_DAY
	if (!Number.isSafeInteger(maxFailedAttemptsPerDay) || maxFailedAttemptsPerDay < 1) {
		throw new RangeError("checkin attempt ceiling must be a positive integer")
	}
	if (!Number.isFinite(retryDelayMs) || retryDelayMs <= 0) {
		throw new RangeError("checkin retry delay must be positive")
	}
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		throw new RangeError("checkin sweep timeout must be positive")
	}

	let lastFiredDay = ""
	let nextAttemptAt = 0
	/** Failed sweeps counted against today's ceiling; reset when the day rolls over. */
	let failedAttemptsToday = 0
	let failedAttemptsDay = ""
	let inflight: Promise<void> | null = null
	const activeGenerations = new Set<SchedulerGeneration>()

	const scheduleRetry = () => {
		nextAttemptAt = now().getTime() + retryDelayMs
	}

	const startGeneration = (current: Date): SchedulerGeneration => {
		const generation = { expired: false } as SchedulerGeneration
		generation.raw = (async (): Promise<SchedulerGenerationResult> => {
			const settings = await loadSettings()
			// A cancellation-ignoring settings read can finish after the caller's
			// deadline. It must not start a provider sweep at that point.
			if (generation.expired) return { kind: "idle" }
			if (!settings.checkinSchedulerEnabled) return { kind: "idle" }
			const hour = settings.checkinHour ?? 8
			if (!scheduledCheckinsDue(current, hour, lastFiredDay)) return { kind: "idle" }
			const dayKey = localDayKey(current)
			log.info("scheduler: running daily check-ins")
			const result = await runDue()
			return { kind: "complete", dayKey, result }
		})()
		activeGenerations.add(generation)
		const release = () => activeGenerations.delete(generation)
		void generation.raw.then(release, release)
		return generation
	}

	const waitForGeneration = async (
		generation: SchedulerGeneration,
	): Promise<SchedulerGenerationResult> => {
		let timer: ReturnType<typeof setTimeout> | undefined
		try {
			return await Promise.race([
				generation.raw,
				new Promise<never>((_, reject) => {
					timer = setTimeout(() => {
						generation.expired = true
						reject(new CheckinSweepTimeoutError(timeoutMs))
					}, timeoutMs)
				}),
			])
		} finally {
			if (timer) clearTimeout(timer)
		}
	}

	const tick = (): Promise<void> => {
		if (inflight) return inflight
		const current = now()
		const currentTime = current.getTime()
		const task = (async () => {
			if (currentTime < nextAttemptAt) return
			// A new day restores the full attempt budget, so yesterday's exhaustion
			// never carries forward into a day whose credential may well work.
			const today = localDayKey(current)
			if (failedAttemptsDay !== today) {
				failedAttemptsDay = today
				failedAttemptsToday = 0
			}
			if (activeGenerations.size >= MAX_ACTIVE_CHECKIN_GENERATIONS) {
				scheduleRetry()
				log.warn("scheduler: stalled generation capacity reached; retry deferred", {
					activeGenerations: activeGenerations.size,
					retryAt: nextAttemptAt,
				})
				return
			}
			try {
				const outcome = await waitForGeneration(startGeneration(current))
				if (outcome.kind === "idle") {
					nextAttemptAt = 0
					return
				}
				if (outcome.result.failed > 0) {
					// An expired panel credential is the ordinary end state of these
					// secrets, and it fails identically every time. Retrying until it
					// succeeds means never stopping: at the retry delay that is ~192
					// provider hits a day, aimed squarely at the one account already
					// broken and so the one most likely to be rate-limited or flagged.
					// The operator is told once, because notification is on change, and
					// then hears nothing while the hammering continues.
					//
					// Attempts are therefore capped per day. Retries still cover a
					// transient upstream blip, which is what they are for; a credential
					// that has not worked in that window needs a person, not another
					// request.
					failedAttemptsToday++
					if (failedAttemptsToday >= maxFailedAttemptsPerDay) {
						// Claiming the marker is what stops the retry loop until tomorrow.
						lastFiredDay = outcome.dayKey
						nextAttemptAt = 0
						log.warn("scheduler: check-in attempts exhausted for today", {
							failed: outcome.result.failed,
							attempts: failedAttemptsToday,
							day: outcome.dayKey,
						})
						return
					}
					scheduleRetry()
					log.warn("scheduler: check-in batch incomplete; retry scheduled", {
						failed: outcome.result.failed,
						attempt: failedAttemptsToday,
						maxAttempts: maxFailedAttemptsPerDay,
						retryAt: nextAttemptAt,
					})
					return
				}
				// Only a fully completed batch owns the once-per-day marker.
				lastFiredDay = outcome.dayKey
				nextAttemptAt = 0
			} catch (err) {
				scheduleRetry()
				throw err
			}
		})()
		inflight = task
		const release = () => {
			if (inflight === task) inflight = null
		}
		void task.then(release, release)
		return task
	}

	return {
		tick,
		snapshot: () => ({
			lastFiredDay,
			nextAttemptAt,
			running: inflight !== null,
			activeGenerations: activeGenerations.size,
		}),
	}
}

/** Start the scheduler tick loop. Returns a stop function. */
export function startScheduler(): () => void {
	if (timer) return stopScheduler
	const runner = createCheckinSchedulerRunner()
	const tick = () =>
		void runner.tick().catch((err) => log.error(`scheduler tick failed: ${String(err)}`))
	tick()
	timer = setInterval(tick, TICK_MS)

	// Maintenance runs on its own slower cadence and never blocks check-ins.
	let maintenanceInflight = false
	const maintenanceTick = () => {
		if (maintenanceInflight) return
		maintenanceInflight = true
		void runMaintenance()
			.then((r) => {
				if (
					r.prunedDaily || r.prunedModelDaily || r.finalizedStreams ||
					r.removedOrphanFiles ||
					r.prunedRuns || r.prunedEvents
				) {
					log.info("maintenance sweep complete", { ...r })
				}
			})
			.catch((err) => log.warn("maintenance sweep failed", { error: String(err) }))
			.finally(() => {
				maintenanceInflight = false
			})
	}
	maintenanceTimer = setInterval(maintenanceTick, MAINTENANCE_INTERVAL_MS)

	log.info("scheduler started")
	return stopScheduler
}

export function stopScheduler(): void {
	if (timer) {
		clearInterval(timer)
		timer = null
	}
	if (maintenanceTimer) {
		clearInterval(maintenanceTimer)
		maintenanceTimer = null
	}
}
