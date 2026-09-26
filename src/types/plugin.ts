import type { Channel } from "./channel.ts"

/**
 * Plugin system types.
 *
 * Plugins are first-class extension points. Beyond the legacy balance/check-in,
 * they can participate in model discovery, health probing, and request/response
 * transformation. Every hook is optional; a plugin implements only what it needs.
 */

/** A configurable field a plugin exposes in the admin UI (per channel). */
export interface FieldDef {
	key: string
	label: string
	type: "text" | "password" | "number" | "boolean" | "select"
	required?: boolean
	placeholder?: string
	/** Options for `select` fields. */
	options?: Array<{ value: string; label: string }>
	/** Help text shown under the field. */
	hint?: string
}

/** Result of a balance query. */
export interface BalanceInfo {
	/** Remaining balance in the provider's native unit. */
	remaining?: number
	/** Total/granted amount, when known. */
	total?: number
	/** Currency or unit label, e.g. "USD", "credits". */
	unit?: string
	/** Raw provider payload for display/debugging. */
	raw?: unknown
	/** Free-form human summary for the UI. */
	summary?: string
}

/** Persisted, display-safe result of a channel balance query. */
export interface BalanceSnapshot {
	remaining?: number
	total?: number
	unit?: string
	summary?: string
	/** Last successful query time, epoch ms. */
	checkedAt?: number
	/** Last query attempt time, including failures, epoch ms. */
	lastAttemptAt: number
	lastError?: string
	/** Prevents an old credential/provider result from following edited config. */
	channelUpdatedAt: string
}

/** Result of a check-in attempt. */
export interface CheckinResult {
	success: boolean
	message?: string
	/** Reward amount, when reported. */
	reward?: number
}

/** Result of a custom health probe. */
export interface ProbeResult {
	healthy: boolean
	latencyMs?: number
	message?: string
}

/**
 * Execution context handed to plugin hooks. Carries the resolved credential
 * and channel info plus narrow capability handles (log, kv) — never the whole
 * app, to keep plugins testable and limit accidental coupling. Plugins run in
 * process and receive channel credentials, so only statically trusted code may
 * be registered; this context is not a security sandbox.
 */
export interface PluginContext {
	channel: Channel
	apiKey: string
	/** Effective base URL for the protocol the plugin cares about. */
	baseUrl?: string
	/** Native client for the channel's bound outbound proxy, when configured. */
	httpClient?: Deno.HttpClient
	/** Per-channel free-form plugin settings (validated against `fields`). */
	extra: Record<string, unknown>
	/** Cooperative cancellation for bounded plugin operations. */
	signal?: AbortSignal
	log: (msg: string, meta?: Record<string, unknown>) => void
	/** Scoped KV helpers for plugin persistence (namespaced by plugin id). */
	kv: {
		get<T>(key: string): Promise<T | null>
		set(key: string, value: unknown): Promise<void>
	}
}

/** A plugin definition. All hooks are optional. */
export interface Plugin {
	id: string
	name: string
	description?: string
	version?: string
	fields: FieldDef[]

	onLoad?(ctx: PluginContext): Promise<void> | void

	// --- Account management ---
	queryBalance?(ctx: PluginContext): Promise<BalanceInfo>
	doCheckin?(ctx: PluginContext): Promise<CheckinResult>

	// --- Routing participation ---
	/** Provide a custom model list (overrides/augments protocol discovery). */
	discoverModels?(ctx: PluginContext): Promise<string[]>
	/** Bounded control-plane health probe; a valid result overrides default reachability. */
	healthProbe?(ctx: PluginContext): Promise<ProbeResult>

	// --- Reserved data-plane interception hooks (not invoked by the proxy yet) ---
	transformRequest?(ctx: PluginContext, req: Request): Promise<Request> | Request
	transformResponse?(
		ctx: PluginContext,
		res: Response,
	): Promise<Response> | Response
	/** Intended to inject auth/signing after transformation once hook policy is defined. */
	signRequest?(ctx: PluginContext, req: Request): Promise<Request> | Request
}
