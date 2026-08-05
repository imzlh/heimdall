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
	/**
	 * `images/edits`, probed separately from `images/generations`.
	 *
	 * Plenty of OpenAI-compatible relays implement generation and not editing, so
	 * `images` is no evidence for this one. Treating them as one capability made
	 * the gateway offer image editing it could not perform: every edit walked the
	 * failover chain to collect a 404, and the reader was told the edit failed for
	 * no stated reason.
	 */
	imageEdits?: boolean
	// Anthropic-style
	messages?: boolean
	// Shared (model listing)
	models?: boolean
}

/**
 * Modalities one model declares, as published by the upstream's model listing.
 *
 * This is a VENDOR EXTENSION. OpenAI's `/v1/models` defines only
 * `{id, object, created, owned_by}`; the `input_modalities`/`output_modalities`
 * pair follows the convention used by OpenRouter-shaped listings (the same
 * responses carry an `openrouter.slug` field). Most upstreams publish neither
 * field, so both are optional and their ABSENCE means "this upstream says
 * nothing about modalities" — never "this model supports none". Consumers must
 * treat absence as unknown and fall back to channel-level endpoint support, or
 * an upstream that publishes no modality data would appear to support nothing.
 *
 * Values are stored as free-form strings rather than a closed union: a vendor
 * may publish a modality this gateway has never heard of, and discarding it at
 * probe time would lose data that a later reader could interpret.
 */
export interface ModelModality {
	/** Declared input modalities, e.g. `["text", "image"]` for a vision model. */
	input?: string[]
	/** Declared output modalities, e.g. `["image"]` for an image generator. */
	output?: string[]
}

/** Probe outcome for one wire protocol on a channel. */
export interface ProbedProtocol {
	/** True when inference checks, or a same-origin health override, make this protocol usable. */
	reachable: boolean
	/** Per-endpoint existence detected during probing. */
	endpoints: EndpointSupport
	/** Models discovered via `/v1/models`, when that endpoint exists. */
	models?: string[]
	/**
	 * Per-model modalities, keyed by the same upstream model id that appears in
	 * `models`. Sparse by design: only models whose listing entry actually
	 * carried modality data get a key, so a missing key is indistinguishable
	 * from an older snapshot taken before modalities were captured — both mean
	 * unknown, which is the only safe reading.
	 *
	 * Kept alongside `models` rather than replacing it with richer objects
	 * because routing, `effectiveModels`, and the admin surfaces all consume
	 * that array as a plain id list.
	 */
	modelModalities?: Record<string, ModelModality>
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
