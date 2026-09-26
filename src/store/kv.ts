import { invokeBusinessCapability } from "../plugins/business/index.ts"

/**
 * Deno KV access. A single connection is opened at startup and shared.
 * All KV key prefixes live here so the key-space is documented in one place.
 */

let kv: Deno.Kv | null = null

export const KV_KEYS = {
	/** Persisted lifecycle state for dynamically managed plugins. */
	pluginLifecycle: (id: string) => ["plugins", "lifecycle", id] as const,
	pluginLifecyclePrefix: () => ["plugins", "lifecycle"] as const,
	channel: (id: string) => ["channels", id] as const,
	channelPrefix: () => ["channels"] as const,
	/** Outbound proxy definitions. Credentials stay separate from global settings. */
	proxy: (id: string) => ["proxies", id] as const,
	proxyPrefix: () => ["proxies"] as const,
	health: (id: string) => ["health", id] as const,
	protocolHealth: (id: string, protocol: "openai" | "anthropic") =>
		["health", id, protocol] as const,
	healthPrefix: () => ["health"] as const,
	capability: (id: string) => ["capabilities", id] as const,
	capabilityPrefix: () => ["capabilities"] as const,
	settings: () => ["settings"] as const,
	/** Daily aggregate stats, keyed by ISO date (YYYY-MM-DD). */
	dailyStats: (date: string) => ["stats", "daily", date] as const,
	dailyStatsPrefix: () => ["stats", "daily"] as const,
	/** Daily per-model stats. */
	modelDailyStats: (date: string, model: string) =>
		["stats", "model_daily", date, model] as const,
	modelDailyPrefix: (date: string) => ["stats", "model_daily", date] as const,
	/** Namespaced scratch space handed to plugins. */
	plugin: (pluginId: string, channelId: string, key: string) =>
		["plugin", pluginId, channelId, key] as const,
	/** Per-channel check-in bookkeeping (last successful check-in time). */
	checkin: (channelId: string) => ["checkin", channelId] as const,
	checkinPrefix: () => ["checkin"] as const,
	/** Last display-safe balance query state for a channel. */
	balance: (channelId: string) => ["balance", channelId] as const,
	balancePrefix: () => ["balance"] as const,
	/**
	 * Conversation→channel affinity: which channel served a conversation's
	 * earlier turns, so a stateful upstream (ChatHub) stays on the same account.
	 * Keyed by the caller's conversation id.
	 */
	routeAffinity: (conversationId: string) => ["route-affinity", conversationId] as const,
	/**
	 * Durable assistant notes about the user, one row per note. Global: the chat
	 * surface has no user identity to scope by, so there is no per-user variant.
	 */
	memory: (id: string) => ["memory", id] as const,
	memoryPrefix: () => ["memory"] as const,
} as const

type KvOpener = (path: string) => Promise<Deno.Kv>

function kvOpenError(path: string, cause: unknown): Error {
	const target = path === ":memory:" ? "the in-memory KV" : 'Deno KV at "' + path + '"'
	const filesystemHint = Deno.build.os === "windows" && path !== ":memory:"
		? " On Windows, avoid WSL/EXT4-mounted drives and use an NTFS path."
		: ""
	return new Error(
		"failed to open " + target + ". Refusing to fall back to volatile memory. " +
			"Ensure the data directory is writable and on a supported filesystem." +
			filesystemHint,
		{ cause },
	)
}

/**
 * Open (once) the shared KV connection. Never silently falls back to an
 * in-memory store: if the configured path cannot be opened we throw so startup
 * fails loudly rather than serving with volatile, data-losing storage.
 */
export async function initKv(path: string, opener: KvOpener = Deno.openKv): Promise<Deno.Kv> {
	if (kv) return kv
	if (!Deno.openKv) {
		throw new Error("KV is not enabled. Please specific --unstable-kv to run the app")
	}
	try {
		kv = await invokeBusinessCapability(
			"storage.kv.open",
			{ path },
			{ deadline: Date.now() + 10_000 },
			({ path }) => opener(path),
		)
	} catch (cause) {
		throw kvOpenError(path, cause)
	}
	return kv
}

export function getKv(): Deno.Kv {
	if (!kv) throw new Error("KV not initialized — call initKv() during startup")
	return kv
}

/** Close and release the shared connection (used during graceful shutdown). */
export function closeKv(): void {
	if (!kv) return
	try {
		kv.close()
	} finally {
		kv = null
	}
}

/** For tests: inject an in-memory KV (Deno.openKv(":memory:")). */
export function setKvForTesting(instance: Deno.Kv): void {
	kv = instance
}
