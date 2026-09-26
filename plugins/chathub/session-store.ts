import { getKv } from "../../src/store/kv.ts"

/**
 * Sticky ChatHub conversation binding — plugin-owned state.
 *
 * ChatHub keeps conversation state server-side, keyed by its `conversationId`.
 * When a follow-up request carries the conversation id we handed back on the
 * previous turn, the data plane reconnects under the *same* ids and forwards
 * only the new messages — the upstream still remembers the earlier turns. That
 * is both the session-stickiness and the context-reuse mechanism.
 *
 * The plugin owns this key-space entirely (`["chathub", "session", …]`); the
 * host is never modified to know about it. Bindings are garbage-collected once
 * they go an hour unused, swept opportunistically from the request path so no
 * host scheduler hook is required.
 */
export interface ChatHubSessionRecord {
	/**
	 * Storage key: the id the caller round-trips to continue this conversation.
	 * For the built-in Chat page it is the gateway's stable conversation id; for
	 * an external client it is the ChatHub conversation id we handed back. Kept
	 * separate from `conversationId` because the two differ whenever the caller
	 * supplied their own id.
	 */
	linkId: string
	/** ChatHub conversation id used to reconnect to the same cloud conversation. */
	conversationId: string
	/** ChatHub SignalR session id. */
	sessionId: string
	/** ChatHub chat-session id. */
	chatSessionId: string
	/** Channel this binding belongs to; a link id is only reused on its own channel. */
	channelId: string
	/**
	 * Caller isolation: a non-reversible hash of the API key that created the
	 * binding. A different caller (or an anonymous one) never reuses it. Empty
	 * when the request carried no key.
	 */
	tenant: string
	/**
	 * Count of OpenAI messages the cloud conversation has already been given.
	 * The next turn only forwards `messages[historyLen:]`.
	 */
	historyLen: number
	/** Epoch ms. */
	createdAt: number
	/** Epoch ms; the sweep drops records idle past its window. */
	lastUsedAt: number
}

/** Idle window after which an unused binding is reclaimed. */
export const CHATHUB_SESSION_TTL_MS = 60 * 60 * 1000

/** Minimum spacing between opportunistic sweeps triggered from the request path. */
const SWEEP_INTERVAL_MS = 10 * 60 * 1000

const sessionKey = (id: string) => ["chathub", "session", id] as const
const sessionPrefix = () => ["chathub", "session"] as const
const sweepStampKey = () => ["chathub", "session-sweep"] as const

/**
 * Non-reversible caller identity from the request's bearer token. Two callers
 * never share a binding even if one guessed the other's conversation id. Empty
 * string when no key is present (anonymous callers form their own bucket).
 */
export async function chathubTenant(headers: Headers): Promise<string> {
	const auth = headers.get("authorization") ?? ""
	const raw = auth.replace(/^\s*bearer\s+/i, "").trim() || headers.get("x-api-key")?.trim() || ""
	if (!raw) return ""
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw))
	return Array.from(
		new Uint8Array(digest).subarray(0, 16),
		(b) => b.toString(16).padStart(2, "0"),
	)
		.join("")
}

/**
 * Look up a live binding for `linkId`, scoped to the same channel and caller.
 * Returns null when the id is unknown, belongs to another channel/caller, or
 * has aged past the TTL (a stale record is dropped in passing).
 */
export async function resolveChatHubSession(
	linkId: string | undefined,
	channelId: string,
	tenant: string,
	now: number = Date.now(),
): Promise<ChatHubSessionRecord | null> {
	if (!linkId) return null
	const kv = getKv()
	const entry = await kv.get<ChatHubSessionRecord>(sessionKey(linkId))
	const record = entry.value
	if (!record) return null
	if (record.channelId !== channelId || record.tenant !== tenant) return null
	if (now - record.lastUsedAt > CHATHUB_SESSION_TTL_MS) {
		await kv.delete(sessionKey(linkId)).catch(() => {})
		return null
	}
	return record
}

/**
 * Persist (create or refresh) a binding after a turn advanced the conversation.
 * Best-effort: a write failure only means the next turn opens a fresh
 * conversation, never that the answer already returned is lost.
 */
export async function bindChatHubSession(
	record: Omit<ChatHubSessionRecord, "createdAt" | "lastUsedAt"> & { createdAt?: number },
	now: number = Date.now(),
): Promise<void> {
	try {
		const kv = getKv()
		await kv.set(
			sessionKey(record.linkId),
			{
				...record,
				createdAt: record.createdAt ?? now,
				lastUsedAt: now,
			} satisfies ChatHubSessionRecord,
		)
	} catch {
		// Non-fatal: the answer already returned; the next turn just starts fresh.
	}
}

/**
 * Called for each stale binding as the sweep reclaims it, with the record about
 * to be dropped. Lets a caller reap the matching cloud conversation (delete it
 * upstream) before the local binding disappears. Best-effort by contract: it is
 * awaited but any rejection is swallowed, so a cloud failure never stops the
 * local sweep. A binding with no `record` (corrupt row) is dropped without a
 * callback, since there is nothing to act on.
 */
export type StaleSessionReaper = (record: ChatHubSessionRecord) => void | Promise<void>

/**
 * Drop every binding idle longer than `maxAgeMs`. Returns the number removed.
 * When `onReap` is given, it is invoked with each stale record before that
 * record's local binding is deleted, so the caller can reclaim the upstream
 * conversation. Reaper errors are swallowed — reclaiming cloud state is an
 * optimization, never a precondition for freeing local state.
 */
export async function sweepStaleChatHubSessions(
	maxAgeMs: number = CHATHUB_SESSION_TTL_MS,
	now: number = Date.now(),
	onReap?: StaleSessionReaper,
): Promise<number> {
	const kv = getKv()
	let removed = 0
	for await (const entry of kv.list<ChatHubSessionRecord>({ prefix: sessionPrefix() })) {
		const record = entry.value
		if (record && now - record.lastUsedAt <= maxAgeMs) continue
		if (record && onReap) {
			try {
				await onReap(record)
			} catch {
				// Cloud reclamation is best-effort; drop the local binding regardless.
			}
		}
		await kv.delete(entry.key).catch(() => {})
		removed++
	}
	return removed
}

/**
 * Periodic cleanup without a host scheduler: the request path calls this, and
 * it runs a full sweep at most once per `SWEEP_INTERVAL_MS`. The stamp is a CAS
 * so concurrent requests never sweep in a herd. Entirely best-effort. An
 * optional `onReap` is forwarded to the sweep to reclaim upstream conversations.
 */
export async function maybeSweepChatHubSessions(
	now: number = Date.now(),
	onReap?: StaleSessionReaper,
): Promise<void> {
	try {
		const kv = getKv()
		const stamp = await kv.get<number>(sweepStampKey())
		if (typeof stamp.value === "number" && now - stamp.value < SWEEP_INTERVAL_MS) return
		const claimed = await kv.atomic().check(stamp).set(sweepStampKey(), now).commit()
		if (!claimed.ok) return
		await sweepStaleChatHubSessions(CHATHUB_SESSION_TTL_MS, now, onReap)
	} catch {
		// Cleanup is opportunistic; a failed pass is retried on the next request.
	}
}
