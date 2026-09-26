import type { Channel } from "../../types/channel.ts"
import type { WireProtocol } from "../../types/protocol.ts"
import type { ChannelCapabilities, EndpointSupport, ModelLimits } from "../../types/capability.ts"
import { MODELS_CACHE_TTL_MS, PROXY_CONTROL_PLANE_TIMEOUT_MS } from "../../config/constants.ts"
import { listChannels } from "../../store/channels.ts"
import { listCapabilities } from "../../store/capabilities.ts"
import {
	canServeModel,
	channelModelOutputModalitySupport,
	chatTargetFor,
	effectiveModels,
	isProtocolReachable,
	isServable,
	mapRequestedModel,
	modelSupportsOutputModality,
	protocolSupportsEndpoint,
} from "../compat.ts"
import { log } from "../../util/log.ts"
import { invokeBusinessCapability } from "../../plugins/business/index.ts"
import { TtlCache } from "./cache.ts"
import { normalizeModelId } from "./normalize.ts"

/**
 * Model discovery / catalog aggregation.
 *
 * Source of truth is the PROBED capabilities persisted at save time (plus any
 * manual overrides), surfaced through `compat.effectiveModels`. We deliberately
 * do NOT re-fetch `/v1/models` here — that lives in the probe, and duplicating
 * it would re-introduce the scattered fetch logic the rewrite is removing. A
 * fresh listing is obtained by re-probing the channel (save / background
 * probe), which then invalidates this catalog.
 */

const PROTOCOLS: readonly WireProtocol[] = ["openai", "anthropic"]

/**
 * Conservative model-id evidence for generators on OpenAI-compatible listings
 * that publish no modality metadata. The boundary characters matter: `fluxion`
 * is not FLUX and `image-embedding` must not be promoted merely for containing
 * the word image. Unknown custom ids stay available for an explicit admin pin,
 * but are never selected automatically.
 */
const IMAGE_MODEL_ID_HINTS = [
	/(?:^|[\/._:-])dall-e(?:$|[\/._:-])/i,
	/(?:^|[\/._:-])gpt-image(?:$|[\/._:-])/i,
	/(?:^|[\/._:-])imagen(?:$|[\/._:-])/i,
	/(?:^|[\/._:-])flux(?:$|[\/._:-])/i,
	/(?:^|[\/._:-])stable-(?:diffusion|image)(?:$|[\/._:-])/i,
	/(?:^|[\/._:-])sdxl(?:$|[\/._:-])/i,
	/(?:^|[\/._:-])seedream(?:$|[\/._:-])/i,
	/(?:^|[\/._:-])ideogram(?:$|[\/._:-])/i,
	/(?:^|[\/._:-])recraft(?:$|[\/._:-])/i,
	/(?:^|[\/._:-])qwen-image(?:$|[\/._:-])/i,
]

export function modelIdLooksLikeImageGenerator(model: string): boolean {
	return IMAGE_MODEL_ID_HINTS.some((pattern) => pattern.test(model))
}

/**
 * Ids that name an editor specifically, for the same modality-free listings.
 *
 * Separate from the generator hints because the two sets are not the same: a
 * relay may expose `image-editor` or `seededit` and no generator id at all.
 * Checked only for the edit list, where the endpoint bit has already established
 * that the channel edits — so the id only has to distinguish which of that
 * channel's models is the editor, not whether editing exists.
 */
const IMAGE_EDIT_MODEL_ID_HINTS = [
	/(?:^|[\/._:-])(?:image[-_]?)?edit(?:s|or|ing)?(?:$|[\/._:-])/i,
	/(?:^|[\/._:-])seededit(?:$|[\/._:-])/i,
	/(?:^|[\/._:-])kontext(?:$|[\/._:-])/i,
	/(?:^|[\/._:-])inpaint(?:ing)?(?:$|[\/._:-])/i,
]

