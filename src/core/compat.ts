import type { Channel, ProtocolCompat, ResolvedRoute } from "../types/channel.ts"
import type { ChannelCapabilities, EndpointSupport, ProbedProtocol } from "../types/capability.ts"
import {
	type CompatLevel,
	ENDPOINT_PROTOCOL,
	type EndpointKind,
	isModelListing,
	type WireProtocol,
} from "../types/protocol.ts"

/**
 * Pure compatibility logic. No IO. This is the SINGLE place that decides:
 *
 *   1. Is a channel servable / VALID for a given wire protocol?
 *   2. Can it serve a given model? (incl. the partial-inherits-OpenAI rule)
 *   3. Which upstream protocol/endpoint to use, and whether the inbound request
 *      must be format-converted to get there.
 *
 * Per user decision, a servable protocol must be ENUMERABLE — we must be able to
 * produce a concrete model list for it. There is no permissive "trust any
 * model" fallback. Channels that cannot be enumerated are rejected at save time
 * (see `validateChannel`). Inputs are the channel's static `compat` merged with
 * auto-probed `ChannelCapabilities`; manual `level/onlyEndpoint/models` are
 * advanced-mode overrides that win over probed data.
 */

export function otherProtocol(p: WireProtocol): WireProtocol {
	return p === "openai" ? "anthropic" : "openai"
}

/** Strip trailing slashes and a trailing `/v1`; undefined for empty input. */
export function normalizeBaseUrl(url: string | undefined): string | undefined {
	if (!url) return undefined
	const trimmed = url.trim().replace(/\/+$/, "")
	const normalized = trimmed.replace(/\/v1$/, "").replace(/\/+$/, "")
	return normalized.length > 0 ? normalized : undefined
}

/** Resolve a client-visible model id to the id expected by this channel. */
export function mapRequestedModel(channel: Channel, model: string): string {
	return channel.modelMap?.[model] ?? model
}

/** Declared with a base URL and not manually disabled (`none`). */
export function isServable(
	compat: ProtocolCompat | undefined,
): compat is ProtocolCompat {
	return !!compat && compat.level !== "none" && !!normalizeBaseUrl(compat.baseUrl)
}

/**
 * Does probed capability data leave this protocol usable?
 *
 * Reachability is protocol-scoped: on a split-origin channel a healthy sibling
 * must not make an explicitly failed protocol usable. An absent snapshot means
 * "never probed", which stays usable — a channel saved before any probe ran
 * would otherwise serve nothing at all.
 *
 * Both routing and model discovery decide protocol usability through this
 * predicate. When the two disagree the catalogue advertises models that every
 * request for is refused, which reads to a client as the gateway lying about
 * what it serves.
 */
export function isProtocolReachable(
	protocol: WireProtocol,
	caps: ChannelCapabilities | undefined,
): boolean {
	const probed = caps?.[protocol]
	return !probed || probed.reachable
}

/**
 * Does this protocol expose a specific endpoint, honouring manual overrides?
 *
 * Lets a caller ask for a concrete capability (image generation, embeddings)
 * rather than re-deriving the endpoint map, so a picker built from this cannot
 * drift from what the forwarder will actually accept.
 */
export function protocolSupportsEndpoint(
	channel: Channel,
	protocol: WireProtocol,
	endpoint: keyof EndpointSupport,
	caps: ChannelCapabilities | undefined,
): boolean {
	const manual = channel.compat[protocol]
	if (!isServable(manual)) return false
	return Boolean(effectiveEndpoints(protocol, manual, caps?.[protocol])[endpoint])
}

/** Manual override list, or probe-discovered list, for one protocol. */
function ownModels(
	channel: Channel,
	protocol: WireProtocol,
	caps: ChannelCapabilities | undefined,
): string[] {
	const manual = channel.compat[protocol]?.models
	if (manual && manual.length > 0) return manual
	const probed = caps?.[protocol]?.models
	if (probed && probed.length > 0) return probed
	return []
}

