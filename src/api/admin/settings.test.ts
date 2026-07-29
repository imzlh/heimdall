import { assert, assertEquals, assertNotEquals } from "@std/assert"
import { createSettingsApp } from "./settings.ts"
import { closeKv, setKvForTesting } from "../../store/kv.ts"
import { getSettings, updateSettings } from "../../store/settings.ts"

Deno.test({
	name: "settings API persists runtime controls, disables email, and regenerates proxy keys",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		try {
			await updateSettings({
				proxyApiKey: "sk-old",
				email: {
					enabled: true,
					host: "smtp.example.com",
					user: "user@example.com",
					pass: "secret",
				},
			})
			const app = createSettingsApp()
			const savedResponse = await app.request("/", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					email: { enabled: false },
					checkinSchedulerEnabled: true,
					checkinHour: 19,
					rateLimitPerMin: 321,
					logMaxMb: 64,
				}),
			})
			assertEquals(savedResponse.status, 200)
			const stored = await getSettings()
			assertEquals(stored.email, { enabled: false })
			assertEquals(stored.checkinSchedulerEnabled, true)
			assertEquals(stored.checkinHour, 19)
			assertEquals(stored.rateLimitPerMin, 321)
			assertEquals(stored.logMaxMb, 64)

			const regeneratedResponse = await app.request("/proxy-key/regenerate", { method: "POST" })
			assertEquals(regeneratedResponse.status, 200)
			const regenerated = await regeneratedResponse.json()
			assert(typeof regenerated.proxyApiKey === "string")
			assert(regenerated.proxyApiKey.startsWith("sk-"))
			assertNotEquals(regenerated.proxyApiKey, "sk-old")
			assertEquals(regenerated.settings.proxyApiKey, "••••••••")
			assertEquals((await getSettings()).proxyApiKey, regenerated.proxyApiKey)
		} finally {
			closeKv()
		}
	},
})

Deno.test({
	name: "settings API rejects invalid scheduler and runtime limits",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		try {
			const app = createSettingsApp()
			for (
				const patch of [
					{ checkinHour: 24 },
					{ rateLimitPerMin: -1 },
					{ logMaxMb: 0 },
					{ checkinSchedulerEnabled: "yes" },
					[],
					{ email: null },
					{ email: { enabled: "yes" } },
					{ email: { enabled: true, to: "not-an-array" } },
				]
			) {
				const response = await app.request("/", {
					method: "PUT",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(patch),
				})
				assertEquals(response.status, 400)
			}
		} finally {
			closeKv()
		}
	},
})