export function modelIdLooksLikeImageEditor(model: string): boolean {
	return modelIdLooksLikeImageGenerator(model) ||
		IMAGE_EDIT_MODEL_ID_HINTS.some((pattern) => pattern.test(model))
}

/**
 * Can this channel actually carry a conversation over `protocol`?
 *
 * Answered through the same `chooseTarget` the router uses, so the catalogue and
 * `resolveRoute` cannot disagree about it. Endpoint support alone is not the
 * question: an OpenAI channel with only `/responses`, or an Anthropic one reached
 * by conversion, serves chat perfectly well, while one left with `chat: false`
 * and nothing but image endpoints serves none at all.
 *
 * Without this the catalogue advertised the second kind. A relay serving grok
 * probed as `models: true, images: true, chat: false`, which is `reachable`, so
 * every model it listed entered the chat picker — and every request for one was
 * refused by `resolveRoute` before any upstream was contacted. The reader saw a
 * model, chose it, and got a 503 in a millisecond with nothing tried and nothing
 * excluded, which reads as the gateway lying about what it serves rather than as
 * a probe verdict.
 */
export function channelServesChat(
	channel: Channel,
	protocol: WireProtocol,
	caps: ChannelCapabilities | undefined,
): boolean {
	const manual = channel.compat[protocol]
	if (!isServable(manual)) return false
	return chatTargetFor(protocol, manual, caps?.[protocol]) !== undefined
}

/** Narrows which of a channel's protocols may contribute models. */
export interface ProtocolFilter {
	/**
	 * Skip protocols whose probe snapshot says unreachable. Routing already
	 * refuses these, so a catalogue built without this advertises models that
	 * answer 503.
	 */
	requireReachable?: boolean
	/** Only count protocols exposing this endpoint (e.g. `images`). */
	requireEndpoint?: keyof EndpointSupport
	/**
	 * Drop individual models the upstream declared incapable of producing this
	 * output modality (e.g. `image`).
	 *
	 * Endpoint support is channel-wide and therefore too coarse on its own: an
	 * upstream can expose `/images/generations` while only one of the models it
	 * serves can generate an image, and offering the others costs the user a
	 * round trip to be told no. Models the upstream said nothing about are kept —
	 * see `modelOutputModalitySupport`.
	 */
	requireOutputModality?: string
}

function protocolAllowed(
	channel: Channel,
	protocol: WireProtocol,
	caps: ChannelCapabilities | undefined,
	filter: ProtocolFilter,
): boolean {
	if (filter.requireReachable && !isProtocolReachable(protocol, caps)) return false
	if (
		filter.requireEndpoint &&
		!protocolSupportsEndpoint(channel, protocol, filter.requireEndpoint, caps)
	) return false
	return true
}

/**
 * Union of every model a single channel can serve across both protocols.
 *
 * `filter` restricts which protocols count. It deliberately does not default to
 * filtering: the admin view wants the unrestricted union so an operator can
 * still see a model whose channel is currently failing.
 */
export function channelModels(
	channel: Channel,
	caps: ChannelCapabilities | undefined,
	filter: ProtocolFilter = {},
): string[] {
	const upstreamModels = new Set<string>()
	for (const protocol of PROTOCOLS) {
		if (!protocolAllowed(channel, protocol, caps, filter)) continue
		for (const raw of effectiveModels(channel, protocol, caps)) {
			const model = normalizeModelId(raw)
			if (!model) continue
			// Checked against the upstream id, which is what the listing described.
			if (
				filter.requireOutputModality &&
				!modelSupportsOutputModality(
					channel,
					protocol,
					model,
					filter.requireOutputModality,
					caps,
				)
			) continue
			upstreamModels.add(model)
		}
	}

	// The catalog contains client-visible ids. Include configured aliases only
	// when their one-step mapping points at a model this channel can actually
	// serve; omit dangling aliases and model ids shadowed by an invalid mapping.
	const requestedModels = new Set([
		...upstreamModels,
		...Object.keys(channel.modelMap ?? {}).flatMap((model) => normalizeModelId(model) ?? []),
	])
	return [...requestedModels].filter((model) =>
		upstreamModels.has(mapRequestedModel(channel, model))
	)
}