/**
 * Can we produce a concrete model list for this protocol?
 *   - OpenAI: needs a manual list OR a working `/v1/models` (probed models).
 *   - Anthropic: needs a manual list OR its own discovered models OR a
 *     servable+enumerable OpenAI sibling to inherit from.
 */
export function isEnumerable(
	channel: Channel,
	protocol: WireProtocol,
	caps: ChannelCapabilities | undefined,
): boolean {
	if (ownModels(channel, protocol, caps).length > 0) return true
	if (protocol === "anthropic") {
		return isServable(channel.compat.openai) && isEnumerable(channel, "openai", caps)
	}
	return false
}

/**
 * The concrete models a channel serves over `protocol`. Empty array means it
 * serves nothing (not servable or not enumerable — such channels are rejected
 * at save time, so this should not occur for persisted channels).
 */
export function effectiveModels(
	channel: Channel,
	protocol: WireProtocol,
	caps: ChannelCapabilities | undefined,
): string[] {
	if (!isServable(channel.compat[protocol])) return []
	const own = ownModels(channel, protocol, caps)
	if (own.length > 0) return own
	if (protocol === "anthropic" && isServable(channel.compat.openai)) {
		return ownModels(channel, "openai", caps) // inherit OpenAI's concrete list
	}
	return []
}

/**
 * Whether a model is known to support a modality.
 *
 *   - `supported`   — the upstream published modalities and this one is listed.
 *   - `unsupported` — the upstream published modalities and this one is NOT
 *     listed. A positive statement of absence, and strong enough to override the
 *     channel-level endpoint bit: a channel whose `/images/generations` route
 *     exists still cannot render an image with a text-only model.
 *   - `unknown`     — the upstream published nothing. Almost every OpenAI-spec
 *     upstream lands here, so this must defer to channel-level capability.
 */
export type ModalitySupport = "supported" | "unsupported" | "unknown"

/** Modality strings are compared case-insensitively; vendors differ on casing. */
function normalizeModalities(values: unknown): string[] | undefined {
	if (!Array.isArray(values)) return undefined
	const modalities: string[] = []
	for (const value of values) {
		// A non-string or blank entry is junk from an untrusted listing. Skipping it
		// keeps the rest of the array usable instead of discarding a real verdict.
		if (typeof value !== "string") continue
		const modality = value.trim().toLowerCase()
		if (modality) modalities.push(modality)
	}
	return modalities
}

/**
 * Resolve one model's support for an output modality from a probe snapshot.
 *
 * The absent case is the one that matters in production: an upstream that
 * publishes no modality data at all must fall through to channel capability, or
 * every such upstream would present an empty image picker despite generating
 * images perfectly well. Only a published list that omits the modality is
 * allowed to say "no".
 */
export function modelOutputModalitySupport(
	probed: ProbedProtocol | undefined,
	model: string,
	modality: string,
): ModalitySupport {
	const declared = normalizeModalities(probed?.modelModalities?.[model]?.output)
	// No entry, or an entry whose `output` the upstream never sent.
	if (!declared) return "unknown"
	// An entry present but describing nothing usable (empty, or all junk values)
	// is not a denial — it is an upstream that answered without saying anything.
	if (declared.length === 0) return "unknown"
	return declared.includes(modality.trim().toLowerCase()) ? "supported" : "unsupported"
}

/**
 * Does the modality data a channel published leave `model` able to produce
 * `modality` over `protocol`?
 *
 * Only an explicit denial excludes the model. Everything else defers, so this
 * can be combined with a channel-level endpoint check without ever narrowing a
 * list that has no modality data behind it.
 */
export function modelSupportsOutputModality(
	channel: Channel,
	protocol: WireProtocol,
	model: string,
	modality: string,
	caps: ChannelCapabilities | undefined,
): boolean {
	return channelModelOutputModalitySupport(channel, protocol, model, modality, caps) !==
		"unsupported"
}

/**
 * Resolve a served model's tri-state modality verdict through protocol-list
 * inheritance. Catalog building needs the distinction between `supported` and
 * `unknown`; the older boolean helper intentionally collapses those two for
 * compatibility checks.
 */
