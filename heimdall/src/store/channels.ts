import type { Channel } from "../types/channel.ts"
import type { ChannelHealth } from "../types/stats.ts"
import { getKv, KV_KEYS } from "./kv.ts"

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

export async function upsertChannel(channel: Channel): Promise<void> {
	await getKv().set(KV_KEYS.channel(channel.id), channel)
}

export async function deleteChannel(id: string): Promise<void> {
	const kv = getKv()
	await kv.delete(KV_KEYS.channel(id))
	await kv.delete(KV_KEYS.health(id))
}

export async function getHealth(id: string): Promise<ChannelHealth | null> {
	const res = await getKv().get<ChannelHealth>(KV_KEYS.health(id))
	return res.value
}

export async function listHealth(): Promise<Map<string, ChannelHealth>> {
	const map = new Map<string, ChannelHealth>()
	for await (const entry of getKv().list<ChannelHealth>({ prefix: KV_KEYS.healthPrefix() })) {
		map.set(entry.value.channelId, entry.value)
	}
	return map
}

export async function setHealth(health: ChannelHealth): Promise<void> {
	await getKv().set(KV_KEYS.health(health.channelId), health)
}

/** Return existing health or a fresh `available` record (not persisted). */
export async function getOrInitHealth(id: string): Promise<ChannelHealth> {
	return (await getHealth(id)) ?? {
		channelId: id,
		status: "available",
		consecutiveFailures: 0,
	}
}
