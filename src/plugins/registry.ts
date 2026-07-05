import type { BalanceInfo, CheckinResult, FieldDef, Plugin } from "../types/plugin.ts"
import type { Channel } from "../types/channel.ts"
import { buildPluginContext } from "./context.ts"
import { openaiBalance } from "./builtin/openai-balance.ts"
import { newapiBalance } from "./builtin/newapi-balance.ts"
import { genericCheckin } from "./builtin/generic-checkin.ts"
import { log } from "../util/log.ts"

/**
 * Static plugin registry. Plugins are plain singletons (stateless except for
 * scoped KV), so there's no async import/instantiation dance — just a map keyed
 * by id. Add new built-ins here; channels reference them via `channel.pluginId`.
 */
const REGISTRY: Record<string, Plugin> = {
	[openaiBalance.id]: openaiBalance,
	[newapiBalance.id]: newapiBalance,
	[genericCheckin.id]: genericCheckin,
}

export interface PluginInfo {
	id: string
	name: string
	description: string
	version?: string
	fields: FieldDef[]
	capabilities: {
		balance: boolean
		checkin: boolean
		discoverModels: boolean
		healthProbe: boolean
	}
}

export function getPlugin(id: string | undefined | null): Plugin | undefined {
	if (!id) return undefined
	return REGISTRY[id]
}

function describe(p: Plugin): PluginInfo {
	return {
		id: p.id,
		name: p.name,
		description: p.description ?? "",
		version: p.version,
		fields: p.fields,
		capabilities: {
			balance: typeof p.queryBalance === "function",
			checkin: typeof p.doCheckin === "function",
			discoverModels: typeof p.discoverModels === "function",
			healthProbe: typeof p.healthProbe === "function",
		},
	}
}

/** All registered plugins, for the admin UI plugin picker. */
export function listPlugins(): PluginInfo[] {
	return Object.values(REGISTRY).map(describe)
}

export function getPluginInfo(id: string): PluginInfo | undefined {
	const p = REGISTRY[id]
	return p ? describe(p) : undefined
}

/**
 * Resolve a channel's plugin and run its balance hook. Returns null when the
 * channel has no plugin or the plugin doesn't support balance queries. Throws
 * only on an actual query failure (so callers can surface the error).
 */
export async function queryChannelBalance(channel: Channel): Promise<BalanceInfo | null> {
	const plugin = getPlugin(channel.pluginId)
	if (!plugin?.queryBalance) return null
	const ctx = buildPluginContext(plugin, channel)
	return await plugin.queryBalance(ctx)
}

/** Resolve a channel's plugin and run its check-in hook. */
export async function runChannelCheckin(channel: Channel): Promise<CheckinResult | null> {
	const plugin = getPlugin(channel.pluginId)
	if (!plugin?.doCheckin) return null
	const ctx = buildPluginContext(plugin, channel)
	return await plugin.doCheckin(ctx)
}

/**
 * Plugin-provided model discovery, if any. Errors are swallowed (returns null)
 * since discovery is best-effort and must not break routing.
 */
export async function discoverChannelModels(channel: Channel): Promise<string[] | null> {
	const plugin = getPlugin(channel.pluginId)
	if (!plugin?.discoverModels) return null
	const ctx = buildPluginContext(plugin, channel)
	try {
		return await plugin.discoverModels(ctx)
	} catch (err) {
		log.warn(`plugin ${plugin.id} discoverModels failed`, { channel: channel.id, error: String(err) })
		return null
	}
}