export interface ModelCatalog {
	/** Models exposed to clients: union across ENABLED, reachable channels. */
	public: string[]
	/** Every known model across ALL channels (admin view), enabled or not. */
	admin: string[]
	/**
	 * Subset of `public` usable for conversation: everything except models an
	 * upstream declared as producing something other than text. A dedicated image
	 * generator cannot hold a conversation, so offering it as a chat model is an
	 * offer that cannot be taken.
	 */
	chat: string[]
	/**
	 * Conservative subset of `public` safe for automatic image generation:
	 * served by an image endpoint and confirmed by output-modality metadata or a
	 * well-known image-generator model id. Channel-level endpoint support alone
	 * must not turn every unknown chat model into an image generator.
	 */
	images: string[]
	/**
	 * Reachable models routable to an image endpoint, including modality-unknown
	 * custom ids. Only an administrator's explicit pin may use this wider list.
	 */
	imageCandidates: string[]
	/**
	 * Image models whose channel also answered on `images/edits`.
	 *
	 * Separate from `images` because editing is a different endpoint that plenty
	 * of relays do not implement. An empty list means the gateway can generate but
	 * not edit, and the image tool must not offer editing at all — promising an
	 * edit it cannot perform costs the reader a full round trip to discover.
	 */
	imageEdits: string[]
	/** Image models each channel serves, for same-origin preference. */
	imagesByChannel: Map<string, string[]>
	/** Image-edit models each channel serves, kept separate from generators. */
	imageEditsByChannel: Map<string, string[]>
	/** Explicit-pin candidates each channel can route to its image endpoint. */
	imageCandidatesByChannel: Map<string, string[]>
	/** Channels serving each chat-capable model, for the same purpose. */
	channelsByModel: Map<string, string[]>
	/**
	 * Published limits per model, merged across the channels that serve it.
	 *
	 * Sparse: only models whose listing entry carried a usable number appear, and a
	 * missing key means no upstream said anything — which consumers must read as
	 * unknown and answer with their own default, never as zero.
	 *
	 * When two channels publish different windows for the same model id, the
	 * SMALLER is kept. Either channel may serve the request, so the catalogue can
	 * only promise what the least capable of them accepts; taking the larger would
	 * size a prompt that one of the two routes rejects.
	 */
	modelLimits: Map<string, ModelLimits>
}

/**
 * Prefer the reachability-filtered list, but never hand back an empty
 * catalogue when something was actually configured.
 *
 * A probe misfire or a transient outage would otherwise blank the model picker,
 * which reads as a broken product rather than as a degraded upstream. Serving
 * the stale entry keeps the page usable; the request may still fail, but it
 * fails with a routing error the user can act on instead of an empty page with
 * nothing to select. The warn is the signal that routing and discovery
 * disagree, which is the condition worth investigating.
 */
function preferReachable(filtered: Set<string>, unfiltered: Set<string>, scope: string): string[] {
	if (filtered.size > 0 || unfiltered.size === 0) return [...filtered].sort()
	log.warn("model catalog reachability filter emptied a non-empty catalog, serving unfiltered", {
		scope,
		models: unfiltered.size,
	})
	return [...unfiltered].sort()
}

/**
 * The smaller of two optional numbers, or whichever one is defined.
 *
 * Undefined means "this channel published nothing", which is not a claim that the
 * limit is small — so it must never win a comparison against a real number.
 */
function minDefined(a: number | undefined, b: number | undefined): number | undefined {
	if (a === undefined) return b
	if (b === undefined) return a
	return Math.min(a, b)
}

