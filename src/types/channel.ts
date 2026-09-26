import type { CompatLevel, WireProtocol } from "./protocol.ts"
import type { PluginBinding } from "../plugins/api/index.ts"

export type UpstreamAuthMode = "bearer" | "api-key" | "x-api-key" | "none" | "custom"

/** Credential injection for one upstream protocol. The value always comes from Channel.apiKey. */
export interface UpstreamAuth {
	mode: UpstreamAuthMode
	/** Required for custom mode. Header names are validated by the admin API. */
	headerName?: string
	/** Optional HTTP auth scheme for custom mode, e.g. `Token`. */
	scheme?: string
}

/**
 * HTTP layout overrides for OpenAI-compatible providers with a non-standard
 * data-plane contract. Omitted fields preserve the normal `/v1` behavior.
 */
export interface ProtocolTransport {
	style?: "standard" | "azure"
	/** Path inserted between baseUrl and the operation path. Must be an absolute path. */
	basePath?: string
	/** Fixed `api-version` query value. It overrides a client-supplied value. */
	apiVersion?: string
	/** Default Azure deployment. Per-model Channel.modelMap entries take precedence. */
	deployment?: string
	/** Explicit upstream stream framing; omitted means ordinary SSE auto-detection. */
	streamFormat?: "sse" | "sse-single-line" | "ndjson"
	auth?: UpstreamAuth
}

/**
 * Per-protocol compatibility declaration for a channel.
 *
 * Minimum a user provides: a `baseUrl` (+ the channel's shared `apiKey`).
 * Everything else is auto-detected by probe-on-save. The `level`,
 * `onlyEndpoint`, and `models` fields are ADVANCED-MODE overrides only — when
 * present they take precedence over probed capabilities.
 */
export interface ProtocolCompat {
	/**
	 * Protocol-specific upstream base URL, e.g. `https://api.openai.com`.
	 * Trailing slashes (and a trailing `/v1`) are normalized away. Required for
	 * the protocol to be routable; absence is treated as `none`.
	 */
	baseUrl?: string
	/**
	 * ADVANCED override. When unset, the level is derived from probed
	 * capabilities (OpenAI: `/v1/models` present => `full`, else `partial`).
	 * Set to `none` to explicitly disable this protocol on the channel.
	 */
	level?: CompatLevel
	/**
	 * ADVANCED override. Explicit allow-list of model ids served via this
	 * protocol. When set it wins over probed/discovered models.
	 */
	models?: string[]
	/**
	 * ADVANCED override. Force the upstream to be treated as speaking only this
	 * single endpoint; other inbound shapes are converted into it. Normally the
	 * probed `EndpointSupport` is used instead.
	 */
	onlyEndpoint?: "chat" | "completions" | "messages"
	/** ADVANCED HTTP path/query/auth adaptation. */
	transport?: ProtocolTransport
}

export interface ChannelCompat {
	openai?: ProtocolCompat
	anthropic?: ProtocolCompat
}

/** Role-separated plugin wiring. Legacy fields remain readable during migration. */
export interface ChannelBindings {
	source?: PluginBinding
	middleware?: PluginBinding[]
	discovery?: PluginBinding[]
	health?: PluginBinding[]
	account?: PluginBinding[]
}

/**
 * A channel is one upstream provider account. Its capabilities are described
 * by `compat` (where to reach it) plus auto-probed capabilities, not by a
 * single rigid type.
 */
export interface Channel {
	id: string
	name: string
	/** Optional operator-facing description shown in the admin UI. */
	notes?: string
	enabled: boolean
	/** Higher value is preferred during selection (ties broken by id). */
	priority: number

	/** Upstream credential. NEVER serialized to admin clients in full. */
	apiKey: string
	/** Optional outbound proxy binding. Missing/disabled bindings fail closed. */
	proxyId?: string

	/** Per-protocol compatibility declarations (URL + advanced overrides). */
	compat: ChannelCompat

	/** Remap a requested model id -> the upstream model id. */
	modelMap?: Record<string, string>

	/** Health tuning overrides (fall back to global constants when unset). */
	cooldownMs?: number
	/** Treat upstream 401 as a temporary cooldown instead of a hard failure. */
	treat401AsCooldown?: boolean

	/** Plugin wiring (balance query, check-in, custom discovery, etc.). */
	bindings?: ChannelBindings
	pluginId?: string
	pluginExtra?: Record<string, unknown>
	checkinEnabled?: boolean

	createdAt: string
	updatedAt: string
}

/** A channel paired with which protocol/level it would serve for a request. */
export interface ResolvedRoute {
	channel: Channel
	/** Stable source binding selected by the capability-driven router. */
	source?: PluginBinding
	/** Operation handler declared by the selected source. */
	operation?: string
	/** The upstream protocol we will actually speak. */
	upstreamProtocol: WireProtocol
	level: CompatLevel
	/** Resolved upstream base URL for the chosen protocol. */
	baseUrl: string
	/** Whether the inbound request must be converted to reach this upstream. */
	requiresConversion: boolean
	/** Exact upstream endpoint selected by compatibility resolution. */
	target?: import("./protocol.ts").EndpointKind
}