export function channelModelOutputModalitySupport(
	channel: Channel,
	protocol: WireProtocol,
	model: string,
	modality: string,
	caps: ChannelCapabilities | undefined,
): ModalitySupport {
	return modelOutputModalitySupport(modalitySource(channel, protocol, caps), model, modality)
}

/**
 * Which probe snapshot describes the models `protocol` actually serves.
 *
 * Mirrors the inheritance in `effectiveModels`: an Anthropic protocol serving
 * its OpenAI sibling's list must read that sibling's modality data too, or the
 * ids and the modalities describing them would come from different snapshots.
 */
function modalitySource(
	channel: Channel,
	protocol: WireProtocol,
	caps: ChannelCapabilities | undefined,
): ProbedProtocol | undefined {
	if (ownModels(channel, protocol, caps).length > 0) return caps?.[protocol]
	if (protocol === "anthropic" && isServable(channel.compat.openai)) return caps?.openai
	return caps?.[protocol]
}

/**
 * Can the channel serve `model` over `protocol`?
 *
 * A discovered catalogue is evidence for suggestions, not an exhaustive denial.
 * An explicit mapping is the operator's instruction to try its target even when
 * an incomplete `/models` response omitted it. Manual protocol models already
 * replace discovery through `effectiveModels`; keeping that path preserves the
 * configured protocol and endpoint checks performed by `explainRoute`.
 */
export function canServeModel(
	channel: Channel,
	protocol: WireProtocol,
	model: string,
	caps: ChannelCapabilities | undefined,
): boolean {
	if (Object.prototype.hasOwnProperty.call(channel.modelMap ?? {}, model)) return true
	return effectiveModels(channel, protocol, caps).includes(mapRequestedModel(channel, model))
}

/**
 * Effective level. Only meaningful for servable protocols.
 *   - manual override wins
 *   - OpenAI: `/v1/models` present => full, else partial
 *   - Anthropic: reachable => full
 */
export function deriveLevel(
	protocol: WireProtocol,
	manualLevel: CompatLevel | undefined,
	probed: ProbedProtocol | undefined,
): CompatLevel {
	if (manualLevel) return manualLevel
	if (probed?.reachable) {
		if (protocol === "openai") return probed.endpoints.models ? "full" : "partial"
		return "full"
	}
	return "partial"
}

// ---------------------------------------------------------------------------
// Save-time validation (probe-on-save reject rules)
// ---------------------------------------------------------------------------

/** Stable machine token for one save-time rejection. */
export type ValidationReasonCode =
	/** No protocol on the channel has a usable baseUrl. */
	| "no_base_url"
	/** The protocol was probed and nothing confirmed it reachable. */
	| "unreachable"
	/** Reachable, but no endpoint that can carry inference was confirmed. */
	| "no_inference_endpoint"
	/** Reachable, but the set of models it serves cannot be established. */
	| "not_enumerable"

/**
 * One rejection, decomposed.
 *
 * `errors` carries the same information as prose, and prose was all the save path
 * had: `save.ts` recovered the protocol by testing whether the message started
 * with "OpenAI", so a reworded message silently stopped attaching the probe's own
 * explanation, and translating the admin UI would have broken it outright. The
 * protocol and code are the parts callers are allowed to branch on.
 *
 * `protocol` is absent only for `no_base_url`, which is a verdict about the
 * channel rather than about one protocol.
 */
export interface ValidationReason {
	protocol?: WireProtocol
	code: ValidationReasonCode
	message: string
}

export interface ValidationResult {
	ok: boolean
	/**
	 * Human-readable rejections, in the same order as `details`. Kept as its own
	 * field, and kept in Chinese, because the admin UI and the existing tests both
	 * consume it directly; `details[].message` is the same string.
	 */
	errors: string[]
	details: ValidationReason[]
}

/**
 * Validate a channel against its probed capabilities. Used by the save flow to
 * 打回 (reject) misconfigured channels. Rules (user-specified):
 *
 *   1. An OpenAI source with no `/v1/models` and no manual model list cannot be
 *      enumerated → invalid OpenAI source, reject.
 *   2. An Anthropic source with no manual model list that is neither backed by
 *      an OpenAI sibling nor fully compatible (enumerable) → reject.
 *   3. At least one protocol must be servable.
 */
