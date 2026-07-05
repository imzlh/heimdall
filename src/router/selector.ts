import type { Channel, ResolvedRoute } from "../types/channel.ts"
import type { ChannelCapabilities } from "../types/capability.ts"
import type { ChannelHealth } from "../types/stats.ts"
import type { EndpointKind } from "../types/protocol.ts"
import { resolveRoute } from "../core/compat.ts"
import { getOrInitHealth, listChannels, listHealth } from "../store/channels.ts"
import { listCapabilities } from "../store/capabilities.ts"
import { isSelectable, promoteExpired, selectionTier } from "./health.ts"

/**
 * Channel selection.
 *
 * All protocol/compatibility/model-routing decisions live in `core/compat.ts`
 * (`resolveRoute`); this module only layers health-based filtering and ordering
 * on top. Selection is read-only — cooldown promotions are computed in memory
 * and never written back here (avoids the legacy write-on-read pattern).
 */

export interface Candidate {
	route: ResolvedRoute
	health: ChannelHealth
}

function freshHealth(id: string): ChannelHealth {
	return { channelId: id, status: "available", consecutiveFailures: 0 }
}

function rankCandidates(a: Candidate, b: Candidate): number {
	const tier = selectionTier(a.health.status) - selectionTier(b.health.status)
	if (tier !== 0) return tier
	// Higher priority first, then stable by id.
	const prio = b.route.channel.priority - a.route.channel.priority
	if (prio !== 0) return prio
	return a.route.channel.id.localeCompare(b.route.channel.id)
}

/**
 * Ordered list of channels that can serve `model` for an `inbound` request,
 * best first. Dead channels are excluded; cooldown channels whose deadline has
 * passed are treated as `uncertain` fallbacks. Returns `[]` when nothing can
 * serve the request.
 */
export async function selectCandidates(
	inbound: EndpointKind,
	model: string,
): Promise<Candidate[]> {
	const now = Date.now()
	const [channels, capsMap, healthMap] = await Promise.all([
		listChannels(),
		listCapabilities(),
		listHealth(),
	])

	const candidates: Candidate[] = []
	for (const channel of channels) {
		const route = resolveRoute(channel, inbound, model, capsMap.get(channel.id))
		if (!route) continue
		const health = promoteExpired(healthMap.get(channel.id) ?? freshHealth(channel.id), now)
		if (!isSelectable(health, now)) continue
		candidates.push({ route, health })
	}
	candidates.sort(rankCandidates)
	return candidates
}

/** Convenience: the single best candidate, or null. */
export async function selectBest(
	inbound: EndpointKind,
	model: string,
): Promise<Candidate | null> {
	return (await selectCandidates(inbound, model))[0] ?? null
}

/** Health snapshot for a channel (fresh `available` default when unseen). */
export async function channelHealth(channel: Channel): Promise<ChannelHealth> {
	return getOrInitHealth(channel.id)
}

export type { ChannelCapabilities }
