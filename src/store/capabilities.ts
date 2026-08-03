import type { ChannelCapabilities } from "../types/capability.ts"
import { getKv, KV_KEYS } from "./kv.ts"

/**
 * Probed-capability persistence, kept separate from channel + health records.
 *
 * Records are stored and read whole, with no schema coercion: a snapshot written
 * by an earlier build is handed back exactly as it was written, missing fields
 * included. `ChannelCapabilities` is therefore append-only in practice — every
 * field added to it must be optional and must have an "absent" reading that is
 * safe, because records already on disk will never grow the field until their
 * channel is re-probed. `ProbedProtocol.modelModalities` is the current example:
 * an older record has model ids and no modality data, and readers must treat
 * that as "the upstream said nothing" rather than as a declaration of absent
 * support (see `modelOutputModalitySupport`). Reading it as a denial would strip
 * a working upstream's models out of the image picker until it happened to be
 * re-probed.
 */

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