export function validateChannel(
	channel: Channel,
	caps: ChannelCapabilities | undefined,
): ValidationResult {
	const details: ValidationReason[] = []
	const reject = (code: ValidationReasonCode, message: string, protocol?: WireProtocol) => {
		details.push({ protocol, code, message })
	}
	const result = (): ValidationResult => ({
		ok: details.length === 0,
		errors: details.map((detail) => detail.message),
		details,
	})
	const oa = channel.compat.openai
	const an = channel.compat.anthropic

	if (!isServable(oa) && !isServable(an)) {
		reject("no_base_url", "渠道未配置任何可用协议的 baseUrl")
		return result()
	}

	if (isServable(oa)) {
		if (caps?.openai && !caps.openai.reachable) {
			reject("unreachable", "OpenAI 源探测不可达（baseUrl 或密钥无效），已打回", "openai")
		} else if (
			caps?.openai &&
			!hasInferenceEndpoint("openai", effectiveEndpoints("openai", oa, caps.openai))
		) {
			reject(
				"no_inference_endpoint",
				"OpenAI 源未探测到可用推理端点，请指定 onlyEndpoint，已打回",
				"openai",
			)
		} else if (!isEnumerable(channel, "openai", caps)) {
			reject(
				"not_enumerable",
				"OpenAI 源无 /v1/models 且未手动指定模型，无法枚举，已打回",
				"openai",
			)
		}
	}

	if (isServable(an)) {
		if (caps?.anthropic && !caps.anthropic.reachable) {
			reject("unreachable", "Anthropic 源探测不可达（baseUrl 或密钥无效），已打回", "anthropic")
		} else if (
			caps?.anthropic &&
			!hasInferenceEndpoint("anthropic", effectiveEndpoints("anthropic", an, caps.anthropic))
		) {
			reject(
				"no_inference_endpoint",
				"Anthropic 源未探测到可用推理端点，请指定 onlyEndpoint，已打回",
				"anthropic",
			)
		} else if (!isEnumerable(channel, "anthropic", caps)) {
			reject(
				"not_enumerable",
				"Anthropic 源未手动指定模型，且无完全兼容（可枚举）的 OpenAI 源可继承，已打回",
				"anthropic",
			)
		}
	}

	return result()
}

// ---------------------------------------------------------------------------
// Endpoint support + conversion capability
// ---------------------------------------------------------------------------

function defaultEndpoints(protocol: WireProtocol): EndpointSupport {
	return protocol === "openai" ? { chat: true } : { messages: true }
}

function hasInferenceEndpoint(protocol: WireProtocol, endpoints: EndpointSupport): boolean {
	return protocol === "openai"
		? Boolean(
			endpoints.chat || endpoints.completions || endpoints.responses || endpoints.embeddings ||
				endpoints.images || endpoints.imageEdits,
		)
		: Boolean(endpoints.messages)
}

function singleEndpoint(only: NonNullable<ProtocolCompat["onlyEndpoint"]>): EndpointSupport {
	switch (only) {
		case "chat":
			return { chat: true }
		case "completions":
			return { completions: true }
		case "messages":
			return { messages: true }
	}
}

/** Effective endpoint support: manual override -> probed -> optimistic default. */
export function effectiveEndpoints(
	protocol: WireProtocol,
	manual: ProtocolCompat,
	probed: ProbedProtocol | undefined,
): EndpointSupport {
	if (manual.onlyEndpoint) return singleEndpoint(manual.onlyEndpoint)
	// Once a probe has produced an endpoint map, an all-false map is meaningful:
	// it says the configured inference paths were observed missing. Falling back
	// to the optimistic chat/messages defaults here would let a separate health
	// URL (or a manual model list) route traffic to a known 404 endpoint.
	if (probed?.endpoints) {
		const inferenceKeys = protocol === "openai"
			? ["chat", "completions", "responses", "embeddings", "images", "imageEdits"]
			: ["messages"]
		// Older snapshots may only contain a model-listing bit. Preserve the
		// historical optimistic default in that case; an explicit inference key,
		// including `false`, is authoritative.
		if (inferenceKeys.some((key) => Object.hasOwn(probed.endpoints, key))) {
			return probed.endpoints
		}
	}
	return defaultEndpoints(protocol)
}

