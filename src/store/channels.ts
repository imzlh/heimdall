import type { Channel } from "../types/channel.ts"
import type { ChannelHealth } from "../types/stats.ts"
import type { WireProtocol } from "../types/protocol.ts"
import type { BalanceInfo, BalanceSnapshot } from "../types/plugin.ts"
import { getKv, KV_KEYS } from "./kv.ts"

/** Result of the most recent check-in attempt, used to suppress repeat notifications. */
export type CheckinOutcome = "success" | "failure"

export interface CheckinState {
	/** Timestamp of the last *successful* check-in; drives daily dedup and the UI. */
	lastCheckinAt?: number
	/**
	 * Status of the most recent attempt we sent a notification for. A new
	 * notification is only dispatched when the current outcome differs from this,
	 * so a channel that keeps failing does not emit an email every sweep.
	 */
	lastOutcome?: CheckinOutcome
}

/**
 * Channel + health persistence. Channels and their runtime health are stored
 * separately so a hot health update never rewrites the (larger) channel record.
 */

export async function listChannels(): Promise<Channel[]> {
	const out: Channel[] = []
	for await (const entry of getKv().list<Channel>({ prefix: KV_KEYS.channelPrefix() })) {
		out.push(entry.value)
	}
	return out.sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id))
}

export async function getChannel(id: string): Promise<Channel | null> {
	const res = await getKv().get<Channel>(KV_KEYS.channel(id))
	return res.value
}

/** Read a channel together with its KV version for optimistic admin writes. */
export async function getChannelEntry(id: string) {
	return await getKv().get<Channel>(KV_KEYS.channel(id))
}

export async function upsertChannel(channel: Channel): Promise<void> {
	await getKv().set(KV_KEYS.channel(channel.id), channel)
}

/** Update only if the caller still owns the version it originally read. */
export async function updateChannelIfCurrent(
	channel: Channel,
	versionstamp: string,
): Promise<boolean> {
	const result = await getKv().atomic()
		.check({ key: KV_KEYS.channel(channel.id), versionstamp })
		.set(KV_KEYS.channel(channel.id), channel)
		.commit()
	return result.ok
}

function deleteChannelOperation(kv: Deno.Kv, id: string) {
	return kv.atomic()
		.delete(KV_KEYS.channel(id))
		.delete(KV_KEYS.health(id))
		.delete(KV_KEYS.protocolHealth(id, "openai"))
		.delete(KV_KEYS.protocolHealth(id, "anthropic"))
		.delete(KV_KEYS.capability(id))
		.delete(KV_KEYS.checkin(id))
		.delete(KV_KEYS.balance(id))
}

export async function deleteChannel(id: string): Promise<void> {
	const kv = getKv()
	const result = await deleteChannelOperation(kv, id).commit()
	if (!result.ok) throw new Error(`failed to delete channel ${id}`)
}

/** Delete a channel and its owned state only if its configuration is unchanged. */
export async function deleteChannelIfCurrent(
	id: string,
	versionstamp: string,
): Promise<boolean> {
	const kv = getKv()
	const result = await deleteChannelOperation(kv, id)
		.check({ key: KV_KEYS.channel(id), versionstamp })
		.commit()
	return result.ok
}

export async function getHealth(id: string): Promise<ChannelHealth | null> {
	const res = await getKv().get<ChannelHealth>(KV_KEYS.health(id))
	return res.value
}

/**
 * Aggregate (channel-level) health rows, keyed by channel id.
 *
 * The KV key is the authoritative channel id — NOT `value.channelId`. Keying
 * the map by the stored field let a record whose payload disagreed with its own
 * key (a bad write, or a migration that shifted rows) silently masquerade as a
 * different channel, so one channel's status could be attributed to another.
 * `listCheckinStates` / `listBalanceSnapshots` already trust the key; this
 * matches them, and repairs `channelId` on the way out so downstream consumers
 * never see a self-inconsistent record.
 */
export async function listHealth(): Promise<Map<string, ChannelHealth>> {
	const map = new Map<string, ChannelHealth>()
	for await (const entry of getKv().list<ChannelHealth>({ prefix: KV_KEYS.healthPrefix() })) {
		if (entry.key.length !== 2) continue
		const channelId = String(entry.key[1] ?? "")
		if (!channelId) continue
		map.set(channelId, { ...entry.value, channelId })
	}
	return map
}

/** Collision-free internal key for a channel's protocol-scoped health state. */
export function routingHealthKey(id: string, protocol: WireProtocol): string {
	return `${id}\0${protocol}`
}

/** Health snapshot used by routing, including aggregate and per-protocol rows. */
export async function listRoutingHealth(): Promise<Map<string, ChannelHealth>> {
	const map = new Map<string, ChannelHealth>()
	for await (const entry of getKv().list<ChannelHealth>({ prefix: KV_KEYS.healthPrefix() })) {
		const id = String(entry.key[1] ?? "")
		const protocol = entry.key[2]
		if (!id) continue
		if (protocol === "openai" || protocol === "anthropic") {
			map.set(routingHealthKey(id, protocol), entry.value)
		} else if (entry.key.length === 2) {
			map.set(id, entry.value)
		}
	}
	return map
}

export async function setHealth(health: ChannelHealth): Promise<void> {
	await getKv().set(KV_KEYS.health(health.channelId), health)
}

