import type { Channel, ResolvedRoute } from "../types/channel.ts"
import type { ChannelCapabilities } from "../types/capability.ts"
import type { ChannelHealth } from "../types/stats.ts"
import { ENDPOINT_PROTOCOL, type EndpointKind } from "../types/protocol.ts"
import { ROUTE_SELECTION_TIMEOUT_MS } from "../config/constants.ts"
import { otherProtocol, protocolSupportsEndpoint, resolveRoute } from "../core/compat.ts"
import {
	getOrInitHealth,
	listChannels,
	listRoutingHealth,
	routingHealthKey,
} from "../store/channels.ts"
import { listCapabilities } from "../store/capabilities.ts"
import { healthProtocols, isSelectable, promoteExpired, selectionTier } from "./health.ts"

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

function healthForRoute(
	channel: Channel,
	protocol: "openai" | "anthropic",
	healthMap: Map<string, ChannelHealth>,
): ChannelHealth {
	const scoped = healthMap.get(routingHealthKey(channel.id, protocol))
	if (scoped) return scoped
	// Aggregate-only records predate protocol-scoped health. Reuse one only when
	// there is no sibling origin; applying it to both sides would reintroduce the
	// split-origin suppression that scoped rows are meant to prevent.
	const protocols = healthProtocols(channel)
	return protocols.length <= 1
		? healthMap.get(channel.id) ?? freshHealth(channel.id)
		: freshHealth(channel.id)
}

export interface RouteSnapshot {
	channels: Channel[]
	capabilities: Map<string, ChannelCapabilities>
	health: Map<string, ChannelHealth>
}

export interface RouteSnapshotReaders {
	channels: () => Promise<Channel[]>
	capabilities: () => Promise<Map<string, ChannelCapabilities>>
	health: () => Promise<Map<string, ChannelHealth>>
}

function settledValue<T>(result: PromiseSettledResult<T>): T {
	if (result.status === "rejected") throw result.reason
	return result.value
}

/**
 * Build a shared snapshot reader with a bounded logical generation. KV list
 * iterators cannot be cancelled, so a failed generation remains owned until
 * every branch settles; this prevents a fast rejection from leaking duplicate
 * scans. A generation older than the caller's routing deadline may be replaced,
 * allowing requests to recover if the underlying store starts responding again.
 */
export function createRouteSnapshotReader(
	readers: RouteSnapshotReaders,
	maxAgeMs = ROUTE_SELECTION_TIMEOUT_MS,
	now: () => number = Date.now,
): () => Promise<RouteSnapshot> {
	if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) {
		throw new RangeError("route snapshot max age must be positive")
	}
	let inflight: { startedAt: number; promise: Promise<RouteSnapshot> } | null = null
	const activeFlights = new Set<{ startedAt: number; promise: Promise<RouteSnapshot> }>()
	const maxActiveGenerations = 2

	return (): Promise<RouteSnapshot> => {
		const startedAt = now()
		if (inflight && startedAt - inflight.startedAt < maxAgeMs) return inflight.promise
		// KV list iterators cannot be aborted. Keep at most one stale generation
		// plus one recovery attempt so a permanent store stall has fixed memory/IO.
		if (inflight && activeFlights.size >= maxActiveGenerations) return inflight.promise

		const current = {} as { startedAt: number; promise: Promise<RouteSnapshot> }
		current.startedAt = startedAt
		const pending = Promise.allSettled(
			[
				Promise.resolve().then(readers.channels),
				Promise.resolve().then(readers.capabilities),
				Promise.resolve().then(readers.health),
			] as const,
		).then(([channels, capabilities, health]) => ({
			channels: settledValue(channels),
			capabilities: settledValue(capabilities),
			health: settledValue(health),
		}))
		current.promise = pending.finally(() => {
			activeFlights.delete(current)
			if (inflight === current) inflight = null
		})
		activeFlights.add(current)
		inflight = current
		return current.promise
	}
}

// Completed snapshots are deliberately not cached; the next request sees fresh
// channel, capability, and health data.
const readRouteSnapshot = createRouteSnapshotReader({
	channels: listChannels,
	capabilities: listCapabilities,
	health: listRoutingHealth,
})

function rankCandidates(a: Candidate, b: Candidate): number {
	const tier = selectionTier(a.health.status) - selectionTier(b.health.status)
	if (tier !== 0) return tier
	// Higher priority first, then stable by id.
	const prio = b.route.channel.priority - a.route.channel.priority
	if (prio !== 0) return prio
	return a.route.channel.id.localeCompare(b.route.channel.id)
}

// Round-robin cursor shared across selections. Distinct channels that tie on
// (health tier, priority) are rotated so traffic is spread instead of always
// hammering the lexicographically-smallest channel (which would turn a
// same-priority pool into a hot single point).
let rotationCursor = 0

/** Test seam: reset the round-robin cursor for deterministic assertions. */
export function resetRotationForTesting(): void {
	rotationCursor = 0
}

/**
 * Balance load across channels that are otherwise equally preferred. Input must
 * already be sorted by `rankCandidates`. Within each run of candidates sharing
 * the same (tier, priority), the distinct channels are rotated by a global
 * cursor; each channel keeps its own candidates contiguous and in native-first
 * order so a channel's alternate protocol never jumps ahead of its native one.
 */