function supportedKinds(protocol: WireProtocol, ep: EndpointSupport): EndpointKind[] {
	const out: EndpointKind[] = []
	if (protocol === "openai") {
		if (ep.chat) out.push("openai.chat")
		if (ep.completions) out.push("openai.completions")
		if (ep.responses) out.push("openai.responses")
		if (ep.embeddings) out.push("openai.embeddings")
		if (ep.images || ep.imageEdits) out.push("openai.images")
		if (ep.models) out.push("openai.models")
	} else {
		if (ep.messages) out.push("anthropic.messages")
		if (ep.models) out.push("anthropic.models")
	}
	return out
}

/**
 * Conversions we can actually perform, as `inbound -> target` pairs. Identity
 * (inbound === target) is always allowed and omitted here.
 */
const SUPPORTED_CONVERSIONS: ReadonlyArray<[EndpointKind, EndpointKind]> = [
	["anthropic.messages", "openai.chat"],
	["openai.chat", "anthropic.messages"],
	["openai.chat", "openai.responses"],
]

export function conversionSupported(from: EndpointKind, to: EndpointKind): boolean {
	if (from === to) return true
	return SUPPORTED_CONVERSIONS.some(([a, b]) => a === from && b === to)
}

/**
 * Choose which upstream endpoint will serve an inbound request, given what the
 * upstream supports. Prefers serving the inbound endpoint natively; otherwise
 * picks a supported endpoint reachable by a known conversion. Returns undefined
 * when nothing works.
 */
function chooseTarget(
	inbound: EndpointKind,
	upstreamProtocol: WireProtocol,
	endpoints: EndpointSupport,
): EndpointKind | undefined {
	const supported = supportedKinds(upstreamProtocol, endpoints)
	if (ENDPOINT_PROTOCOL[inbound] === upstreamProtocol && supported.includes(inbound)) {
		return inbound
	}
	for (const [from, to] of SUPPORTED_CONVERSIONS) {
		if (from === inbound && supported.includes(to)) return to
	}
	return undefined
}

/**
 * Which upstream endpoint would serve a conversation over `protocol`, or
 * undefined when none can.
 *
 * Exported so model discovery can ask the routing question instead of
 * approximating it with endpoint bits. `resolveRoute` resolves chat through
 * `chooseTarget`, and a catalogue that decided the same thing any other way
 * drifts: the two disagreeing means advertising models whose every request is
 * refused before an upstream is contacted.
 */
export function chatTargetFor(
	protocol: WireProtocol,
	manual: ProtocolCompat,
	probed: ProbedProtocol | undefined,
): EndpointKind | undefined {
	const inbound: EndpointKind = protocol === "openai" ? "openai.chat" : "anthropic.messages"
	return chooseTarget(inbound, protocol, effectiveEndpoints(protocol, manual, probed))
}

/**
 * Why a channel/protocol pair could not serve a request.
 *
 * Each value names one of `explainRoute`'s rejection branches. They exist to be
 * reported: a refusal the gateway generates before contacting anything is the
 * one failure with no upstream message to relay, so unless the reason travels
 * with the 503 the client is told only that nothing was available. That reads as
 * a config or outage problem regardless of which of these actually happened, and
 * the four call for completely different fixes.
 */
export type RouteRefusal =
	/** The channel is switched off. */
	| "disabled"
	/** No usable `baseUrl` configured for this protocol. */
	| "unconfigured"
	/** The probe could not reach this protocol, or it reported an error. */
	| "unreachable"
	/** Reachable, but this protocol does not serve the requested model. */
	| "model_not_served"
	/** Serves the model, but exposes no endpoint that can carry this request. */
	| "no_endpoint"

/** A refusal, attributed to the protocol whose attempt produced it. */
export interface RouteRejection {
	protocol: WireProtocol
	reason: RouteRefusal
}

