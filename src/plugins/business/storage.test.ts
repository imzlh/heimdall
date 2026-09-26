import { assertEquals } from "@std/assert"
import { closeKv, getKv, KV_KEYS, setKvForTesting } from "../../../src/store/kv.ts"
import { registerBusinessCapability, unregisterBusinessCapability } from "./registry.ts"
import {
	PLUGIN_STORAGE_CAPABILITY_ID,
	type PluginStorageRequest,
	readPluginStorage,
	writePluginStorage,
} from "./storage.ts"

Deno.test("registered storage backend owns the active plugin storage path", async () => {
	unregisterBusinessCapability(PLUGIN_STORAGE_CAPABILITY_ID)
	const requests: PluginStorageRequest[] = []
	registerBusinessCapability({
		id: PLUGIN_STORAGE_CAPABILITY_ID,
		role: "storage",
		invoke: async (input: PluginStorageRequest) => {
			requests.push(input)
			return input.operation === "get" ? "from-storage-plugin" : undefined
		},
	})

	try {
		const scope = { pluginId: "example-plugin", channelId: "channel-1" }
		assertEquals(await readPluginStorage<string>(scope, "token"), "from-storage-plugin")
		await writePluginStorage(scope, "token", { enabled: true })
		assertEquals(requests, [
			{ ...scope, operation: "get", key: "token" },
			{ ...scope, operation: "set", key: "token", value: { enabled: true } },
		])
	} finally {
		unregisterBusinessCapability(PLUGIN_STORAGE_CAPABILITY_ID)
	}
})

Deno.test({
	name: "plugin storage preserves the scoped Deno KV fallback",
	permissions: { read: true, write: true },
	fn: async () => {
		unregisterBusinessCapability(PLUGIN_STORAGE_CAPABILITY_ID)
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const scope = { pluginId: "fallback-plugin", channelId: "channel-2" }
		try {
			await writePluginStorage(scope, "state", { count: 3 })
			assertEquals(await readPluginStorage(scope, "state"), { count: 3 })
			assertEquals(
				(await getKv().get(KV_KEYS.plugin(scope.pluginId, scope.channelId, "state"))).value,
				{ count: 3 },
			)
		} finally {
			closeKv()
		}
	},
})
