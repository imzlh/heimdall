import { getKv, KV_KEYS } from "../store/kv.ts"

/**
 * Conversation→channel affinity.
 *
 * Routing spreads same-priority channels round-robin, which is right for
 * stateless upstreams but wrong for one that keeps server-side conversation
 * state: a multi-turn conversation whose turns land on different channels (and
 * so different upstream accounts) cannot reuse the earlier turns' context,
 * because the cloud conversation belongs to the account that created it.
 *
 * This remembers which channel served a conversation's last turn and lets the
 * selector prefer it while it stays healthy. It is a soft hint — the channel is
 * only pinned when it is already a selectable candidate, so failover to a
 * sibling is unaffected. Generic: any endpoint carrying a conversation id
 * benefits, and stateless upstreams are simply unaffected by which equivalent
 * channel is tried first.
 */
interface RouteAffinityRecord {
	channelId: string
	/** Epoch ms; a binding older than the TTL is ignored and swept in passing. */
	updatedAt: number
}

/**
 * How long an affinity binding stays valid after its last use. A conversation
 * idle longer than this may as well re-balance: the context-reuse window on the
 * upstream side has almost certainly lapsed too.
 */
export const ROUTE_AFFINITY_TTL_MS = 60 * 60 * 1000

/**
 * The channel that served this conversation's earlier turns, or null when there
 * is none, it has aged out (dropped in passing), or the store is unreadable.
 * Best-effort: affinity is an optimization, never a correctness dependency.
 */
export async function recallAffineChannel(
	conversationId: string | undefined,
	now: number = Date.now(),
): Promise<string | null> {
	if (!conversationId) return null
	try {
		const kv = getKv()
		const entry = await kv.get<RouteAffinityRecord>(KV_KEYS.routeAffinity(conversationId))
		const record = entry.value
		if (!record) return null
		if (now - record.updatedAt > ROUTE_AFFINITY_TTL_MS) {
			await kv.delete(KV_KEYS.routeAffinity(conversationId)).catch(() => {})
			return null
		}
		return record.channelId
	} catch {
		return null
	}
}

/**
 * Record (or refresh) the channel that served this conversation's latest turn.
 * Best-effort: a write failure only means the next turn may re-balance.
 */
export async function rememberAffineChannel(
	conversationId: string | undefined,
	channelId: string,
	now: number = Date.now(),
): Promise<void> {
	if (!conversationId || !channelId) return
	try {
		await getKv().set(
			KV_KEYS.routeAffinity(conversationId),
			{ channelId, updatedAt: now } satisfies RouteAffinityRecord,
		)
	} catch {
		// Non-fatal; affinity is a soft hint.
	}
}
