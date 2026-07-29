import type { Channel } from "../types/channel.ts"
import type { CheckinResult } from "../types/plugin.ts"
import { type CheckinOutcome, listChannels, recordCheckinOutcome } from "../store/channels.ts"
import { getKv, KV_KEYS } from "../store/kv.ts"
import { getSettings, type Settings } from "../store/settings.ts"
import { runChannelCheckin } from "../plugins/registry.ts"
import { notifyCheckin } from "./notify.ts"
import { log } from "../util/log.ts"
import { CHECKIN_RETRY_DELAY_MS, CHECKIN_SWEEP_TIMEOUT_MS } from "../config/constants.ts"

/**
 * Daily check-in scheduler. Rather than a full cron parser (the legacy code
 * carried one but Settings only exposes an hour), this fires once per day at
 * `settings.checkinHour` local time. A 15s tick polls the clock; successful
 * per-channel timestamps in KV make retries idempotent across restarts.
 */

const TICK_MS = 15_000
export const CHECKIN_CONCURRENCY = 4
let timer: ReturnType<typeof setInterval> | null = null

export interface RunCheckinOptions {
	runCheckin?: typeof runChannelCheckin
	notify?: typeof notifyCheckin
}

const checkinFlights = new Map<string, Promise<CheckinResult>>()

function localDayKey(d: Date): string {
	return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
}

function dispatchNotification(
	notify: typeof notifyCheckin,
	channelName: string,
	success: boolean,
	message: string,
): void {
	try {
		void Promise.resolve(notify(channelName, success, message)).catch((err) => {
			log.warn("checkin notification failed", { channel: channelName, error: String(err) })
		})
	} catch (err) {
		log.warn("checkin notification failed", { channel: channelName, error: String(err) })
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
	if (changed) dispatchNotification(notify, channel.name, outcome === "success", message)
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
	const runCheckin = options.runCheckin ?? ((channelId: string) => runCheckinForChannel(channelId))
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
	if (!Number.isFinite(retryDelayMs) || retryDelayMs <= 0) {
		throw new RangeError("checkin retry delay must be positive")
	}
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		throw new RangeError("checkin sweep timeout must be positive")
	}

	let lastFiredDay = ""
	let nextAttemptAt = 0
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
					scheduleRetry()
					log.warn("scheduler: check-in batch incomplete; retry scheduled", {
						failed: outcome.result.failed,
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
	log.info("scheduler started")
	return stopScheduler
}

export function stopScheduler(): void {
	if (timer) {
		clearInterval(timer)
		timer = null
	}
}
