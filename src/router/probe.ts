import type { Channel } from "../types/channel.ts"
import type { ChannelCapabilities } from "../types/capability.ts"
import type { ChannelHealth } from "../types/stats.ts"
import { PROBE_INTERVAL_MS } from "../config/constants.ts"
import {
	probeChannel as capabilityProbe,
	type ProbeChannelOptions,
} from "../core/probe/capability.ts"
import { invalidateModelCatalog } from "../core/models/discovery.ts"
import { listChannels, listHealth } from "../store/channels.ts"
import { getKv, KV_KEYS } from "../store/kv.ts"
import { log } from "../util/log.ts"
import { createBoundedFlight } from "../util/bounded-flight.ts"
import {
	aggregateProtocolHealth,
	type FailureInfo,
	healthAfterFailure,
	healthAfterSuccess,
	healthProtocols,
	isProbeEligible,
	selectionTier,
} from "./health.ts"

/**
 * Background recovery probing.
 *
 * Legacy bug this fixes: the old loop only re-probed channels still in
 * `cooldown` whose deadline had passed. But selection promoted those to
 * `uncertain` first, and once `uncertain` (or `dead`) they were NEVER probed
 * again — a channel that briefly failed could be stuck out of rotation forever.
 * Here, `uncertain`, `dead`, and expired-`cooldown` are ALL eligible
 * (`isProbeEligible`), so every non-healthy channel keeps getting reassessed.
 * Available channels without a recent control-plane probe are also checked, so
 * every configured protocol and health hook can detect degradation before the
 * first user request does. A success on one split-origin protocol is not treated
 * as proof that its sibling is healthy.
 *
 * Each probe reuses the capability probe, so a recovery check also refreshes
 * the channel's discovered models and invalidates the aggregated catalog.
 */

let timer: ReturnType<typeof setInterval> | null = null
let lastProbeStartedAt = 0

function nextProbeStartedAt(): number {
	lastProbeStartedAt = Math.max(Date.now(), lastProbeStartedAt + 1)
	return lastProbeStartedAt
}

/**
 * Keep recovery probes bounded: a sweep must make progress when one provider
 * is slow, without opening an unbounded burst against every configured host.
 */
export const PROBE_CONCURRENCY = 4
const AUTH_REJECTED_ERROR = "upstream authentication rejected"

type CapabilityProbe = (
	channel: Channel,
	options?: ProbeChannelOptions,
) => ReturnType<typeof capabilityProbe>

function probeFailureInfo(protocolError: string | undefined, channelError: string | undefined) {
	const error = protocolError ?? channelError ?? "probe unreachable"
	return {
		error,
		status: error === AUTH_REJECTED_ERROR ? 401 : undefined,
	} satisfies FailureInfo
}

/**
 * Probe one channel and atomically publish capabilities + health only while the
 * channel record still has the version that was probed. A concurrent admin
 * update or deletion invalidates the result instead of letting stale control-
 * plane work overwrite the new configuration or recreate orphan state.
 */
export async function probeOne(
	channel: Channel,
	probe: CapabilityProbe = capabilityProbe,
	options: ProbeChannelOptions = {},
): Promise<ChannelHealth | null> {
	const kv = getKv()
	const channelEntry = await kv.get<Channel>(KV_KEYS.channel(channel.id))
	if (!channelEntry.value) return null

	// The sweep may have been built from an older list snapshot. Probe the value
	// tied to the versionstamp that the commit will check.
	const currentChannel = channelEntry.value
	// Date.now() can return the same value for concurrent probes. A process-local
	// monotonic timestamp gives later starts a strict generation while remaining
	// usable as the persisted scheduling time.
	const probeStartedAt = nextProbeStartedAt()
	// Read before probing so a sweep that cannot read a model listing can carry the
	// previous one forward. The authoritative read for the commit's optimistic check
	// still happens inside the retry loop below; this copy is only ever consulted
	// for `models`, where a slightly stale value beats an empty catalogue.
	const previousCaps = await kv.get<ChannelCapabilities>(KV_KEYS.capability(channel.id))
	const caps = await probe(currentChannel, {
		...options,
		previous: options.previous ?? previousCaps.value ?? undefined,
	})
	if (options.signal?.aborted) {
		log.info("discarded cancelled probe result", { channel: currentChannel.id })
		return null
	}
	const reachable = Boolean(caps.openai?.reachable || caps.anthropic?.reachable)

	for (let attempt = 0; attempt < 8; attempt++) {
		const protocols = healthProtocols(currentChannel)
		const [capabilityEntry, healthEntry, ...protocolEntries] = await Promise.all([
			kv.get<ChannelCapabilities>(KV_KEYS.capability(currentChannel.id)),
			kv.get<ChannelHealth>(KV_KEYS.health(currentChannel.id)),
			...protocols.map((protocol) =>
				kv.get<ChannelHealth>(KV_KEYS.protocolHealth(currentChannel.id, protocol))
			),
		])
		const latestCommittedProbeAt = Math.max(
			healthEntry.value?.lastProbeAt ?? Number.NEGATIVE_INFINITY,
			...protocolEntries.map((entry) => entry.value?.lastProbeAt ?? Number.NEGATIVE_INFINITY),
		)
		if (
			latestCommittedProbeAt >= probeStartedAt ||
			(capabilityEntry.value?.probedAt ?? Number.NEGATIVE_INFINITY) > caps.probedAt
		) {
			log.info("discarded superseded probe result", { channel: currentChannel.id })
			return null
		}
		const transitionAt = Date.now()
		const states = protocols.map((protocol, index) => {
			// A split-origin channel has independent health state per protocol. The
			// aggregate row is a projection of those siblings, so using it as the
			// initial state for a missing protocol row would import another origin's
			// failure count/cooldown into this one. Keep the legacy aggregate fallback
			// only for a channel that has a single protocol, where it is the old row
			// for that same origin.
			const prior = protocolEntries[index].value ??
				(protocols.length === 1 ? healthEntry.value : null)
			const protocolCaps = caps[protocol]
			const next = protocolCaps?.reachable
				? healthAfterSuccess(currentChannel.id, prior, { probe: true }, transitionAt)
				: healthAfterFailure(
					currentChannel,
					prior,
					probeFailureInfo(protocolCaps?.error, caps.error),
					{ probe: true },
					transitionAt,
				)
			next.lastProbeAt = probeStartedAt
			return next
		})
		const next = aggregateProtocolHealth(
			currentChannel.id,
			states.length > 0 ? states : [
				reachable
					? healthAfterSuccess(currentChannel.id, healthEntry.value, { probe: true }, transitionAt)
					: healthAfterFailure(
						currentChannel,
						healthEntry.value,
						probeFailureInfo(undefined, caps.error),
						{ probe: true },
						transitionAt,
					),
			],
		)
		// Scheduling is based on when the probe started, not when a slow sweep
		// completed. This keeps a five-minute loop close to a five-minute cadence.
		next.lastProbeAt = probeStartedAt

		let atomic = kv.atomic().check(channelEntry).check(capabilityEntry).check(healthEntry)
		for (const entry of protocolEntries) atomic = atomic.check(entry)
		for (let index = 0; index < protocols.length; index++) {
			atomic = atomic.set(
				KV_KEYS.protocolHealth(currentChannel.id, protocols[index]),
				states[index],
			)
		}
		const committed = await atomic
			.set(KV_KEYS.capability(currentChannel.id), caps)
			.set(KV_KEYS.health(currentChannel.id), next)
			.commit()
		if (committed.ok) {
			invalidateModelCatalog()
			if (reachable) {
				log.info("probe ok -> available", { channel: currentChannel.id })
			} else {
				log.warn("probe unreachable", {
					channel: currentChannel.id,
					error: caps.error ?? caps.openai?.error ?? caps.anthropic?.error,
				})
			}
			return next
		}

		const latestChannel = await kv.get<Channel>(KV_KEYS.channel(currentChannel.id))
		if (latestChannel.versionstamp !== channelEntry.versionstamp) {
			log.info("discarded stale probe result", { channel: currentChannel.id })
			return null
		}
	}
	throw new Error(`probe health update contention for channel ${currentChannel.id}`)
}