/**
 * Resolve how (or whether) a channel can serve an inbound inference request, and
 * when it cannot, why each protocol declined.
 *
 * `resolveRoute` is the same decision without the explanation. Both live here so
 * a caller reporting the reason and a caller acting on the verdict cannot drift:
 * a diagnostic that disagrees with the routing it describes is worse than none,
 * because it sends the reader after a problem that is not there.
 */
export function explainRoute(
	channel: Channel,
	inbound: EndpointKind,
	model: string,
	caps: ChannelCapabilities | undefined,
	preferredProtocol?: WireProtocol,
): { route: ResolvedRoute; rejections?: undefined } | {
	route: null
	rejections: RouteRejection[]
} {
	// Not a routing question: listing endpoints are aggregated across channels
	// rather than dispatched to one, so there is nothing to explain.
	if (isModelListing(inbound)) return { route: null, rejections: [] }

	const inboundProto = ENDPOINT_PROTOCOL[inbound]
	const order: WireProtocol[] = preferredProtocol
		? [preferredProtocol, otherProtocol(preferredProtocol)]
		: [inboundProto, otherProtocol(inboundProto)]

	// Reported once per protocol rather than once for the channel, because that is
	// how it is decided: a split-origin channel can be unreachable on one protocol
	// and merely missing the endpoint on the other.
	if (!channel.enabled) {
		return { route: null, rejections: order.map((protocol) => ({ protocol, reason: "disabled" })) }
	}

	const rejections: RouteRejection[] = []
	for (const upstreamProto of order) {
		const manual = channel.compat[upstreamProto]
		if (!isServable(manual)) {
			rejections.push({ protocol: upstreamProto, reason: "unconfigured" })
			continue
		}
		// Capability reachability is protocol-scoped. On split-origin channels a
		// healthy sibling must not make an explicitly failed protocol routable.
		const probed = caps?.[upstreamProto]
		if (!isProtocolReachable(upstreamProto, caps)) {
			rejections.push({ protocol: upstreamProto, reason: "unreachable" })
			continue
		}
		if (!canServeModel(channel, upstreamProto, model, caps)) {
			rejections.push({ protocol: upstreamProto, reason: "model_not_served" })
			continue
		}

		const endpoints = effectiveEndpoints(upstreamProto, manual, probed)
		const target = chooseTarget(inbound, upstreamProto, endpoints)
		if (!target) {
			// The grok failure. That relay probed `chat: false` with both image
			// endpoints live, so it was reachable and it did serve the model — every
			// check above passed, and the request was still refused here, with nothing
			// contacted and nothing to report. This is the reason worth naming.
			rejections.push({ protocol: upstreamProto, reason: "no_endpoint" })
			continue
		}

		return {
			route: {
				channel,
				upstreamProtocol: upstreamProto,
				level: deriveLevel(upstreamProto, manual.level, probed),
				baseUrl: normalizeBaseUrl(manual.baseUrl)!,
				requiresConversion: target !== inbound,
				target,
			},
		}
	}
	// A protocol the operator never configured is not a finding, it is the normal
	// shape of a single-protocol channel. Reporting it would put a line in every
	// diagnostic that the reader has to learn to skip, which is how a diagnostic
	// stops being read. Kept only when it is the whole story, since then the
	// absent configuration really is the answer.
	const substantive = rejections.filter((row) => row.reason !== "unconfigured")
	return { route: null, rejections: substantive.length > 0 ? substantive : rejections }
}

/**
 * Resolve how (or whether) a channel can serve an inbound inference request.
 * Prefers the inbound protocol natively; falls back to the other protocol with
 * conversion. Returns null when the channel cannot serve it. Not for
 * model-listing endpoints (those are aggregated, not routed).
 *
 * Use `explainRoute` where the reason for a refusal is worth reporting.
 */
export function resolveRoute(
	channel: Channel,
	inbound: EndpointKind,
	model: string,
	caps: ChannelCapabilities | undefined,
	preferredProtocol?: WireProtocol,
): ResolvedRoute | null {
	return explainRoute(channel, inbound, model, caps, preferredProtocol).route
}
