import type { Channel } from "../../types/channel.ts"
import type { ChannelCapabilities } from "../../types/capability.ts"
import type { ChannelHealth } from "../../types/stats.ts"
import type { BalanceSnapshot } from "../../types/plugin.ts"
import { getPlugin } from "../../plugins/registry.ts"

/**
 * Admin serialization never returns a reusable credential. Password-shaped
 * plugin fields are masked and update handlers interpret the same mask as
 * "preserve the stored value".
 */

export const SECRET_MASK = "••••••••"

export interface SerializedChannel {
	id: string
	name: string
	notes?: string
	enabled: boolean
	priority: number
	hasApiKey: boolean
	apiKeyMasked?: string
	compat: Channel["compat"]
	modelMap?: Record<string, string>
	cooldownMs?: number
	treat401AsCooldown?: boolean
	pluginId?: string
	pluginExtra?: Record<string, unknown>
	checkinEnabled?: boolean
	createdAt: string
	updatedAt: string
	health?: ChannelHealth
	capabilities?: ChannelCapabilities
	lastCheckinAt?: number
	balance?: BalanceSnapshot
}

export function serializeChannel(
	channel: Channel,
	extras: {
		health?: ChannelHealth
		capabilities?: ChannelCapabilities
		lastCheckinAt?: number
		balance?: BalanceSnapshot
	} = {},
): SerializedChannel {
	const pluginExtra = channel.pluginExtra ? { ...channel.pluginExtra } : undefined
	const plugin = getPlugin(channel.pluginId)
	if (pluginExtra) {
		for (const field of plugin?.fields ?? []) {
			if (field.type === "password" && pluginExtra[field.key]) {
				pluginExtra[field.key] = SECRET_MASK
			}
		}
		for (const key of Object.keys(pluginExtra)) {
			if (
				/(?:password|passwd|pass|secret|token|cookie|api[_-]?key)/i.test(key) && pluginExtra[key]
			) {
				pluginExtra[key] = SECRET_MASK
			}
		}
	}
	return {
		id: channel.id,
		name: channel.name,
		notes: channel.notes,
		enabled: channel.enabled,
		priority: channel.priority,
		hasApiKey: channel.apiKey.length > 0,
		apiKeyMasked: channel.apiKey ? SECRET_MASK : undefined,
		compat: channel.compat,
		modelMap: channel.modelMap,
		cooldownMs: channel.cooldownMs,
		treat401AsCooldown: channel.treat401AsCooldown,
		pluginId: channel.pluginId,
		pluginExtra,
		checkinEnabled: channel.checkinEnabled,
		createdAt: channel.createdAt,
		updatedAt: channel.updatedAt,
		health: extras.health,
		capabilities: extras.capabilities,
		lastCheckinAt: extras.lastCheckinAt,
		balance: extras.balance?.channelUpdatedAt === channel.updatedAt ? extras.balance : undefined,
	}
}
