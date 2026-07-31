import { assertEquals } from "@std/assert"
import { createChannelsApp } from "./channels.ts"
import { closeKv, getKv, KV_KEYS, setKvForTesting } from "../../store/kv.ts"
import {
	deleteChannelIfCurrent,
	getChannel,
	getChannelEntry,
	listChannels,
	upsertChannel,
} from "../../store/channels.ts"
import { listCapabilities } from "../../store/capabilities.ts"
import { SECRET_MASK } from "./serialize.ts"

function mockProbeFetch(input: RequestInfo | URL): Promise<Response> {
	const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
	if (url.endsWith("/v1/models")) {
		return Promise.resolve(Response.json({ data: [{ id: "grok-4.5" }] }))
	}
	return Promise.resolve(new Response("invalid body", { status: 400 }))
}

Deno.test({
	name: "channel probe previews models without persisting a channel",
	// fetch is fully mocked; no net (align with deno task test flags).
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		globalThis.fetch = mockProbeFetch as typeof fetch

		try {
			const app = createChannelsApp()
			const response = await app.request("/probe", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					name: "preview only",
					apiKey: "test-key",
					compat: { openai: { baseUrl: "https://example.com" } },
				}),
			})

			assertEquals(response.status, 200)
			const body = await response.json()
			assertEquals(body.capabilities.openai.models, ["grok-4.5"])
			assertEquals(await listChannels(), [])
			assertEquals((await listCapabilities()).size, 0)
		} finally {
			globalThis.fetch = originalFetch
			closeKv()
		}
	},
})

Deno.test({
	name: "channel create/update persists notes while a masked API key preserves the secret",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		globalThis.fetch = mockProbeFetch as typeof fetch

		try {
			const app = createChannelsApp()
			const createdResponse = await app.request("/", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					name: "editable",
					notes: "initial note",
					apiKey: "stored-secret",
					cooldownMs: 60_000,
					pluginId: "openai-balance",
					pluginExtra: { token: "plugin-secret" },
					compat: { openai: { baseUrl: "https://example.com" } },
				}),
			})
			assertEquals(createdResponse.status, 201)
			const created = (await createdResponse.json()).channel
			assertEquals(created.notes, "initial note")
			assertEquals(created.apiKeyMasked, SECRET_MASK)
			await getKv().set(KV_KEYS.checkin(created.id), { lastCheckinAt: 1_700_000_000_000 })
			await getKv().set(KV_KEYS.balance(created.id), {
				remaining: 8,
				unit: "USD",
				checkedAt: 1_700_000_000_000,
				lastAttemptAt: 1_700_000_000_000,
				channelUpdatedAt: created.updatedAt,
			})
			const listed = await (await app.request("/")).json()
			assertEquals(listed.channels[0].lastCheckinAt, 1_700_000_000_000)
			assertEquals(listed.channels[0].balance.remaining, 8)
			const detail = await (await app.request(`/${created.id}`)).json()
			assertEquals(detail.channel.lastCheckinAt, 1_700_000_000_000)
			assertEquals(detail.channel.balance.remaining, 8)

			const updatedResponse = await app.request(`/${created.id}`, {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					notes: "updated note",
					apiKey: SECRET_MASK,
					compat: created.compat,
				}),
			})
			assertEquals(updatedResponse.status, 200)
			const updated = (await updatedResponse.json()).channel
			assertEquals(updated.notes, "updated note")
			assertEquals((await getChannel(created.id))?.apiKey, "stored-secret")

			const clearedResponse = await app.request(`/${created.id}`, {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					notes: "",
					cooldownMs: null,
					pluginId: "",
					pluginExtra: {},
				}),
			})
			assertEquals(clearedResponse.status, 200)
			const cleared = await getChannel(created.id)
			assertEquals(cleared?.notes, undefined)
			assertEquals(cleared?.cooldownMs, undefined)
			assertEquals(cleared?.pluginId, undefined)
			assertEquals(cleared?.pluginExtra, undefined)

			globalThis.fetch = (() => Promise.reject(new Error("upstream unavailable"))) as typeof fetch
			const disabledResponse = await app.request(`/${created.id}`, {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ enabled: false }),
			})
			assertEquals(disabledResponse.status, 200)
			assertEquals((await getChannel(created.id))?.enabled, false)
		} finally {
			globalThis.fetch = originalFetch
			closeKv()
		}
	},
})

