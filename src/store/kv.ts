/**
 * Deno KV access. A single connection is opened at startup and shared.
 * All KV key prefixes live here so the key-space is documented in one place.
 */

let kv: Deno.Kv | null = null

export const KV_KEYS = {
	channel: (id: string) => ["channels", id] as const,
	channelPrefix: () => ["channels"] as const,
	health: (id: string) => ["health", id] as const,
	healthPrefix: () => ["health"] as const,
	capability: (id: string) => ["capabilities", id] as const,
	capabilityPrefix: () => ["capabilities"] as const,
	settings: () => ["settings"] as const,
	/** Daily aggregate stats, keyed by ISO date (YYYY-MM-DD). */
	dailyStats: (date: string) => ["stats", "daily", date] as const,
	dailyStatsPrefix: () => ["stats", "daily"] as const,
	/** Daily per-model stats. */
	modelDailyStats: (date: string, model: string) => ["stats", "model_daily", date, model] as const,
	modelDailyPrefix: (date: string) => ["stats", "model_daily", date] as const,
	/** Namespaced scratch space handed to plugins. */
	plugin: (pluginId: string, channelId: string, key: string) =>
		["plugin", pluginId, channelId, key] as const,
	/** Per-channel check-in bookkeeping (last successful check-in time). */
	checkin: (channelId: string) => ["checkin", channelId] as const,
} as const

export async function initKv(path: string): Promise<Deno.Kv> {
	if (kv) return kv
	kv = await Deno.openKv(path)
	return kv
}

export function getKv(): Deno.Kv {
	if (!kv) throw new Error("KV not initialized — call initKv() during startup")
	return kv
}

/** For tests: inject an in-memory KV (Deno.openKv(":memory:")). */
export function setKvForTesting(instance: Deno.Kv): void {
	kv = instance
}