/** Assemble the catalog from already-loaded channel + capability records. */
export function buildModelCatalog(
	channels: readonly Channel[],
	capsMap: ReadonlyMap<string, ChannelCapabilities>,
): ModelCatalog {
	const pub = new Set<string>()
	const pubUnfiltered = new Set<string>()
	const adm = new Set<string>()
	const images = new Set<string>()
	const imageCandidates = new Set<string>()
	/** Models on a channel whose images/edits endpoint actually answered. */
	const imageEdits = new Set<string>()
	const chatCapable = new Set<string>()
	/**
	 * The same set without the routability requirement.
	 *
	 * Kept so requiring routability can never empty the picker outright. It is the
	 * chat equivalent of `pubUnfiltered`, and for the same reason: a blank picker
	 * reads as a broken product, while a listed model whose request fails gives the
	 * reader an error they can act on.
	 */
	const chatCapableUnrouted = new Set<string>()
	/** Which channel serves each image model, for same-origin preference below. */
	const imagesByChannel = new Map<string, string[]>()
	const imageEditsByChannel = new Map<string, string[]>()
	const imageCandidatesByChannel = new Map<string, string[]>()
	/** Which channels serve each chat-capable model, for the same reason. */
	const channelsByModel = new Map<string, string[]>()
	/** Channels that serve a chat model but cannot route a conversation to it. */
	const unroutedByModel = new Map<string, string[]>()
	/** Published limits per model, narrowed to the smallest window on offer. */
	const modelLimits = new Map<string, ModelLimits>()
	for (const channel of channels) {
		const caps = capsMap.get(channel.id)
		// Read from every channel that lists the model, enabled or not, so a limit is
		// known as soon as it was published rather than only once routing agrees.
		for (const protocol of PROTOCOLS) {
			const published = caps?.[protocol]?.modelLimits
			if (!published) continue
			for (const [model, limits] of Object.entries(published)) {
				const existing = modelLimits.get(model)
				if (!existing) {
					modelLimits.set(model, limits)
					continue
				}
				// The smaller of the two, field by field: either channel may take the
				// request, so the catalogue can only promise what both accept.
				modelLimits.set(model, {
					...(minDefined(existing.contextTokens, limits.contextTokens) !== undefined
						? {
							contextTokens: minDefined(existing.contextTokens, limits.contextTokens),
						}
						: {}),
					...(minDefined(existing.maxOutputTokens, limits.maxOutputTokens) !== undefined
						? {
							maxOutputTokens: minDefined(
								existing.maxOutputTokens,
								limits.maxOutputTokens,
							),
						}
						: {}),
				})
			}
		}
		for (const model of channelModels(channel, caps)) {
			adm.add(model)
			if (channel.enabled) pubUnfiltered.add(model)
		}
		if (!channel.enabled) continue
		for (const model of channelModels(channel, caps, { requireReachable: true })) {
			pub.add(model)
		}
		// Image support is never inferred from the chat catalogue: offering a
		// text-only model as an image model costs the user a full round trip to
		// discover, so an unprobed or non-image channel contributes nothing here.
		// The channel-level endpoint bit is the floor, not the whole answer — an
		// upstream can advertise image generation for the channel while serving
		// mostly text-only models, so per-model modality data narrows it further
		// wherever the upstream published any.
		const channelImageCandidates = channelModels(channel, caps, {
			requireReachable: true,
			requireEndpoint: "images",
			requireOutputModality: "image",
		})
		for (const model of channelImageCandidates) {
			imageCandidates.add(model)
			imageCandidatesByChannel.set(channel.id, [
				...(imageCandidatesByChannel.get(channel.id) ?? []),
				model,
			])
			const upstreamModel = mapRequestedModel(channel, model)
			const confirmed = PROTOCOLS.some((protocol) =>
				isProtocolReachable(protocol, caps) &&
				protocolSupportsEndpoint(channel, protocol, "images", caps) &&
				canServeModel(channel, protocol, model, caps) &&
				channelModelOutputModalitySupport(
						channel,
						protocol,
						upstreamModel,
						"image",
						caps,
					) === "supported"
			)
			if (!confirmed && !modelIdLooksLikeImageGenerator(upstreamModel)) continue
			images.add(model)
			imagesByChannel.set(channel.id, [...(imagesByChannel.get(channel.id) ?? []), model])
		}
		// Editing is collected independently of generation. Some paid providers
		// expose `/images/edits` without `/images/generations`; nesting this inside
		// `channelImageCandidates` silently hid those valid editors. Conversely,
		// generation-only sources such as SenseNova never enter this list because
		// the edit endpoint bit is mandatory.
		for (
			const model of channelModels(channel, caps, {
				requireReachable: true,
				requireEndpoint: "imageEdits",
				requireOutputModality: "image",
			})
		) {
			// Narrowed the same way generation is, and for the same reason. The
			// endpoint bit is a property of the channel, not of the model, so on a
			// relay that publishes no modality data every model it lists — including
			// text-only ones — would qualify. The chosen editor is the first entry, so
			// a text model sorting ahead of the real one would spend the run's single
			// paid edit on a model that cannot edit.
			const upstreamModel = mapRequestedModel(channel, model)
			const confirmed = PROTOCOLS.some((protocol) =>
				isProtocolReachable(protocol, caps) &&
				protocolSupportsEndpoint(channel, protocol, "imageEdits", caps) &&
				canServeModel(channel, protocol, model, caps) &&
				channelModelOutputModalitySupport(
						channel,
						protocol,
						upstreamModel,
						"image",
						caps,
					) === "supported"
			)
			if (!confirmed && !modelIdLooksLikeImageEditor(upstreamModel)) continue
			imageEdits.add(model)
			imageEditsByChannel.set(channel.id, [
				...(imageEditsByChannel.get(channel.id) ?? []),
				model,
			])
		}
		// A dedicated image generator is not a conversational model: asking it for
		// a completion answers "model is not found", so listing it as a chat option
		// is an offer that cannot be taken. Only an upstream that published
		// modalities and omitted text can say so, which is why this collects the
		// models that ARE chattable rather than the ones that are not — a model no
		// upstream described stays chattable, and only an explicit denial from
		// every channel serving it removes it.
		//
		// Reachability is deliberately NOT required here. This set answers the
		// modality question alone and is intersected with the public list below,
		// which has already resolved reachability including its empty-catalogue
		// fallback. Filtering twice would let a probe misfire empty the chat picker
		// through this path after the fallback had just rescued it.
		//
		// Routability IS required, and it is a different question from reachability:
		// a channel can be reachable on its image endpoints alone, which makes it
		// live but unable to hold a conversation. That case has no honest listing —
		// the router refuses every request for such a model before contacting
		// anything, so offering it is offering a certain 503.
		//
		// But routability is answered from the same probe snapshot reachability is,
		// and in the real prober `reachable` is DERIVED from the endpoint bits, so
		// `reachable: false` implies every endpoint is false, which implies no chat
		// target resolves. Requiring it unconditionally therefore re-introduced the
		// double filter the paragraph above rejects, by another name: when a sweep
		// misfires on every channel, the fallback rescues `public` while this set
		// stays empty and the picker goes blank anyway. So the unrouted set is
		// collected alongside, and used only if requiring routability would empty
		// the picker outright.
		for (
			const model of channelModels(channel, caps, {
				requireOutputModality: "text",
			})
		) {
			// A dedicated generator on a metadata-poor listing is identified by its
			// model id. Do not put it in Chat merely because `text` was unknown, but
			// an upstream's explicit text-output declaration outranks name inference.
			const upstreamModel = mapRequestedModel(channel, model)
			const textConfirmed = PROTOCOLS.some((protocol) =>
				canServeModel(channel, protocol, model, caps) &&
				channelModelOutputModalitySupport(
						channel,
						protocol,
						upstreamModel,
						"text",
						caps,
					) === "supported"
			)
			if (!textConfirmed && modelIdLooksLikeImageGenerator(upstreamModel)) continue
			chatCapableUnrouted.add(model)
			if (PROTOCOLS.some((protocol) => channelServesChat(channel, protocol, caps))) {
				chatCapable.add(model)
				channelsByModel.set(model, [...(channelsByModel.get(model) ?? []), channel.id])
			} else {
				unroutedByModel.set(model, [...(unroutedByModel.get(model) ?? []), channel.id])
			}
		}
	}
	// Unlike the legacy gateway we do NOT fabricate a default "gpt-4o" entry when
	// empty — an empty catalog honestly reflects "no channels can serve anything".
	const publicModels = preferReachable(pub, pubUnfiltered, "public")
	// Both derived lists are intersected with whatever the public list ended up
	// being so they cannot contradict each other after a fallback.
	const servable = new Set(publicModels)
	const imageModels = [...images].filter((model) => servable.has(model)).sort()
	const candidateModels = [...imageCandidates].filter((model) => servable.has(model)).sort()
	const editableModels = [...imageEdits].filter((model) => servable.has(model)).sort()
	// Routability filtered the picker down to nothing while models exist that a
	// reader could otherwise pick. That is the probe-misfire shape, not an
	// images-only channel: serve the unrouted set so the page stays usable, and let
	// the request fail with a routing error the reader can act on.
	//
	// `channelsByModel` is completed from the unrouted map in that case, because
	// image-model ordering reads it to prefer a channel already serving the
	// conversation; leaving it empty would silently disable that preference for
	// exactly the models being served through this fallback.
	const chatFiltered = publicModels.filter((model) => chatCapable.has(model))
	const chatUnrouted = publicModels.filter((model) => chatCapableUnrouted.has(model))
	const chatModels = chatFiltered.length > 0 || chatUnrouted.length === 0
		? chatFiltered
		: chatUnrouted
	if (chatModels === chatUnrouted) {
		log.warn("no channel can route a conversation, serving unrouted chat models", {
			models: chatUnrouted.length,
		})
		for (const model of chatUnrouted) {
			if (channelsByModel.has(model)) continue
			const unrouted = unroutedByModel.get(model)
			if (unrouted) channelsByModel.set(model, unrouted)
		}
	}
	return {
		public: publicModels,
		admin: [...adm].sort(),
		chat: chatModels,
		images: imageModels,
		imageCandidates: candidateModels,
		imageEdits: editableModels,
		imagesByChannel,
		imageEditsByChannel,
		imageCandidatesByChannel,
		channelsByModel,
		modelLimits,
	}
}

