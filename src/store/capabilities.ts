import type { ChannelCapabilities } from "../types/capability.ts"
import { getKv, KV_KEYS } from "./kv.ts"

/** Probed-capability persistence, kept separate from channel + health records. */

export async function getCapabilities(id: string): Promise<ChannelCapabilities | null> {
	const res = await getKv().get<ChannelCapabilities>(KV_KEYS.capability(id))
	return res.value
}

export async function setCapabilities(id: string, caps: ChannelCapabilities): Promise<void> {
	await getKv().set(KV_KEYS.capability(id), caps)
}

export async function listCapabilities(): Promise<Map<string, ChannelCapabilities>> {
	const map = new Map<string, ChannelCapabilities>()
	for await (
		const entry of getKv().list<ChannelCapabilities>({ prefix: KV_KEYS.capabilityPrefix() })
	) {
		const id = entry.key[entry.key.length - 1] as string
		map.set(id, entry.value)
	}
	return map
}