Deno.test({
	name: "channel API validates plugin identity, required fields, and check-in capability",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		try {
			const app = createChannelsApp()
			for (
				const plugin of [
					{ pluginId: "missing-plugin" },
					{ pluginId: "generic-checkin", pluginExtra: {} },
					{
						pluginId: "newapi-balance",
						checkinEnabled: true,
						pluginExtra: {
							access_token: "token",
							user_id: "1",
						},
					},
				]
			) {
				const response = await app.request("/", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						name: "invalid plugin",
						apiKey: "key",
						compat: { openai: { baseUrl: "https://example.com", models: ["m"] } },
						...plugin,
					}),
				})
				assertEquals(response.status, 400)
			}
		} finally {
			closeKv()
		}
	},
})

Deno.test({
	name: "channel API rejects malformed field types with stable client errors",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		try {
			const app = createChannelsApp()
			for (
				const body of [
					null,
					[],
					{ notes: 42 },
					{ pluginExtra: null },
					{ compat: { openai: { baseUrl: 42 } } },
					{ compat: { openai: { baseUrl: "https://x?token=leak" } } },
					{
						compat: {
							openai: {
								baseUrl: "https://x",
								transport: { basePath: "/v1/../admin" },
							},
						},
					},
					{
						compat: {
							openai: {
								baseUrl: "https://x",
								transport: { style: "azure", apiVersion: "2025-04-01-preview" },
							},
						},
					},
					{
						compat: {
							openai: {
								baseUrl: "https://x",
								transport: { streamFormat: "websocket" },
							},
						},
					},
				]
			) {
				const response = await app.request("/probe", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(body),
				})
				assertEquals(response.status, 400)
				const payload = await response.json()
				assertEquals(payload.error.type, "invalid_request_error")
			}
		} finally {
			closeKv()
		}
	},
})

Deno.test({
	name: "channel API persists Azure transport without serializing its credential",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(
				typeof input === "string" ? input : input instanceof URL ? input : input.url,
			)
			assertEquals(url.searchParams.get("api-version"), "2025-04-01-preview")
			assertEquals(new Headers(init?.headers).get("api-key"), "azure-secret")
			return Promise.resolve(
				init?.method === "GET"
					? new Response("missing", { status: 404 })
					: new Response("invalid body", { status: 400 }),
			)
		}) as typeof fetch
		try {
			const app = createChannelsApp()
			const response = await app.request("/", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					name: "azure",
					apiKey: "azure-secret",
					compat: {
						openai: {
							baseUrl: "https://resource.openai.azure.com",
							transport: {
								style: "azure",
								apiVersion: "2025-04-01-preview",
							},
						},
					},
					modelMap: { "gpt-4o": "prod-gpt" },
				}),
			})
			assertEquals(response.status, 201)
			const payload = await response.json()
			assertEquals(payload.channel.compat.openai.transport.style, "azure")
			assertEquals(payload.channel.apiKeyMasked, SECRET_MASK)
			assertEquals(JSON.stringify(payload).includes("azure-secret"), false)
			assertEquals((await getChannel(payload.channel.id))?.apiKey, "azure-secret")
		} finally {
			globalThis.fetch = originalFetch
			closeKv()
		}
	},
})

Deno.test({
	name: "channel API allows an empty key only when every servable protocol disables auth",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		let fetches = 0
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			fetches++
			const headers = new Headers(init?.headers)
			assertEquals(headers.get("authorization"), null)
			assertEquals(headers.get("api-key"), null)
			assertEquals(headers.get("x-api-key"), null)
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
			return Promise.resolve(
				url.endsWith("/v1/models")
					? Response.json({ data: [{ id: "public-model" }] })
					: new Response("invalid body", { status: 400 }),
			)
		}) as typeof fetch
		try {
			const app = createChannelsApp()
			const defaultAuth = await app.request("/", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					name: "missing key",
					compat: { openai: { baseUrl: "https://provider.example" } },
				}),
			})
			assertEquals(defaultAuth.status, 400)
			assertEquals(fetches, 0)

			const noAuth = await app.request("/", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					name: "public upstream",
					compat: {
						openai: {
							baseUrl: "https://provider.example",
							transport: { auth: { mode: "none" } },
						},
					},
				}),
			})
			assertEquals(noAuth.status, 201)
			const saved = (await noAuth.json()).channel
			assertEquals(saved.hasApiKey, false)
			assertEquals((await getChannel(saved.id))?.apiKey, "")
			assertEquals(fetches > 0, true)

			const mixedAuth = await app.request("/", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					name: "mixed auth",
					compat: {
						openai: {
							baseUrl: "https://provider.example",
							transport: { auth: { mode: "none" } },
						},
						anthropic: { baseUrl: "https://anthropic.example", models: ["public-model"] },
					},
				}),
			})
			assertEquals(mixedAuth.status, 400)
		} finally {
			globalThis.fetch = originalFetch
			closeKv()
		}
	},
})

