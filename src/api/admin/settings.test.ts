import { assert, assertEquals, assertNotEquals } from "@std/assert"
import { createSettingsApp } from "./settings.ts"
import { closeKv, KV_KEYS, setKvForTesting } from "../../store/kv.ts"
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
	name: "settings PUT ignores unknown keys instead of persisting them",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		try {
			const app = createSettingsApp()
			const response = await app.request("/", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					// Known keys are applied…
					checkinHour: 5,
					rateLimitPerMin: 42,
					// …while unknown keys must never reach the store. `updateSettings`
					// merges its patch into one KV record, so anything accepted here
					// would be persisted forever.
					attackerKey: "junk",
					__proto__: { polluted: true },
					constructor: "nope",
					isAdmin: true,
					nested: { a: [1, 2, 3] },
					proxyApiKeyLookalike: "sk-should-not-persist",
				}),
			})
			assertEquals(response.status, 200)

			const stored = await getSettings()
			assertEquals(stored.checkinHour, 5)
			assertEquals(stored.rateLimitPerMin, 42)
			for (
				const key of [
					"attackerKey",
					"polluted",
					"isAdmin",
					"nested",
					"proxyApiKeyLookalike",
				]
			) {
				assertEquals(Object.hasOwn(stored, key), false, key)
			}
			// The raw KV record itself is clean, not just the typed view.
			const rawRecord = await kv.get<Record<string, unknown>>(KV_KEYS.settings())
			assertEquals(Object.hasOwn(rawRecord.value ?? {}, "attackerKey"), false)
			assertEquals(JSON.stringify(rawRecord.value).includes("sk-should-not-persist"), false)
			// Nothing was polluted on the prototype chain either.
			assertEquals(({} as Record<string, unknown>).polluted, undefined)

			// The response echoes only known settings.
			const body = await response.json()
			assertEquals(Object.hasOwn(body.settings, "attackerKey"), false)
		} finally {
			closeKv()
		}
	},
})

Deno.test({
	name: "settings PUT keeps unknown keys out of the nested email object",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		try {
			const response = await createSettingsApp().request("/", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					email: {
						enabled: true,
						host: "smtp.example.com",
						port: 587,
						user: "u@example.com",
						pass: "smtp-secret",
						allowSelfSigned: true,
						smuggled: "junk-value",
					},
				}),
			})
			assertEquals(response.status, 200)
			const stored = await getSettings()
			assertEquals(stored.email?.host, "smtp.example.com")
			assertEquals(stored.email?.allowSelfSigned, true)
			assertEquals(stored.email?.pass, "smtp-secret")
			assertEquals(Object.hasOwn(stored.email ?? {}, "smuggled"), false)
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

Deno.test({
	name: "settings API rejects oversized values with 400 instead of failing in the store",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		try {
			const app = createSettingsApp()
			await updateSettings({ proxyApiKey: "sk-keep-me" })

			// All settings share one KV record, which Deno KV refuses above 64 KiB:
			// unbounded fields turned a malformed request into an opaque 500.
			for (
				const [label, patch] of [
					["proxyApiKey", { proxyApiKey: "k".repeat(200_000) }],
					["email.host", { email: { enabled: true, host: "h".repeat(200_000) } }],
					["email.pass", { email: { enabled: true, pass: "p".repeat(200_000) } }],
					[
						"email.to count",
						{
							email: {
								enabled: true,
								to: Array.from({ length: 50_000 }, (_, i) => `a${i}@example.com`),
							},
						},
					],
					[
						"email.to length",
						{ email: { enabled: true, to: [`${"a".repeat(100_000)}@example.com`] } },
					],
				] as const
			) {
				const response = await app.request("/", {
					method: "PUT",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(patch),
				})
				assertEquals(response.status, 400, label)
				assertEquals((await response.json()).error.type, "invalid_request_error", label)
			}

			// A rejected write left the stored record untouched.
			assertEquals((await getSettings()).proxyApiKey, "sk-keep-me")

			// Values at a realistic scale still save.
			const ok = await app.request("/", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					email: {
						enabled: true,
						host: "smtp.example.com",
						port: 587,
						user: "ops@example.com",
						pass: "smtp-secret",
						to: Array.from({ length: 100 }, (_, i) => `ops${i}@example.com`),
					},
				}),
			})
			assertEquals(ok.status, 200)
			assertEquals((await getSettings()).email?.to?.length, 100)
		} finally {
			closeKv()
		}
	},
})

Deno.test({
	name: "the proxy key is readable without destroying it",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		try {
			const app = createSettingsApp()

			// No key configured yet: 404 rather than an empty string a client would
			// happily send as a credential.
			const missing = await app.request("/proxy-key")
			assertEquals(missing.status, 404)
			await missing.body?.cancel()

			await updateSettings({ proxyApiKey: "sk-first-run-key" })

			// The masked view stays masked.
			const listed = await (await app.request("/")).json()
			assertEquals(listed.settings.proxyApiKey, "\u2022\u2022\u2022\u2022\u2022\u2022\u2022\u2022")

			// The reveal route returns the real key, and leaves it in place. Before
			// this route existed the only endpoint returning a real key was
			// regenerate, so reading the first-run key meant invalidating every
			// client already configured with it.
			const revealed = await (await app.request("/proxy-key")).json()
			assertEquals(revealed.proxyApiKey, "sk-first-run-key")
			assertEquals((await getSettings()).proxyApiKey, "sk-first-run-key")
		} finally {
			closeKv()
		}
	},
})