/**
 * Image models ordered to prefer one served by a channel that also serves
 * `chatModel`.
 *
 * Which image model runs a generation matters more than it appears. Picking any
 * entry means picking a channel, and a channel that merely advertises an images
 * endpoint is not necessarily one that works: a retired relay answering every
 * request with a status envelope still advertises the endpoint, and sorting
 * alphabetically is enough to select it for every generation. Preferring the
 * channel already holding the conversation reuses an origin and credential just
 * proven to answer, and keeps the image consistent with the model the reader
 * chose.
 *
 * Order, not filter: a channel with no image model of its own must still be able
 * to illustrate an answer using another channel's.
 */
function orderModelsForChat(
	models: string[],
	byChannel: ReadonlyMap<string, string[]>,
	catalog: ModelCatalog,
	chatModel: string,
): string[] {
	const channels = catalog.channelsByModel.get(chatModel)
	if (!channels || channels.length === 0) return models
	const sameOrigin = new Set<string>()
	for (const channelId of channels) {
		for (const model of byChannel.get(channelId) ?? []) sameOrigin.add(model)
	}
	if (sameOrigin.size === 0) return models
	return [
		...models.filter((model) => sameOrigin.has(model)),
		...models.filter((model) => !sameOrigin.has(model)),
	]
}

