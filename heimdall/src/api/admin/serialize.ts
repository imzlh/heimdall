import type { Channel } from "../../types/channel.ts"
import type { ChannelCapabilities } from "../../types/capability.ts"
import type { ChannelHealth } from "../../types/stats.ts"

/**
 * Admin serialization — returns the full channel including real apiKey and
 * pluginExtra values. Security is handled at the network layer (nginx basic-auth).
 */

export interface SerializedChannel {
	id: string
	name: string
	enabled: boolean
	priority: number
	apiKey: string
	compat: Channel["compat"]
	modelMap?: Record<string, string>
	cooldownMs?: number
	treat401AsCooldown?: boolean
	pluginId?: string
	pluginExtra?: Record<string, string>
	checkinEnabled?: boolean
	createdAt: string
	updatedAt: string
	health?: ChannelHealth
	capabilities?: ChannelCapabilities
}

export function serializeChannel(
	channel: Channel,
	extras: { health?: ChannelHealth; capabilities?: ChannelCapabilities } = {},
): SerializedChannel {
	return {
		id: channel.id,
		name: channel.name,
		enabled: channel.enabled,
		priority: channel.priority,
		apiKey: channel.apiKey ?? "",
		compat: channel.compat,
		modelMap: channel.modelMap,
		cooldownMs: channel.cooldownMs,
		treat401AsCooldown: channel.treat401AsCooldown,
		pluginId: channel.pluginId,
		pluginExtra: channel.pluginExtra,
		checkinEnabled: channel.checkinEnabled,
		createdAt: channel.createdAt,
		updatedAt: channel.updatedAt,
		health: extras.health,
		capabilities: extras.capabilities,
	}
}
