import { assertEquals } from "@std/assert"
import {
	registerBusinessCapability,
	unregisterBusinessCapability,
} from "../plugins/business/index.ts"
import { closeKv, initKv } from "./kv.ts"

Deno.test({
	name: "initKv uses the registered storage backend active path",
	permissions: { read: true, write: true },
	fn: async () => {
		const id = "storage.kv.open"
		unregisterBusinessCapability(id)
		let fallbackCalls = 0
		let receivedPath = ""
		const pluginKv = await Deno.openKv(":memory:")
		registerBusinessCapability({
			id,
			role: "storage",
			invoke: ({ path }: { path: string }) => {
				receivedPath = path
				return Promise.resolve(pluginKv)
			},
		})
		try {
			const opened = await initKv("plugin://primary", () => {
				fallbackCalls++
				return Deno.openKv(":memory:")
			})
			assertEquals(opened, pluginKv)
			assertEquals(receivedPath, "plugin://primary")
			assertEquals(fallbackCalls, 0)
		} finally {
			closeKv()
			unregisterBusinessCapability(id)
		}
	},
})

Deno.test({
	name: "initKv retains the core opener when no storage plugin is registered",
	permissions: { read: true, write: true },
	fn: async () => {
		unregisterBusinessCapability("storage.kv.open")
		let openedPath = ""
		const fallbackKv = await Deno.openKv(":memory:")
		try {
			const opened = await initKv("fallback.db", (path) => {
				openedPath = path
				return Promise.resolve(fallbackKv)
			})
			assertEquals(opened, fallbackKv)
			assertEquals(openedPath, "fallback.db")
		} finally {
			closeKv()
		}
	},
})
