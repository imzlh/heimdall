import type { Channel } from "../../types/channel.ts"
import type { WireProtocol } from "../../types/protocol.ts"
import type { ChannelCapabilities, EndpointSupport } from "../../types/capability.ts"
import { MODELS_CACHE_TTL_MS, PROXY_CONTROL_PLANE_TIMEOUT_MS } from "../../config/constants.ts"
import { listChannels } from "../../store/channels.ts"
import { listCapabilities } from "../../store/capabilities.ts"
import {
	effectiveModels,
	isProtocolReachable,
	mapRequestedModel,
	modelSupportsOutputModality,
	protocolSupportsEndpoint,
} from "../compat.ts"
import { log } from "../../util/log.ts"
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
	 * Subset of `public` that can generate images: served by a channel exposing
	 * image generation, and not declared text-only by the upstream.
	 */
	images: string[]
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

/** Assemble the catalog from already-loaded channel + capability records. */
export function buildModelCatalog(
	channels: readonly Channel[],
	capsMap: ReadonlyMap<string, ChannelCapabilities>,
): ModelCatalog {
	const pub = new Set<string>()
	const pubUnfiltered = new Set<string>()
	const adm = new Set<string>()
	const images = new Set<string>()
	for (const channel of channels) {
		const caps = capsMap.get(channel.id)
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
		for (
			const model of channelModels(channel, caps, {
				requireReachable: true,
				requireEndpoint: "images",
				requireOutputModality: "image",
			})
		) {
			images.add(model)
		}
	}
	// Unlike the legacy gateway we do NOT fabricate a default "gpt-4o" entry when
	// empty — an empty catalog honestly reflects "no channels can serve anything".
	const publicModels = preferReachable(pub, pubUnfiltered, "public")
	// The image list is intersected with whatever the public list ended up being
	// so the two cannot contradict each other after a fallback.
	const servable = new Set(publicModels)
	return {
		public: publicModels,
		admin: [...adm].sort(),
		images: [...images].filter((model) => servable.has(model)).sort(),
	}
}

async function buildCatalog(): Promise<ModelCatalog> {
	const [channelsResult, capabilitiesResult] = await Promise.allSettled([
		listChannels(),
		listCapabilities(),
	])
	if (channelsResult.status === "rejected") throw channelsResult.reason
	if (capabilitiesResult.status === "rejected") throw capabilitiesResult.reason
	return buildModelCatalog(channelsResult.value, capabilitiesResult.value)
}

const catalog = new TtlCache<ModelCatalog>(
	buildCatalog,
	MODELS_CACHE_TTL_MS,
	PROXY_CONTROL_PLANE_TIMEOUT_MS,
)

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
 * Models that can actually generate an image: served by a channel exposing image
 * generation, minus any the upstream declared text-only.
 */
export async function getImageModels(): Promise<string[]> {
	return (await catalog.get()).images
}

/** Call after any channel/capability mutation so the next read recomputes. */
export function invalidateModelCatalog(): void {
	catalog.invalidate()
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
