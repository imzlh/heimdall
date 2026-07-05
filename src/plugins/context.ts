import type { Channel } from "../types/channel.ts"
import type { Plugin, PluginContext } from "../types/plugin.ts"
import { getKv, KV_KEYS } from "../store/kv.ts"
import { log } from "../util/log.ts"

/**
 * Builds the narrow execution context handed to plugin hooks. Plugins get a
 * scoped logger and a KV namespace keyed by (pluginId, channelId, key) — never
 * the raw store or app — so a plugin can persist state without reaching into
 * unrelated key-spaces.
 */

/** Pick a sensible base URL for the plugin (OpenAI side preferred). */
export function resolvePluginBaseUrl(channel: Channel): string | undefined {
	return channel.compat.openai?.baseUrl ?? channel.compat.anthropic?.baseUrl
}

export function buildPluginContext(
	plugin: Plugin,
	channel: Channel,
	opts: { baseUrl?: string } = {},
): PluginContext {
	return {
		channel,
		apiKey: channel.apiKey,
		baseUrl: opts.baseUrl ?? resolvePluginBaseUrl(channel),
		extra: channel.pluginExtra ?? {},
		log: (msg, meta) => log.info(`[plugin:${plugin.id}] ${msg}`, { channel: channel.id, ...meta }),
		kv: {
			get: async <T>(key: string): Promise<T | null> => {
				const res = await getKv().get<T>(KV_KEYS.plugin(plugin.id, channel.id, key))
				return res.value
			},
			set: async (key: string, value: unknown): Promise<void> => {
				await getKv().set(KV_KEYS.plugin(plugin.id, channel.id, key), value)
			},
		},
	}
}