export function orderImageModelsForChat(catalog: ModelCatalog, chatModel: string): string[] {
	return orderModelsForChat(catalog.images, catalog.imagesByChannel, catalog, chatModel)
}

/** Edit-capable models, independently ordered from text-to-image generators. */
export function orderImageEditModelsForChat(catalog: ModelCatalog, chatModel: string): string[] {
	return orderModelsForChat(catalog.imageEdits, catalog.imageEditsByChannel, catalog, chatModel)
}

export function orderImageCandidatesForChat(catalog: ModelCatalog, chatModel: string): string[] {
	return orderModelsForChat(
		catalog.imageCandidates,
		catalog.imageCandidatesByChannel,
		catalog,
		chatModel,
	)
}

async function buildLegacyCatalog(): Promise<ModelCatalog> {
	const [channelsResult, capabilitiesResult] = await Promise.allSettled([
		listChannels(),
		listCapabilities(),
	])
	if (channelsResult.status === "rejected") throw channelsResult.reason
	if (capabilitiesResult.status === "rejected") throw capabilitiesResult.reason
	return buildModelCatalog(channelsResult.value, capabilitiesResult.value)
}

/**
 * Active catalog aggregation path. The core retains cache, deadline, and stale
 * fallback ownership while an installed catalog plugin may replace aggregation.
 */
