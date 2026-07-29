/**
 * Probed channel capabilities.
 *
 * Per user decision, capabilities are auto-detected when a channel is saved
 * (probe-on-save) rather than hand-declared. The manual `level/onlyEndpoint/
 * models` fields on `ProtocolCompat` survive only as advanced-mode overrides.
 *
 * `core/compat.ts` consumes these probed capabilities to derive the effective
 * level, supported endpoints, and model list used for routing.
 */

/** Which concrete endpoints an upstream actually exposes for a protocol. */
export interface EndpointSupport {
	// OpenAI-style
	chat?: boolean
	completions?: boolean
	responses?: boolean
	embeddings?: boolean
	images?: boolean
	// Anthropic-style
	messages?: boolean
	// Shared (model listing)
	models?: boolean
}

/** Probe outcome for one wire protocol on a channel. */
export interface ProbedProtocol {
	/** True when inference checks, or a same-origin health override, make this protocol usable. */
	reachable: boolean
	/** Per-endpoint existence detected during probing. */
	endpoints: EndpointSupport
	/** Models discovered via `/v1/models`, when that endpoint exists. */
	models?: string[]
	/** Error summary when the protocol probe failed outright. */
	error?: string
}

/** Full capability snapshot for a channel, persisted separately from health. */
export interface ChannelCapabilities {
	openai?: ProbedProtocol
	anthropic?: ProbedProtocol
	/** Last valid result from the configured trusted plugin health hook. */
	pluginHealth?: {
		pluginId: string
		healthy: boolean
		latencyMs?: number
		message?: string
		/** Origin selected as the plugin's probe scope (when known). */
		scopeOrigin?: string
	}
	/** Epoch ms when this snapshot was produced. */
	probedAt: number
	/** Top-level error summary, if probing could not run at all. */
	error?: string
}