type ProbeTask = (channel: Channel) => Promise<unknown>

/**
 * Run a probe batch with bounded concurrency. A failed task is isolated so one
 * malformed or unavailable upstream cannot cancel the rest of the sweep.
 *
 * This helper is exported separately from `probeEligible` so the scheduling
 * contract can be tested without opening KV or making network requests.
 */
export async function probeChannels(
	channels: readonly Channel[],
	probe: ProbeTask = probeOne,
	concurrency = PROBE_CONCURRENCY,
): Promise<void> {
	if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
		throw new RangeError("probe concurrency must be a positive integer")
	}
	if (channels.length === 0) return

	let next = 0
	const worker = async (): Promise<void> => {
		while (true) {
			// JavaScript runs this synchronous increment without interleaving, so
			// each worker claims exactly one channel at a time.
			const index = next++
			if (index >= channels.length) return
			const channel = channels[index]
			try {
				await probe(channel)
			} catch (err) {
				log.error("probe threw", { channel: channel.id, error: String(err) })
			}
		}
	}

	const workers = Math.min(concurrency, channels.length)
	await Promise.all(Array.from({ length: workers }, () => worker()))
}

/** One sweep over all eligible channels. */
export async function probeEligible(availableMaxAgeMs = PROBE_INTERVAL_MS): Promise<void> {
	const now = Date.now()
	const [channels, healthMap] = await Promise.all([listChannels(), listHealth()])
	const eligible = channels
		.filter((ch) => ch.enabled)
		.map((ch) => ({
			ch,
			health: healthMap.get(ch.id) ??
				({ channelId: ch.id, status: "available", consecutiveFailures: 0 } as ChannelHealth),
		}))
		.filter(({ health }) => isProbeEligible(health, now, availableMaxAgeMs))
		// Recovery work comes first; stale but currently available channels are last.
		.sort((a, b) => {
			const aTier = a.health.status === "available" ? 4 : selectionTier(a.health.status)
			const bTier = b.health.status === "available" ? 4 : selectionTier(b.health.status)
			return aTier - bTier
		})

	await probeChannels(eligible.map(({ ch }) => ch))
}

/** Start the recurring probe loop. Returns a stop function. */
export type ProbeSweep = (availableMaxAgeMs: number) => Promise<void>

/**
 * Share a live sweep, allow one replacement after its interval, and cap
 * cancellation-ignoring control-plane work at two active generations.
 */
export function createProbeSweepRunner(
	intervalMs: number,
	sweep: ProbeSweep,
	now: () => number = Date.now,
): () => Promise<void> {
	return createBoundedFlight(() => sweep(intervalMs), intervalMs, now)
}

export function startProbeLoop(
	intervalMs = PROBE_INTERVAL_MS,
	sweep: ProbeSweep = probeEligible,
): () => void {
	stopProbeLoop()
	const runSweep = createProbeSweepRunner(intervalMs, sweep)
	const run = () => {
		void runSweep().catch((err) => log.error("probe loop failed", { error: String(err) }))
	}
	// Probe once at startup so a restarted process does not leave stale channel
	// capabilities in service for a full interval before the first refresh.
	run()
	timer = setInterval(run, intervalMs)
	return stopProbeLoop
}

export function stopProbeLoop(): void {
	if (timer) {
		clearInterval(timer)
		timer = null
	}
}