function balanceSorted(sorted: Candidate[], cursor: number): Candidate[] {
	const out: Candidate[] = []
	let i = 0
	while (i < sorted.length) {
		const tier = selectionTier(sorted[i].health.status)
		const priority = sorted[i].route.channel.priority
		let j = i
		// Group channels (preserving order) within this (tier, priority) run.
		const order: string[] = []
		const byChannel = new Map<string, Candidate[]>()
		while (
			j < sorted.length &&
			selectionTier(sorted[j].health.status) === tier &&
			sorted[j].route.channel.priority === priority
		) {
			const id = sorted[j].route.channel.id
			let bucket = byChannel.get(id)
			if (!bucket) {
				bucket = []
				byChannel.set(id, bucket)
				order.push(id)
			}
			bucket.push(sorted[j])
			j++
		}
		// Rotate the distinct-channel order by the cursor; single-channel groups
		// are unaffected, keeping existing behavior for trivial pools.
		const rot = order.length > 1 ? cursor % order.length : 0
		for (let k = 0; k < order.length; k++) {
			const bucket = byChannel.get(order[(k + rot) % order.length])
			if (bucket) out.push(...bucket)
		}
		i = j
	}
	return out
}

/**
 * Ordered list of channels that can serve `model` for an `inbound` request,
 * best first. Dead channels are excluded; cooldown channels whose deadline has
 * passed are treated as `uncertain` fallbacks.
 *
 * If nothing is selectable but a channel is only cooling, returns that single
 * channel (soonest deadline first) as a last resort — a certain 503 is never
 * better than trying the one upstream available. Returns `[]` only when no
 * channel can serve the request at all.
 */
export async function selectCandidates(
	inbound: EndpointKind,
	model: string,
	options: { imageOperation?: "generations" | "edits" } = {},
): Promise<Candidate[]> {
	const { channels, capabilities: capsMap, health: healthMap } = await readRouteSnapshot()
	const now = Date.now()
	const preferredProtocol = ENDPOINT_PROTOCOL[inbound]
	const protocolOrder = [preferredProtocol, otherProtocol(preferredProtocol)] as const

	const candidates: Candidate[] = []
	// Cooling channels, kept aside in case nothing else can serve the request.
	const cooling: Candidate[] = []
	for (const channel of channels) {
		const caps = capsMap.get(channel.id)
		const seenProtocols = new Set<string>()
		for (const protocol of protocolOrder) {
			// Generation and editing share the public `openai.images` endpoint kind,
			// but they are different upstream endpoints, and a channel may serve
			// either one alone. Each operation is gated on its own capability bit: an
			// edit routed through a generation-only channel (notably SenseNova)
			// returns a successful, unrelated new picture instead of failing loudly,
			// and a generation routed through an edit-only channel is a request the
			// upstream has no endpoint for.
			if (inbound === "openai.images") {
				const needed = options.imageOperation === "edits" ? "imageEdits" : "images"
				if (!protocolSupportsEndpoint(channel, protocol, needed, caps)) continue
			}
			// `resolveRoute` may fall through to the sibling when the preferred
			// protocol cannot serve this endpoint. Filter that result here so the
			// two passes produce at most one candidate for each actual protocol.
			const route = resolveRoute(
				channel,
				inbound,
				model,
				caps,
				protocol,
			)
			if (
				!route || route.upstreamProtocol !== protocol || seenProtocols.has(route.upstreamProtocol)
			) {
				continue
			}
			seenProtocols.add(route.upstreamProtocol)
			const health = promoteExpired(healthForRoute(channel, route.upstreamProtocol, healthMap), now)
			if (isSelectable(health, now)) candidates.push({ route, health })
			// `dead` is a persistent verdict (a bad key), so it stays excluded. A
			// cooldown is a timing hint, and is worth revisiting below.
			else if (health.status === "cooldown") cooling.push({ route, health })
		}
	}

	// Nothing is selectable, but some channel is merely cooling: try the one
	// closest to recovery rather than refusing outright.
	//
	// A cooldown exists to spread load off a struggling upstream, which assumes
	// somewhere else to send the request. With a single channel — the common shape
	// for a personal gateway — that assumption does not hold, and a strict
	// cooldown converts one transient failure into minutes of total outage: a
	// single mid-stream disconnect classifies as `network` and cools the channel
	// for ~5 minutes, escalating to 30 with repeats. Attempting the least-bad
	// upstream can only do better than a certain 503, since the failure path is
	// identical if it does not answer.
	if (candidates.length === 0 && cooling.length > 0) {
		cooling.sort((a, b) => (a.health.cooldownUntil ?? 0) - (b.health.cooldownUntil ?? 0))
		return [cooling[0]]
	}

	candidates.sort(rankCandidates)
	const balanced = balanceSorted(candidates, rotationCursor)
	// Advance the cursor once per selection so successive requests start from a
	// different channel within each tied pool.
	rotationCursor = (rotationCursor + 1) % 1_000_000
	return balanced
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