Deno.test({
	name: "masked generic check-in secrets cannot follow check-in or balance URLs to a new origin",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		let fetches = 0
		globalThis.fetch = ((input: RequestInfo | URL) => {
			fetches++
			return mockProbeFetch(input)
		}) as typeof fetch
		const pluginExtra = {
			checkin_url: "https://checkin.old.example/daily",
			checkin_method: "POST",
			cookie: "session=stored-secret",
			success_keyword: "success",
			balance_url: "https://balance.old.example/account",
			balance_path: "data.balance",
		}
		try {
			await upsertChannel({
				id: "generic-origin-guard",
				name: "generic origin guard",
				enabled: true,
				priority: 1,
				apiKey: "",
				compat: {
					openai: {
						baseUrl: "https://provider.example",
						models: ["m"],
						transport: { auth: { mode: "none" } },
					},
				},
				pluginId: "generic-checkin",
				pluginExtra,
				createdAt: "2026-01-01T00:00:00.000Z",
				updatedAt: "2026-01-01T00:00:00.000Z",
			})
			const app = createChannelsApp()
			for (
				const [key, value] of [
					["checkin_url", "https://checkin.new.example/daily"],
					["balance_url", "https://balance.new.example/account"],
				] as const
			) {
				const response = await app.request("/generic-origin-guard", {
					method: "PUT",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						pluginExtra: { ...pluginExtra, [key]: value, cookie: SECRET_MASK },
					}),
				})
				assertEquals(response.status, 400, key)
				const payload = await response.json()
				assertEquals(payload.error.type, "invalid_request_error")
				assertEquals(payload.error.message.includes("pluginExtra.cookie"), true)
			}

			const probe = await app.request("/probe", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					id: "generic-origin-guard",
					pluginExtra: {
						...pluginExtra,
						checkin_url: "https://probe-target.example/daily",
						cookie: SECRET_MASK,
					},
				}),
			})
			assertEquals(probe.status, 400)
			assertEquals(fetches, 0)
			assertEquals(
				(await getChannel("generic-origin-guard"))?.pluginExtra?.cookie,
				"session=stored-secret",
			)

			const sameOriginPath = await app.request("/generic-origin-guard", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					pluginExtra: {
						...pluginExtra,
						checkin_url: "https://checkin.old.example/another-path",
						cookie: SECRET_MASK,
					},
				}),
			})
			assertEquals(sameOriginPath.status, 200)
			assertEquals(
				(await getChannel("generic-origin-guard"))?.pluginExtra?.cookie,
				"session=stored-secret",
			)

			const freshSecret = await app.request("/generic-origin-guard", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					pluginExtra: {
						...pluginExtra,
						checkin_url: "https://checkin.new.example/daily",
						cookie: "session=fresh-secret",
					},
				}),
			})
			assertEquals(freshSecret.status, 200)
			assertEquals(
				(await getChannel("generic-origin-guard"))?.pluginExtra?.cookie,
				"session=fresh-secret",
			)
		} finally {
			globalThis.fetch = originalFetch
			closeKv()
		}
	},
})

