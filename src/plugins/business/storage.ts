import { getKv, KV_KEYS } from "../../../src/store/kv.ts"
import { invokeBusinessCapability } from "./registry.ts"

/** Stable capability id for the scoped plugin storage backend. */
export const PLUGIN_STORAGE_CAPABILITY_ID = "storage.plugin"

export interface PluginStorageScope {
	pluginId: string
	channelId: string
}

export type PluginStorageRequest =
	| (PluginStorageScope & { operation: "get"; key: string })
	| (PluginStorageScope & { operation: "set"; key: string; value: unknown })

function storageDeadline(): number {
	return Date.now() + 1_000
}

/** Read through an optional storage plugin while preserving the Deno KV fallback. */
export async function readPluginStorage<T>(
	scope: PluginStorageScope,
	key: string,
	signal?: AbortSignal,
): Promise<T | null> {
	return await invokeBusinessCapability<PluginStorageRequest, T | null>(
		PLUGIN_STORAGE_CAPABILITY_ID,
		{ ...scope, operation: "get", key },
		{ signal, deadline: storageDeadline() },
		async (request) => {
			const result = await getKv().get<T>(
				KV_KEYS.plugin(request.pluginId, request.channelId, request.key),
			)
			return result.value
		},
	)
}

/** Write through an optional storage plugin while preserving the Deno KV fallback. */
export async function writePluginStorage(
	scope: PluginStorageScope,
	key: string,
	value: unknown,
	signal?: AbortSignal,
): Promise<void> {
	await invokeBusinessCapability<PluginStorageRequest, void>(
		PLUGIN_STORAGE_CAPABILITY_ID,
		{ ...scope, operation: "set", key, value },
		{ signal, deadline: storageDeadline() },
		async (request) => {
			if (request.operation !== "set") return
			await getKv().set(
				KV_KEYS.plugin(request.pluginId, request.channelId, request.key),
				request.value,
			)
		},
	)
}