export async function getCheckinState(id: string): Promise<CheckinState | null> {
	const res = await getKv().get<CheckinState>(KV_KEYS.checkin(id))
	return res.value
}

/**
 * Persist the outcome of a check-in attempt and report whether it differs from
 * the previously stored outcome. Callers use `changed` to suppress repeat
 * notifications for a channel that keeps producing the same result.
 *
 * `lastCheckinAt` is only advanced on success so daily dedup and the UI keep
 * meaning "last successful check-in". The channel version is checked so an
 * in-flight attempt cannot recreate state for a channel deleted mid-flight.
 */
export async function recordCheckinOutcome(
	channelId: string,
	channelVersionstamp: string,
	outcome: CheckinOutcome,
	now: number = Date.now(),
): Promise<{ persisted: boolean; changed: boolean }> {
	const kv = getKv()
	for (let attempt = 0; attempt < 8; attempt++) {
		const channelEntry = await kv.get<Channel>(KV_KEYS.channel(channelId))
		if (channelEntry.versionstamp !== channelVersionstamp || !channelEntry.value) {
			return { persisted: false, changed: false }
		}
		const checkinEntry = await kv.get<CheckinState>(KV_KEYS.checkin(channelId))
		const prior = checkinEntry.value
		const changed = prior?.lastOutcome !== outcome
		const next: CheckinState = {
			lastCheckinAt: outcome === "success" ? now : prior?.lastCheckinAt,
			lastOutcome: outcome,
		}
		const result = await kv.atomic()
			.check(channelEntry)
			.check(checkinEntry)
			.set(KV_KEYS.checkin(channelId), next)
			.commit()
		if (result.ok) return { persisted: true, changed }
	}
	return { persisted: false, changed: false }
}

export async function listCheckinStates(): Promise<Map<string, CheckinState>> {
	const map = new Map<string, CheckinState>()
	for await (const entry of getKv().list<CheckinState>({ prefix: KV_KEYS.checkinPrefix() })) {
		const channelId = String(entry.key[1] ?? "")
		if (channelId) map.set(channelId, entry.value)
	}
	return map
}

export async function getBalanceSnapshot(id: string): Promise<BalanceSnapshot | null> {
	return (await getKv().get<BalanceSnapshot>(KV_KEYS.balance(id))).value
}

export async function listBalanceSnapshots(): Promise<Map<string, BalanceSnapshot>> {
	const map = new Map<string, BalanceSnapshot>()
	for await (const entry of getKv().list<BalanceSnapshot>({ prefix: KV_KEYS.balancePrefix() })) {
		const channelId = String(entry.key[1] ?? "")
		if (channelId) map.set(channelId, entry.value)
	}
	return map
}

function cleanBalanceInfo(info: BalanceInfo): Pick<
	BalanceSnapshot,
	"remaining" | "total" | "unit" | "summary"
> {
	return {
		remaining: Number.isFinite(info.remaining) ? info.remaining : undefined,
		total: Number.isFinite(info.total) ? info.total : undefined,
		unit: typeof info.unit === "string"
			? info.unit.trim().slice(0, 32) || undefined
			: undefined,
		summary: typeof info.summary === "string"
			? info.summary.trim().slice(0, 512) || undefined
			: undefined,
	}
}

async function updateBalanceIfCurrent(
	channel: Channel,
	versionstamp: string,
	transition: (prior: BalanceSnapshot | null, now: number) => BalanceSnapshot,
): Promise<BalanceSnapshot | null> {
	const kv = getKv()
	for (let attempt = 0; attempt < 8; attempt++) {
		const channelEntry = await kv.get<Channel>(KV_KEYS.channel(channel.id))
		if (channelEntry.versionstamp !== versionstamp || !channelEntry.value) return null
		const balanceEntry = await kv.get<BalanceSnapshot>(KV_KEYS.balance(channel.id))
		const next = transition(balanceEntry.value, Date.now())
		const result = await kv.atomic()
			.check(channelEntry)
			.check(balanceEntry)
			.set(KV_KEYS.balance(channel.id), next)
			.commit()
		if (result.ok) return next
	}
	throw new Error(`balance update contention for channel ${channel.id}`)
}

export async function recordBalanceSuccess(
	channel: Channel,
	versionstamp: string,
	info: BalanceInfo,
): Promise<BalanceSnapshot | null> {
	return await updateBalanceIfCurrent(channel, versionstamp, (_prior, now) => ({
		...cleanBalanceInfo(info),
		checkedAt: now,
		lastAttemptAt: now,
		channelUpdatedAt: channel.updatedAt,
	}))
}

export async function recordBalanceFailure(
	channel: Channel,
	versionstamp: string,
	error: string,
): Promise<BalanceSnapshot | null> {
	return await updateBalanceIfCurrent(channel, versionstamp, (prior, now) => ({
		...(prior?.channelUpdatedAt === channel.updatedAt ? prior : {}),
		lastAttemptAt: now,
		lastError: error.trim().slice(0, 512) || "balance query failed",
		channelUpdatedAt: channel.updatedAt,
	}))
}

/** Return existing health or a fresh `available` record (not persisted). */
export async function getOrInitHealth(id: string): Promise<ChannelHealth> {
	return (await getHealth(id)) ?? {
		channelId: id,
		status: "available",
		consecutiveFailures: 0,
	}
}
