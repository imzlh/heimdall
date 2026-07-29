import type { Channel } from "../../types/channel.ts"
import type { WireProtocol } from "../../types/protocol.ts"
import type { ChannelCapabilities } from "../../types/capability.ts"
import { MODELS_CACHE_TTL_MS, PROXY_CONTROL_PLANE_TIMEOUT_MS } from "../../config/constants.ts"
import { listChannels } from "../../store/channels.ts"
import { listCapabilities } from "../../store/capabilities.ts"
import { effectiveModels, mapRequestedModel } from "../compat.ts"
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

/** Union of every model a single channel can serve across both protocols. */
export function channelModels(
	channel: Channel,
	caps: ChannelCapabilities | undefined,
): string[] {
	const upstreamModels = new Set<string>()
	for (const protocol of PROTOCOLS) {
		for (const raw of effectiveModels(channel, protocol, caps)) {
			const model = normalizeModelId(raw)
			if (model) upstreamModels.add(model)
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
	/** Models exposed to clients: union across ENABLED channels. */
	public: string[]
	/** Every known model across ALL channels (admin view), enabled or not. */
	admin: string[]
}

async function buildCatalog(): Promise<ModelCatalog> {
	const [channelsResult, capabilitiesResult] = await Promise.allSettled([
		listChannels(),
		listCapabilities(),
	])
	if (channelsResult.status === "rejected") throw channelsResult.reason
	if (capabilitiesResult.status === "rejected") throw capabilitiesResult.reason
	const channels = channelsResult.value
	const capsMap = capabilitiesResult.value
	const pub = new Set<string>()
	const adm = new Set<string>()
	for (const channel of channels) {
		for (const model of channelModels(channel, capsMap.get(channel.id))) {
			adm.add(model)
			if (channel.enabled) pub.add(model)
		}
	}
	// Unlike the legacy gateway we do NOT fabricate a default "gpt-4o" entry when
	// empty — an empty catalog honestly reflects "no channels can serve anything".
	return { public: [...pub].sort(), admin: [...adm].sort() }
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
