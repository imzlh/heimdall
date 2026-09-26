import { getKv } from "../../src/store/kv.ts"
import type { ChatHubThrottling } from "./protocol/mod.ts"

/**
 * Cached ChatHub quota snapshot — plugin-owned state.
 *
 * ChatHub has no monetary balance. What it does report, for free, on every
 * turn's terminal frame is a `throttling` block: per-conversation message
 * counters plus a `metering` table of each capability's remaining allowance
 * (LLMOnly, ImageGeneration, ClaudeOpusQuery, …). A `remainingAllowance` of 0
 * means that capability is hard-disabled for the account, not merely throttled.
 *
 * We stash the freshest snapshot per channel here so the balance query can show
 * it without spending a real turn to fetch it. The plugin owns this key-space
 * entirely (`["chathub", "metering", …]`); the host is never modified for it.
 */
export interface ChatHubMeteringSnapshot {
	/** Capability → remaining allowance, flattened from the metering table. */
	allowances: Record<string, number>
	/** Messages used in the (most recent) conversation, if reported. */
	messagesUsed?: number
	/** Per-conversation message cap, if reported. */
	messagesMax?: number
	/** Epoch ms this snapshot was captured. */
	capturedAt: number
}

const meteringKey = (channelId: string) => ["chathub", "metering", channelId] as const

/** Flatten the throttling metering table into a plain capability→number map. */
function allowancesOf(throttling: ChatHubThrottling): Record<string, number> {
	const out: Record<string, number> = {}
	const metering = throttling.metering
	if (metering && typeof metering === "object") {
		for (const [name, entry] of Object.entries(metering)) {
			const value = entry?.remainingAllowance
			if (typeof value === "number" && Number.isFinite(value)) out[name] = value
		}
	}
	return out
}

/**
 * Persist the freshest quota snapshot for a channel after a turn reported one.
 * Best-effort: a write failure only means the balance column lags a turn, never
 * that the answer already returned is affected.
 */
export async function recordChatHubMetering(
	channelId: string,
	throttling: ChatHubThrottling | undefined,
	now: number = Date.now(),
): Promise<void> {
	if (!channelId || !throttling) return
	const allowances = allowancesOf(throttling)
	const messagesUsed = typeof throttling.numUserMessagesInConversation === "number"
		? throttling.numUserMessagesInConversation
		: undefined
	const messagesMax = typeof throttling.maxNumUserMessagesInConversation === "number"
		? throttling.maxNumUserMessagesInConversation
		: undefined
	// Nothing worth storing (a frame with an empty throttling object).
	if (Object.keys(allowances).length === 0 && messagesUsed === undefined) return
	try {
		await getKv().set(
			meteringKey(channelId),
			{
				allowances,
				messagesUsed,
				messagesMax,
				capturedAt: now,
			} satisfies ChatHubMeteringSnapshot,
		)
	} catch {
		// Non-fatal; the next turn refreshes it.
	}
}

/** Read the cached quota snapshot for a channel, or null when none/unreadable. */
export async function getChatHubMetering(
	channelId: string,
): Promise<ChatHubMeteringSnapshot | null> {
	try {
		const entry = await getKv().get<ChatHubMeteringSnapshot>(meteringKey(channelId))
		return entry.value ?? null
	} catch {
		return null
	}
}

/**
 * Capabilities surfaced first in the one-line summary. The account's core
 * quotas lead; everything else (mostly zero-allowance reserved pools) trails in
 * alphabetical order so the column stays glanceable.
 */
const PRIORITY = [
	"LLMOnly",
	"ReasoningModelTurnUsage",
	"ClaudeOpusQuery",
	"ImageGeneration",
	"GraphicArt",
	"CodeInterpreter",
	"FileReference",
	"WXPAgentMode",
]

/**
 * Render a snapshot into the balance column's `summary` line. Shows the leading
 * capabilities with a non-trivial or core allowance, e.g.
 * "LLMOnly 100 · ImageGeneration 100 · ClaudeOpusQuery 75 · 会话 3/600".
 */
export function formatMeteringSummary(snapshot: ChatHubMeteringSnapshot): string {
	const names = Object.keys(snapshot.allowances)
	const ordered = [
		...PRIORITY.filter((name) => name in snapshot.allowances),
		...names.filter((name) => !PRIORITY.includes(name)).sort(),
	]
	// Drop the long tail of zero-allowance reserved pools unless they are core;
	// a zero on a core capability is meaningful (hard-disabled) and kept.
	const parts: string[] = []
	for (const name of ordered) {
		const value = snapshot.allowances[name]
		if (value === 0 && !PRIORITY.includes(name)) continue
		parts.push(`${name} ${value}`)
	}
	if (snapshot.messagesUsed !== undefined && snapshot.messagesMax !== undefined) {
		parts.push(`会话 ${snapshot.messagesUsed}/${snapshot.messagesMax}`)
	}
	return parts.length > 0 ? parts.join(" · ") : "无额度数据"
}