async function buildCatalog(): Promise<ModelCatalog> {
	return await invokeBusinessCapability(
		"catalog.models",
		undefined,
		{ deadline: Date.now() + PROXY_CONTROL_PLANE_TIMEOUT_MS },
		() => buildLegacyCatalog(),
	)
}

const catalog = new TtlCache<ModelCatalog>(
	buildCatalog,
	MODELS_CACHE_TTL_MS,
	PROXY_CONTROL_PLANE_TIMEOUT_MS,
)

/**
 * Memoized membership set for a catalog snapshot.
 *
 * Held against the snapshot object rather than rebuilt per call: the caller is a
 * per-request path, and rebuilding a set of every configured model on each
 * request would make a bounded check cost more than the work it protects. The
 * entry dies with the snapshot when the TTL expires, so it cannot go stale.
 */
const knownModels = new WeakMap<ModelCatalog, Set<string>>()

function knownSet(snapshot: ModelCatalog): Set<string> {
	const cached = knownModels.get(snapshot)
	if (cached) return cached
	const set = new Set(snapshot.admin)
	knownModels.set(snapshot, set)
	return set
}

export function getModelCatalog(): Promise<ModelCatalog> {
	return catalog.get()
}

export async function getPublicModels(): Promise<string[]> {
	return (await catalog.get()).public
}

export async function getAdminModels(): Promise<string[]> {
	return (await catalog.get()).admin
}

/**
 * Is this model id one some channel is configured to serve?
 *
 * Answered against the admin list rather than the public one so a model whose
 * channel is disabled or currently unreachable still counts as configured. The
 * question being asked is "did an operator put this here", not "can it be served
 * right now".
 */
export async function isConfiguredModel(model: string): Promise<boolean> {
	const snapshot = await catalog.get()
	return knownSet(snapshot).has(model)
}

/**
 * Models offered for conversation, excluding any an upstream declared as
 * producing something other than text.
 *
 * Distinct from `getPublicModels`, which stays the full servable set: `/v1/models`
 * is a catalogue of everything a client may address across every endpoint, and an
 * image generator belongs in it. A chat model picker is a narrower question.
 */
export async function getChatModels(): Promise<string[]> {
	return (await catalog.get()).chat
}

/**
 * Models that can actually generate an image: served by a channel exposing image
 * generation, minus any the upstream declared text-only.
 */
export async function getImageModels(chatModel?: string): Promise<string[]> {
	const snapshot = await catalog.get()
	// Ordered when the caller says which model holds the conversation, so a
	// generation prefers the origin already answering for that conversation.
	return chatModel ? orderImageModelsForChat(snapshot, chatModel) : snapshot.images
}