Deno.test({
	name: "settings API saves only a reachable image-generation model and can disable it",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const { upsertChannel } = await import("../../store/channels.ts")
		const { setCapabilities } = await import("../../store/capabilities.ts")
		const { invalidateModelCatalog } = await import("../../core/models/discovery.ts")
		try {
			await upsertChannel({
				id: "models",
				name: "models",
				enabled: true,
				priority: 1,
				apiKey: "sk-test",
				compat: { openai: { baseUrl: "https://models.example" } },
				createdAt: "",
				updatedAt: "",
			})
			await setCapabilities("models", {
				probedAt: 0,
				openai: {
					reachable: true,
					endpoints: { models: true, chat: true, images: true },
					models: ["chat-only", "image-generator", "custom-painter"],
					modelModalities: {
						"chat-only": { output: ["text"] },
						"image-generator": { output: ["image"] },
					},
				},
			})
			invalidateModelCatalog()
			const app = createSettingsApp()

			const valid = await app.request("/", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ imageGenerationModel: " image-generator " }),
			})
			assertEquals(valid.status, 200)
			assertEquals((await getSettings()).imageGenerationModel, "image-generator")

			// A vendor-specific id with no modality metadata is not selected
			// automatically, but an explicit operator pin may use the channel's
			// confirmed image endpoint.
			const custom = await app.request("/", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ imageGenerationModel: "custom-painter" }),
			})
			assertEquals(custom.status, 200)
			assertEquals((await getSettings()).imageGenerationModel, "custom-painter")

			for (const model of ["chat-only", "missing"]) {
				const rejected = await app.request("/", {
					method: "PUT",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ imageGenerationModel: model }),
				})
				assertEquals(rejected.status, 400, model)
			}
			assertEquals((await getSettings()).imageGenerationModel, "custom-painter")

			const disabled = await app.request("/", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ imageGenerationModel: "" }),
			})
			assertEquals(disabled.status, 200)
			assertEquals((await getSettings()).imageGenerationModel, "")
		} finally {
			invalidateModelCatalog()
			closeKv()
		}
	},
})

Deno.test({
	name: "an unreachable image pin does not lock the operator out of every other setting",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		try {
			// A pin written while its channel was reachable. No channels exist now, so
			// nothing can generate images.
			await updateSettings({ imageGenerationModel: "legacy-painter", logMaxMb: 20 })
			const app = createSettingsApp()

			// The console resends every field on every save. Rejecting an unchanged
			// pin made an unrelated edit fail with an error about image generation.
			const unrelated = await app.request("/", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ logMaxMb: 30, imageGenerationModel: "legacy-painter" }),
			})
			assertEquals(unrelated.status, 200)
			assertEquals((await getSettings()).logMaxMb, 30)

			// And the documented remedy carries the pin too, so switching generation
			// off has to work while the pinned model is gone.
			const disable = await app.request("/", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					imageGenerationEnabled: false,
					imageGenerationModel: "legacy-painter",
				}),
			})
			assertEquals(disable.status, 200)
			assertEquals((await getSettings()).imageGenerationEnabled, false)

			// Naming a *different* unreachable model is still refused, so an operator
			// who mistypes one learns immediately.
			const changed = await app.request("/", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ imageGenerationModel: "typo-painter" }),
			})
			assertEquals(changed.status, 400)
			assertEquals((await getSettings()).imageGenerationModel, "legacy-painter")
		} finally {
			closeKv()
		}
	},
})

Deno.test({
	name: "the chat tool switches persist, and each is independent of the others",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		try {
			const app = createSettingsApp()

			// Page reading defaults on; durable notes default off, because notes are
			// global and permanent and an operator should opt into that.
			const initial = await getSettings()
			assertEquals(initial.fetchUrlEnabled, true)
			assertEquals(initial.memoryEnabled, false)
			// Search is deliberately absent rather than false: unset means "on if a
			// search key is configured", which false would destroy.
			assertEquals(initial.webSearchEnabled, undefined)
			const listed = await app.request("/")
			const listedBody = await listed.json() as {
				settings: { webSearchEffective: boolean; webSearchAutomatic: boolean }
			}
			assertEquals(typeof listedBody.settings.webSearchEffective, "boolean")
			assertEquals(listedBody.settings.webSearchAutomatic, true)

			const saved = await app.request("/", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					webSearchEnabled: true,
					fetchUrlEnabled: false,
					memoryEnabled: true,
				}),
			})
			assertEquals(saved.status, 200)
			const after = await getSettings()
			assertEquals(after.webSearchEnabled, true)
			assertEquals(after.fetchUrlEnabled, false)
			assertEquals(after.memoryEnabled, true)

			// Absent leaves a stored value alone, so a client that knows about only
			// one switch cannot reset the others by omitting them.
			const partial = await app.request("/", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ memoryEnabled: false }),
			})
			assertEquals(partial.status, 200)
			const partialResult = await getSettings()
			assertEquals(partialResult.memoryEnabled, false)
			assertEquals(partialResult.webSearchEnabled, true)
			assertEquals(partialResult.fetchUrlEnabled, false)
		} finally {
			closeKv()
		}
	},
})

Deno.test({
	name: "a non-boolean tool switch is refused rather than coerced",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		try {
			const app = createSettingsApp()
			for (const key of ["webSearchEnabled", "fetchUrlEnabled", "memoryEnabled"]) {
				for (const value of ["true", 1, null]) {
					const response = await app.request("/", {
						method: "PUT",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({ [key]: value }),
					})
					assertEquals(response.status, 400)
					const body = await response.json() as { error: { message: string } }
					assert(body.error.message.includes(key))
				}
			}
			// Nothing was written by any of the refusals.
			const settings = await getSettings()
			assertEquals(settings.webSearchEnabled, undefined)
			assertEquals(settings.memoryEnabled, false)
		} finally {
			closeKv()
		}
	},
})
