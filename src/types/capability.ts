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
	/**
	 * `/v1/files`, probed separately from every inference endpoint.
	 *
	 * Its own bit for the same reason `imageEdits` is: plenty of OpenAI-compatible
	 * relays implement chat and nothing else, so `chat: true` is no evidence for
	 * this one. Assumed absent until an upstream answers, because the cost of
	 * guessing wrong is a failed upload in the middle of a reply the reader is
	 * already watching arrive.
	 */
	files?: boolean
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

/**
 * What one model says about its own limits, as published by the model listing.
 *
 * A VENDOR EXTENSION, exactly like `ModelModality`. OpenAI's `/v1/models` defines
 * only `{id, object, created, owned_by}`; a context length appears under several
 * different names across OpenRouter-shaped, vLLM, and Ollama-shaped listings and
 * is absent from most. Absence therefore means "this upstream says nothing",
 * never "this model has no window", and consumers must fall back to their own
 * default rather than treating it as zero.
 */
export interface ModelLimits {
	/**
	 * Total context window in tokens, input and output together.
	 *
	 * Stored as published, without trusting it to be sane: an aggregator may
	 * advertise a window the underlying model does not have. Consumers apply their
	 * own floor and headroom rather than sending a prompt sized to this number.
	 */
	contextTokens?: number
	/** Declared maximum completion length, when published separately. */
	maxOutputTokens?: number
}

/**
 * Stable machine token for why a protocol probe could not confirm the upstream.
 *
 * `error` alone is prose written for a human and has already been reworded once;
 * the admin UI cannot switch on it without breaking the next time the wording
 * improves, so a rejected save could only ever say "探测不可达" and left the
 * operator guessing between a wrong key, a spent quota, and a WAF that refuses
 * probe-shaped requests. This token is the part that is safe to branch on.
 *
 * Explanation only — NEVER an authorization input. In particular, this codebase
 * maps HTTP 403 onto the same `unauthorized` verdict as 401 (see `classifyPost`
 * in `core/probe/capability.ts`), so `auth_rejected` covers both "the credential
 * is wrong" and "the origin/WAF rejected the probe request itself". Those two
 * demand opposite decisions from an operator, which is exactly why the
 * manual-override eligibility in `core/probe/save.ts` must keep deciding on
 * "manual `models` + `onlyEndpoint` are declared" alone. Narrowing the override
 * to a code subset would lock out the WAF case — the one case a manual
 * declaration exists for — with no operator-visible way back.
 */
export type ProbeFailureCode =
	/** Credential accepted, upstream declared its quota or balance spent for now. */
	| "quota_exhausted"
	/** 401/403 on inference endpoints: a bad credential OR an origin refusing the probe. */
	| "auth_rejected"
	/** Endpoints answered, but never with something shaped like a completion. */
	| "no_usable_completion"
	/** Inference endpoints could not be reached at all, or gave no usable verdict. */
	| "endpoints_unreachable"
	/** The probe itself never finished: timed out, aborted, or threw. */
	| "probe_incomplete"
	/** A trusted plugin health hook declared this protocol unusable. */
	| "plugin_unhealthy"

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
	/**
	 * Per-model published limits, keyed like `modelModalities` and sparse for the
	 * same reason: only models whose listing entry carried a usable number get a
	 * key, and a missing key is indistinguishable from a snapshot taken before
	 * limits were captured. Both mean unknown.
	 */
	modelLimits?: Record<string, ModelLimits>
	/**
	 * The listing could not be read this sweep, as distinct from being read and
	 * found empty.
	 *
	 * Transient by nature — a network blip, a 429 on the listing, a body over the
	 * size cap, unparseable JSON, or a 200 in a wrapper shape this gateway does not
	 * recognize. Recorded so `probeChannel` can carry the previous `models` forward
	 * instead of publishing an empty catalogue for a channel that is still serving:
	 * without it, one failed GET removed every model from `/v1/models` and made
	 * every request 503 until the next successful sweep, on a channel whose
	 * inference endpoints had just probed fine.
	 */
	modelsUnreadable?: boolean
	/** Error summary when the protocol probe failed outright. */
	error?: string
	/**
	 * Machine-readable companion to `error`, present whenever `error` is.
	 *
	 * Kept beside the prose rather than replacing it: the upstream's own words are
	 * the part an operator acts on, and the code is the part a UI branches on.
	 * Optional because snapshots written before this field existed have none, and
	 * absence must read as "unclassified", never as a specific cause.
	 */
	errorCode?: ProbeFailureCode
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
	/**
	 * Whether the channel's configured custom model catalogue could be read, and
	 * why not when it could not.
	 *
	 * Persisted because a failed plugin catalogue is deliberately non-fatal for
	 * routing — `mergePluginModels` simply leaves `/v1/models` alone — so the only
	 * trace it ever left was its absence. A channel pointed at a panel that
	 * answers 403, serves HTML, or sits behind a mistyped `models_path` therefore
	 * failed validation with "无 /v1/models 且未手动指定模型，无法枚举" and nothing
	 * else: the one field the operator had just configured was the cause, and the
	 * rejection never mentioned it.
	 *
	 * `error` is stored exactly as `discoverChannelModels` produced it, already
	 * redacted by exact secret value. It must never be re-derived from raw
	 * upstream text here, or a panel token would reach the admin API.
	 */
	modelDiscovery?: {
		pluginId: string
		ok: boolean
		error?: string
	}
	/** Epoch ms when this snapshot was produced. */
	probedAt: number
	/** Top-level error summary, if probing could not run at all. */
	error?: string
}