/** Wider endpoint-routable list used only to validate an explicit admin pin. */
export async function getImageModelCandidates(chatModel?: string): Promise<string[]> {
	const snapshot = await catalog.get()
	return chatModel ? orderImageCandidatesForChat(snapshot, chatModel) : snapshot.imageCandidates
}

/** Models backed by a reachable `images/edits` endpoint. */
export async function getImageEditModels(chatModel?: string): Promise<string[]> {
	const snapshot = await catalog.get()
	return chatModel ? orderImageEditModelsForChat(snapshot, chatModel) : snapshot.imageEdits
}

/**
 * Whether any reachable channel can edit an existing image.
 *
 * False means the image tool must be offered as generation-only. `images/edits`
 * is a separate endpoint that many OpenAI-compatible relays answer with 404, so
 * this cannot be inferred from the ability to generate.
 */
export async function imageEditingAvailable(model?: string): Promise<boolean> {
	const snapshot = await catalog.get()
	if (snapshot.imageEdits.length === 0) return false
	return model === undefined ? true : snapshot.imageEdits.includes(model)
}

/** Call after any channel/capability mutation so the next read recomputes. */
export function invalidateModelCatalog(): void {
	catalog.invalidate()
}

/**
 * What any upstream published about one model's limits, or undefined for unknown.
 *
 * A discovery failure answers undefined rather than throwing: an unknown window
 * falls back to a family default, so a stalled catalogue costs a slightly
 * different trim rather than a failed reply.
 */
export async function publishedModelLimits(model: string): Promise<ModelLimits | undefined> {
	try {
		return (await catalog.get()).modelLimits.get(normalizeModelId(model) ?? model)
	} catch {
		return undefined
	}
}

/** Format a model list as an OpenAI `/v1/models` response body. */
export function toOpenAIModelList(models: string[]): {
	object: "list"
	data: Array<{ id: string; object: "model"; created: number; owned_by: string }>
} {
	return {
		object: "list",
		data: models.map((id) => ({ id, object: "model", created: 0, owned_by: "heimdall" })),
	}
}

/**
 * Stand-in creation date for catalog entries.
 *
 * The catalog is assembled from channel capability records, which carry model
 * ids and nothing else — no vendor release date is ever known here. The epoch
 * states that plainly, and is the same admission the OpenAI shape already makes
 * with `created: 0`. The current time is deliberately not used: it would assert
 * that every model was created at the moment the catalog was requested, and the
 * value would drift on every poll, so a client diffing or caching the listing
 * would see spurious changes.
 */
const UNKNOWN_CREATED_AT = "1970-01-01T00:00:00Z"

/** Format a model list as an Anthropic `/v1/models` response body. */
export function toAnthropicModelList(models: string[]): {
	data: Array<{ id: string; type: "model"; display_name: string; created_at: string }>
	has_more: boolean
	first_id: string | null
	last_id: string | null
} {
	return {
		data: models.map((id) => ({
			id,
			type: "model",
			// An Anthropic SDK reads `display_name` when rendering a model picker,
			// so omitting it leaves the chooser blank and the model unselectable.
			// The id is the only human-readable name the gateway actually holds,
			// and showing it is both truthful and sufficient to pick a model by.
			display_name: id,
			created_at: UNKNOWN_CREATED_AT,
		})),
		// The catalog is served whole from a single cached read, never sliced, so
		// every response is one complete page: there is no further page to fetch
		// and no cursor to resume from. A client that paginates on `has_more`
		// stops after this body instead of re-requesting the same list forever.
		has_more: false,
		// Anthropic's listing reports the range it returned; an empty catalog has
		// no bounds to report, so both ends are null rather than an empty string a
		// client might pass back as a real cursor.
		first_id: models.length > 0 ? models[0] : null,
		last_id: models.length > 0 ? models[models.length - 1] : null,
	}
}
