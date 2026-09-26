import type { Channel } from "../../src/types/channel.ts"
import type { Plugin, PluginContext } from "../../src/types/plugin.ts"
import { readPluginStorage, writePluginStorage } from "./business/storage.ts"
import { log } from "../../src/util/log.ts"

/**
 * Builds the narrow execution context handed to plugin hooks. Plugins get a
 * scoped logger and a KV namespace keyed by (pluginId, channelId, key) — never
 * the raw store or app — so a plugin can persist state without reaching into
 * unrelated key-spaces. This narrows accidental coupling; it is not a security
 * sandbox because trusted in-process plugins receive the channel credential.
 */

/** Pick a sensible base URL for the plugin (OpenAI side preferred). */
export function resolvePluginBaseUrl(channel: Channel): string | undefined {
	return channel.compat.openai?.baseUrl ?? channel.compat.anthropic?.baseUrl
}

export function buildPluginContext(
	plugin: Plugin,
	channel: Channel,
	opts: { baseUrl?: string; signal?: AbortSignal; httpClient?: Deno.HttpClient } = {},
): PluginContext {
	return {
		channel,
		apiKey: channel.apiKey,
		baseUrl: opts.baseUrl ?? resolvePluginBaseUrl(channel),
		httpClient: opts.httpClient,
		extra: channel.pluginExtra ?? {},
		signal: opts.signal,
		log: (msg, meta) =>
			log.info(`[plugin:${plugin.id}] ${msg}`, { channel: channel.id, ...meta }),
		kv: {
			get: <T>(key: string) =>
				readPluginStorage<T>(
					{ pluginId: plugin.id, channelId: channel.id },
					key,
					opts.signal,
				),
			set: (key: string, value: unknown) =>
				writePluginStorage(
					{ pluginId: plugin.id, channelId: channel.id },
					key,
					value,
					opts.signal,
				),
		},
	}
}
