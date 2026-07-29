import type { Channel } from "../types/channel.ts"
import type { CheckinResult } from "../types/plugin.ts"
import { getChannel, listChannels } from "../store/channels.ts"
import { getKv, KV_KEYS } from "../store/kv.ts"
import { getSettings } from "../store/settings.ts"
import { runChannelCheckin } from "../plugins/registry.ts"
import { notifyCheckin } from "./notify.ts"
import { log } from "../util/log.ts"

/**
 * Daily check-in scheduler. Rather than a full cron parser (the legacy code
 * carried one but Settings only exposes an hour), this fires once per day at
 * `settings.checkinHour` local time. A 15s tick polls the clock; a per-day
 * guard key in KV makes the trigger idempotent across restarts and ticks.
 */

const TICK_MS = 15_000
let timer: ReturnType<typeof setInterval> | null = null

function localDayKey(d: Date): string {
	return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
}

/** Run check-in for one channel, persisting success time and notifying. */
export async function runCheckinForChannel(channelId: string): Promise<CheckinResult> {
	const channel = await getChannel(channelId)
	if (!channel?.pluginId) return { success: false, message: "no plugin configured" }
	try {
		const result = await runChannelCheckin(channel)
		if (result === null) return { success: false, message: "plugin has no check-in" }
		if (result.success) {
			await getKv().set(KV_KEYS.checkin(channel.id), { lastCheckinAt: Date.now() })
		}
		log.info(`checkin: ${result.message ?? ""}`, { channel: channel.id })
		await notifyCheckin(channel.name, result.success, result.message ?? "")
		return result
	} catch (err) {
		const message = `异常: ${String(err instanceof Error ? err.message : err)}`
		log.error(message, { channel: channel.id })
		await notifyCheckin(channel.name, false, message)
		return { success: false, message }
	}
}

/** Run check-in for every eligible channel that hasn't checked in today. */
export async function runDueCheckins(): Promise<void> {
	const channels = await listChannels()
	const todayStart = new Date()
	todayStart.setHours(0, 0, 0, 0)
	for (const ch of channels) {
		if (!isEligible(ch)) continue
		const rec = await getKv().get<{ lastCheckinAt: number }>(KV_KEYS.checkin(ch.id))
		if (rec.value && rec.value.lastCheckinAt >= todayStart.getTime()) {
			continue // already checked in today
		}
		await runCheckinForChannel(ch.id)
	}
}

function isEligible(ch: Channel): boolean {
	return ch.enabled && !!ch.checkinEnabled && !!ch.pluginId
}

let lastFiredDay = ""

async function tick(): Promise<void> {
	const settings = await getSettings()
	if (!settings.checkinSchedulerEnabled) return
	const now = new Date()
	const hour = settings.checkinHour ?? 8
	if (now.getHours() !== hour || now.getMinutes() !== 0) return
	const dayKey = localDayKey(now)
	if (lastFiredDay === dayKey) return
	lastFiredDay = dayKey
	log.info("scheduler: running daily check-ins")
	await runDueCheckins()
}

/** Start the scheduler tick loop. Returns a stop function. */
export function startScheduler(): () => void {
	if (timer) return stopScheduler
	lastFiredDay = ""
	timer = setInterval(() => void tick().catch((err) => log.error(`scheduler tick failed: ${String(err)}`)), TICK_MS)
	log.info("scheduler started")
	return stopScheduler
}

export function stopScheduler(): void {
	if (timer) {
		clearInterval(timer)
		timer = null
	}
}
