import { assert, assertEquals, assertStringIncludes } from "@std/assert"
import { closeOutboundHttpClients } from "../../core/outbound-proxy.ts"
import { getProxy } from "../../store/proxies.ts"
import { closeKv, setKvForTesting } from "../../store/kv.ts"
import { upsertChannel } from "../../store/channels.ts"
import { createProxyPoolApp } from "./proxy-pool.ts"

Deno.test({
	name: "proxy pool CRUD keeps credentials write-only and extracts URL userinfo",
	permissions: { env: true, read: true, write: true, net: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		try {
			const app = createProxyPoolApp()
			const createdResponse = await app.request("/", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					name: "Primary",
					url: "http://user%40example:p%3Ass@proxy.example:8080",
				}),
			})
			const createdText = await createdResponse.text()
			assertEquals(createdResponse.status, 201, createdText)
			assert(!createdText.includes("p:ss"))
			const created = JSON.parse(createdText).proxy
			assertEquals(created.url, "http://proxy.example:8080")
			assertEquals(created.username, "user@example")
			assertEquals(created.hasPassword, true)
			assertEquals(created.password, undefined)

			const stored = await getProxy(created.id)
			assertEquals(stored?.password, "p:ss")

			const preserved = await app.request(`/${created.id}`, {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ name: "Renamed", password: "" }),
			})
			assertEquals(preserved.status, 200)
			assertEquals((await getProxy(created.id))?.password, "p:ss")

			const cleared = await app.request(`/${created.id}`, {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ password: null }),
			})
			assertEquals(cleared.status, 200)
			assertEquals((await cleared.json()).proxy.hasPassword, false)
			assertEquals((await getProxy(created.id))?.password, undefined)
		} finally {
			closeOutboundHttpClients()
			closeKv()
		}
	},
})

Deno.test({
	name: "proxy pool bulk import is idempotent and accepts native SOCKS URLs",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		try {
			const app = createProxyPoolApp()
			const first = await app.request("/", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					urls: [
						"http://proxy.example:8080",
						"http://proxy.example:8080",
						"socks5h://user:secret@socks.example:1080",
					],
				}),
			})
			const firstBody = await first.json()
			assertEquals(first.status, 201)
			assertEquals(firstBody.imported, 2)
			assertEquals(firstBody.skipped, 1)
			assertEquals(firstBody.proxies.length, 2)
			assertEquals(JSON.stringify(firstBody).includes("secret"), false)

			const second = await app.request("/", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ urls: ["http://proxy.example:8080"] }),
			})
			const secondBody = await second.json()
			assertEquals(secondBody.imported, 0)
			assertEquals(secondBody.skipped, 1)
			assertEquals(secondBody.proxies.length, 2)
		} finally {
			closeKv()
		}
	},
})

Deno.test({
	name: "a proxy bound to a channel cannot be deleted",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		try {
			const app = createProxyPoolApp()
			const created = await (await app.request("/", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ url: "http://proxy.example:8080" }),
			})).json()
			await upsertChannel({
				id: "bound-channel",
				name: "Bound channel",
				enabled: true,
				priority: 0,
				apiKey: "sk-test",
				proxyId: created.proxy.id,
				compat: { openai: { baseUrl: "https://upstream.example" } },
				createdAt: "2026-01-01T00:00:00.000Z",
				updatedAt: "2026-01-01T00:00:00.000Z",
			})

			const response = await app.request(`/${created.proxy.id}`, { method: "DELETE" })
			const body = await response.json()
			assertEquals(response.status, 409)
			assertEquals(body.error.type, "conflict_error")
			assertStringIncludes(body.error.message, "Bound channel")
			assertEquals(body.error.channelIds, ["bound-channel"])
		} finally {
			closeKv()
		}
	},
})