Deno.test({
	name: "masked balance plugin token cannot follow a changed channel base origin",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		let fetches = 0
		globalThis.fetch = (() => {
			fetches++
			return Promise.resolve(Response.json({ data: [] }))
		}) as typeof fetch
		try {
			await upsertChannel({
				id: "balance-origin-guard",
				name: "balance origin guard",
				enabled: true,
				priority: 1,
				apiKey: "",
				compat: {
					openai: {
						baseUrl: "https://relay.old.example",
						models: ["m"],
						transport: { auth: { mode: "none" } },
					},
				},
				pluginId: "newapi-balance",
				pluginExtra: { access_token: "stored-balance-token", user_id: "7" },
				createdAt: "2026-01-01T00:00:00.000Z",
				updatedAt: "2026-01-01T00:00:00.000Z",
			})
			const response = await createChannelsApp().request("/balance-origin-guard", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					compat: {
						openai: {
							baseUrl: "https://relay.new.example",
							models: ["m"],
							transport: { auth: { mode: "none" } },
						},
					},
					pluginExtra: { access_token: SECRET_MASK, user_id: "7" },
				}),
			})
			assertEquals(response.status, 400)
			const payload = await response.json()
			assertEquals(payload.error.message.includes("pluginExtra.access_token"), true)
			assertEquals(fetches, 0)
			assertEquals(
				(await getChannel("balance-origin-guard"))?.compat.openai?.baseUrl,
				"https://relay.old.example",
			)
		} finally {
			globalThis.fetch = originalFetch
			closeKv()
		}
	},
})

Deno.test({
	name: "a slower stale channel update cannot overwrite a newer probed configuration",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		let releaseSlow = () => {}
		const slowGate = new Promise<void>((resolve) => releaseSlow = resolve)
		let markSlowStarted = () => {}
		const slowStarted = new Promise<void>((resolve) => markSlowStarted = resolve)
		let marked = false
		globalThis.fetch = (async (input: RequestInfo | URL) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
			if (new URL(url).hostname === "slow.example") {
				if (!marked) {
					marked = true
					markSlowStarted()
				}
				await slowGate
			}
			return await mockProbeFetch(input)
		}) as typeof fetch

		try {
			await upsertChannel({
				id: "concurrent-update",
				name: "original",
				enabled: true,
				priority: 1,
				apiKey: "stored-secret",
				compat: { openai: { baseUrl: "https://old.example", models: ["old-model"] } },
				createdAt: "2026-01-01T00:00:00.000Z",
				updatedAt: "2026-01-01T00:00:00.000Z",
			})
			const app = createChannelsApp()
			const update = (name: string, baseUrl: string) =>
				app.request("/concurrent-update", {
					method: "PUT",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						name,
						apiKey: "stored-secret",
						compat: { openai: { baseUrl } },
					}),
				})

			const staleResponse = update("stale", "https://slow.example")
			await slowStarted
			const freshResponse = await update("fresh", "https://fast.example")
			assertEquals(freshResponse.status, 200)

			releaseSlow()
			const conflict = await staleResponse
			assertEquals(conflict.status, 409)
			assertEquals((await conflict.json()).error.type, "conflict_error")
			const stored = await getChannel("concurrent-update")
			assertEquals(stored?.name, "fresh")
			assertEquals(stored?.compat.openai?.baseUrl, "https://fast.example")
		} finally {
			releaseSlow()
			globalThis.fetch = originalFetch
			closeKv()
		}
	},
})

Deno.test({
	name: "a stale delete version cannot remove a newly updated channel",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		try {
			const original = {
				id: "stale-delete",
				name: "original",
				enabled: true,
				priority: 1,
				apiKey: "key",
				compat: { openai: { baseUrl: "https://example.com", models: ["m"] } },
				createdAt: "2026-01-01T00:00:00.000Z",
				updatedAt: "2026-01-01T00:00:00.000Z",
			}
			await upsertChannel(original)
			const staleEntry = await getChannelEntry(original.id)
			await upsertChannel({ ...original, name: "new configuration" })

			assertEquals(
				await deleteChannelIfCurrent(original.id, staleEntry.versionstamp!),
				false,
			)
			assertEquals((await getChannel(original.id))?.name, "new configuration")
		} finally {
			closeKv()
		}
	},
})

