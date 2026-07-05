import type { Channel } from "../types/channel.ts"
import type { ChannelHealth } from "../types/stats.ts"
import { PROBE_INTERVAL_MS } from "../config/constants.ts"
import { probeChannel as capabilityProbe } from "../core/probe/capability.ts"
import { setCapabilities } from "../store/capabilities.ts"
import { invalidateModelCatalog } from "../core/models/discovery.ts"
import { listChannels, listHealth } from "../store/channels.ts"
import { log } from "../util/log.ts"
import { isProbeEligible, recordFailure, recordSuccess, selectionTier } from "./health.ts"

/**
 * Background recovery probing.
 *
 * Legacy bug this fixes: the old loop only re-probed channels still in
 * `cooldown` whose deadline had passed. But selection promoted those to
 * `uncertain` first, and once `uncertain` (or `dead`) they were NEVER probed
 * again — a channel that briefly failed could be stuck out of rotation forever.
 * Here, `uncertain`, `dead`, and expired-`cooldown` are ALL eligible
 * (`isProbeEligible`), so every non-healthy channel keeps getting reassessed.
 *
 * Each probe reuses the capability probe, so a recovery check also refreshes
 * the channel's discovered models and invalidates the aggregated catalog.
 */

let running = false
let timer: ReturnType<typeof setInterval> | null = null

/** Probe one channel: refresh capabilities, then transition health. */
export async function probeOne(channel: Channel): Promise<ChannelHealth> {
	const caps = await capabilityProbe(channel)
	await setCapabilities(channel.id, caps)
	invalidateModelCatalog()

	const reachable = Boolean(caps.openai?.reachable || caps.anthropic?.reachable)
	if (reachable) {
		log.info("probe ok -> available", { channel: channel.id })
		return recordSuccess(channel.id, { probe: true })
	}
	log.warn("probe unreachable", { channel: channel.id, error: caps.error })
	return recordFailure(channel, { error: caps.error ?? "probe unreachable" }, { probe: true })
}

/** One sweep over all eligible channels. Guarded against re-entrancy. */
export async function probeEligible(): Promise<void> {
	if (running) return
	running = true
	try {
		const now = Date.now()
		const [channels, healthMap] = await Promise.all([listChannels(), listHealth()])
		const eligible = channels
			.filter((ch) => ch.enabled)
			.map((ch) => ({
				ch,
				health: healthMap.get(ch.id) ??
					({ channelId: ch.id, status: "available", consecutiveFailures: 0 } as ChannelHealth),
			}))
			.filter(({ health }) => isProbeEligible(health, now))
			// uncertain before expired-cooldown before dead
			.sort((a, b) => selectionTier(a.health.status) - selectionTier(b.health.status))

		for (const { ch } of eligible) {
			try {
				await probeOne(ch)
			} catch (err) {
				log.error("probe threw", { channel: ch.id, error: String(err) })
			}
		}
	} finally {
		running = false
	}
}

/** Start the recurring probe loop. Returns a stop function. */
export function startProbeLoop(intervalMs = PROBE_INTERVAL_MS): () => void {
	stopProbeLoop()
	timer = setInterval(() => {
		probeEligible().catch((err) => log.error("probe loop failed", { error: String(err) }))
	}, intervalMs)
	return stopProbeLoop
}

export function stopProbeLoop(): void {
	if (timer) {
		clearInterval(timer)
		timer = null
	}
}