Deno.test({
	name: "resubmitting a redacted channel form preserves stored plugin credentials",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		globalThis.fetch = mockProbeFetch as typeof fetch
		try {
			// The admin UI submits back exactly the object it was given by GET, so
			// every value serialization masks must round-trip to the stored value
			// instead of overwriting it with bullets.
			await upsertChannel({
				id: "mask-roundtrip",
				name: "mask roundtrip",
				enabled: true,
				priority: 1,
				apiKey: "sk-stored",
				compat: {
					openai: {
						baseUrl: "https://provider.example",
						models: ["m"],
						transport: { auth: { mode: "none" } },
					},
				},
				pluginId: "generic-checkin",
				pluginExtra: {
					checkin_url: "https://provider.example/daily?token=stored-url-token",
					checkin_method: "POST",
					cookie: "session=stored-secret",
					success_keyword: "success",
				},
				createdAt: "2026-01-01T00:00:00.000Z",
				updatedAt: "2026-01-01T00:00:00.000Z",
			})
			const app = createChannelsApp()

			const shown = await (await app.request("/mask-roundtrip")).json()
			const shownExtra = shown.channel.pluginExtra
			// Precondition: both the password field and the in-URL token are masked.
			assertEquals(shownExtra.cookie, SECRET_MASK)
			assertEquals(String(shownExtra.checkin_url).includes("stored-url-token"), false)
			assertEquals(String(shownExtra.checkin_url).includes(SECRET_MASK), true)

			// Saving the form unchanged must not destroy either credential.
			const saved = await app.request("/mask-roundtrip", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ name: "renamed", pluginExtra: shownExtra }),
			})
			assertEquals(saved.status, 200)
			const stored = await getChannel("mask-roundtrip")
			assertEquals(stored?.name, "renamed")
			assertEquals(stored?.pluginExtra?.cookie, "session=stored-secret")
			assertEquals(
				stored?.pluginExtra?.checkin_url,
				"https://provider.example/daily?token=stored-url-token",
			)
			assertEquals(stored?.apiKey, "sk-stored")

			// But a masked value the admin edited cannot be silently persisted as
			// bullets, nor may the stored token follow the edit to a new target.
			const edited = await app.request("/mask-roundtrip", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					pluginExtra: {
						...shownExtra,
						checkin_url: `https://provider.example/other?token=${SECRET_MASK}`,
					},
				}),
			})
			assertEquals(edited.status, 400)
			const payload = await edited.json()
			assertEquals(payload.error.type, "invalid_request_error")
			assertEquals(payload.error.message.includes("pluginExtra.checkin_url"), true)
			// Rejected write left the stored credential intact.
			assertEquals(
				(await getChannel("mask-roundtrip"))?.pluginExtra?.checkin_url,
				"https://provider.example/daily?token=stored-url-token",
			)
		} finally {
			globalThis.fetch = originalFetch
			closeKv()
		}
	},
})

Deno.test({
	name: "probe flags private upstream targets without blocking them",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		globalThis.fetch = mockProbeFetch as typeof fetch
		try {
			const app = createChannelsApp()

			// A LAN upstream (vLLM/Ollama) is a first-class use case: it must still
			// probe successfully, only annotated.
			for (
				const baseUrl of [
					"http://192.168.1.50:8000",
					"http://10.0.0.5:11434",
					"http://127.0.0.1:8080",
					"http://localhost:1234",
					"http://[::1]:8000",
					"http://172.16.4.4:9000",
					"http://169.254.169.254",
					"http://ollama.local:11434",
				]
			) {
				const response = await app.request("/probe", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						name: "lan upstream",
						apiKey: "test-key",
						compat: { openai: { baseUrl } },
					}),
				})
				assertEquals(response.status, 200, baseUrl)
				const body = await response.json()
				// Not blocked: capabilities were still discovered.
				assertEquals(body.capabilities.openai.models, ["grok-4.5"], baseUrl)
				// And annotated so the UI can surface where the gateway reached.
				assertEquals(Array.isArray(body.warnings), true, baseUrl)
				assertEquals(body.warnings.length, 1, baseUrl)
				assertEquals(body.warnings[0].includes("private or loopback"), true, baseUrl)
			}

			// A public target carries no warning at all.
			const publicProbe = await app.request("/probe", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					name: "public upstream",
					apiKey: "test-key",
					compat: { openai: { baseUrl: "https://api.example.com" } },
				}),
			})
			assertEquals(publicProbe.status, 200)
			const publicBody = await publicProbe.json()
			assertEquals(publicBody.capabilities.openai.models, ["grok-4.5"])
			assertEquals("warnings" in publicBody, false)
		} finally {
			globalThis.fetch = originalFetch
			closeKv()
		}
	},
})
