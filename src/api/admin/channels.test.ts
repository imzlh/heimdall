import { assertEquals, assertNotEquals } from "@std/assert"
import { createChannelsApp } from "./channels.ts"
import { closeKv, getKv, KV_KEYS, setKvForTesting } from "../../store/kv.ts"
import {
	deleteChannelIfCurrent,
	getChannel,
	getChannelEntry,
	getHealth,
	listChannels,
	setHealth,
	upsertChannel,
} from "../../store/channels.ts"
import { listCapabilities } from "../../store/capabilities.ts"
import { SECRET_MASK } from "./serialize.ts"
import type { ChannelHealth } from "../../types/stats.ts"

function mockProbeFetch(input: RequestInfo | URL): Promise<Response> {
	const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
	if (url.endsWith("/v1/models")) {
		return Promise.resolve(Response.json({ data: [{ id: "grok-4.5" }] }))
	}
	return Promise.resolve(new Response("invalid body", { status: 400 }))
}

Deno.test({
	name: "channel redemption clears aggregate and protocol cooldowns without probing upstream",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const channel = {
			id: "redeem-me",
			name: "redeem me",
			enabled: true,
			priority: 1,
			apiKey: "key",
			compat: {
				openai: { baseUrl: "https://openai.example.com", models: ["m"] },
				anthropic: { baseUrl: "https://anthropic.example.com", models: ["m"] },
			},
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
		}
		await upsertChannel(channel)
		const cooling = {
			channelId: channel.id,
			status: "cooldown" as const,
			consecutiveFailures: 3,
			cooldownUntil: Date.now() + 60_000,
			lastError: "HTTP 429",
			lastSuccessAt: 1_700_000_000_000,
			lastProbeAt: 1_700_000_100_000,
			rateLimit: { provider: "openai" as const, observedAt: 1_700_000_200_000 },
		}
		await setHealth(cooling)
		await kv.set(KV_KEYS.protocolHealth(channel.id, "openai"), cooling)
		await kv.set(KV_KEYS.protocolHealth(channel.id, "anthropic"), {
			...cooling,
			status: "dead",
			consecutiveFailures: 8,
			lastSuccessAt: 1_600_000_000_000,
		})
		let upstreamCalls = 0
		const originalFetch = globalThis.fetch
		globalThis.fetch = (() => {
			upstreamCalls++
			return Promise.reject(new Error("redemption must not probe"))
		}) as typeof fetch

		try {
			const response = await createChannelsApp().request(`/${channel.id}/redeem`, {
				method: "POST",
			})
			assertEquals(response.status, 200)
			assertEquals((await response.json()).channel.health.status, "available")
			assertEquals((await getHealth(channel.id))?.status, "available")
			const openai = (await kv.get<ChannelHealth>(
				KV_KEYS.protocolHealth(channel.id, "openai"),
			)).value
			const anthropic = (await kv.get<ChannelHealth>(
				KV_KEYS.protocolHealth(channel.id, "anthropic"),
			)).value
			assertEquals(openai?.status, "available")
			assertEquals(anthropic?.status, "available")
			assertEquals(openai?.lastSuccessAt, 1_700_000_000_000)
			assertEquals(openai?.lastProbeAt, 1_700_000_100_000)
			assertEquals(openai?.rateLimit, cooling.rateLimit)
			assertEquals(anthropic?.lastSuccessAt, 1_600_000_000_000)
			assertEquals(upstreamCalls, 0)
		} finally {
			globalThis.fetch = originalFetch
			closeKv()
		}
	},
})

Deno.test({
	name: "changing cooldown to zero automatically redeems old health",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const channel = {
			id: "enable-unlimited-retry",
			name: "enable unlimited retry",
			enabled: true,
			priority: 1,
			apiKey: "key",
			cooldownMs: 60_000,
			compat: { openai: { baseUrl: "https://example.com", models: ["m"] } },
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
		}
		try {
			await upsertChannel(channel)
			const dead: ChannelHealth = {
				channelId: channel.id,
				status: "dead",
				consecutiveFailures: 8,
				lastSuccessAt: 123,
				lastError: "HTTP 429",
			}
			await setHealth(dead)
			await kv.set(KV_KEYS.protocolHealth(channel.id, "openai"), dead)
			const version = (await getChannelEntry(channel.id)).versionstamp

			const response = await createChannelsApp().request(`/${channel.id}`, {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ version, cooldownMs: 0 }),
			})
			assertEquals(response.status, 200)
			assertEquals((await response.json()).channel.health.status, "available")
			assertEquals((await getChannel(channel.id))?.cooldownMs, 0)
			const redeemed = await getHealth(channel.id)
			assertEquals(redeemed?.status, "available")
			assertEquals(redeemed?.lastSuccessAt, 123)
			assertEquals(redeemed?.lastError, undefined)
		} finally {
			closeKv()
		}
	},
})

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
					version: created.version,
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
					version: updated.version,
					notes: "",
					cooldownMs: null,
					pluginId: "",
					pluginExtra: {},
				}),
			})
			assertEquals(clearedResponse.status, 200)
			const clearedChannel = (await clearedResponse.json()).channel
			const cleared = await getChannel(created.id)
			assertEquals(cleared?.notes, undefined)
			assertEquals(cleared?.cooldownMs, undefined)
			assertEquals(cleared?.pluginId, undefined)
			assertEquals(cleared?.pluginExtra, undefined)

			globalThis.fetch = (() => Promise.reject(new Error("upstream unavailable"))) as typeof fetch
			const disabledResponse = await app.request(`/${created.id}`, {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ version: clearedChannel.version, enabled: false }),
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
			const currentVersion = async () =>
				(await getChannelEntry("generic-origin-guard")).versionstamp!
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
						version: await currentVersion(),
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
					version: await currentVersion(),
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
					version: await currentVersion(),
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
					version: (await getChannelEntry("balance-origin-guard")).versionstamp,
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
	name: "oversized channel fields are refused with 400 before any upstream probe",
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
		try {
			const app = createChannelsApp()
			const base = {
				name: "oversized",
				apiKey: "key",
				compat: { openai: { baseUrl: "https://example.com" } },
			}
			for (
				const [label, patch] of [
					["name", { name: "n".repeat(100_000) }],
					["apiKey", { apiKey: "k".repeat(200_000) }],
					["notes", { notes: "x".repeat(200_000) }],
					// Each id is inside MAX_MODEL_ID_CHARS and the count is inside
					// MAX_MODELS_PER_CHANNEL, yet the assembled record is far past the
					// store's 64 KiB per-value cap.
					[
						"compat.openai.models",
						{
							compat: {
								openai: {
									baseUrl: "https://example.com",
									models: Array.from({ length: 2_000 }, () => "m".repeat(512)),
								},
							},
						},
					],
					[
						"modelMap",
						{
							modelMap: Object.fromEntries(
								Array.from({ length: 2_000 }, (_, i) => [`s${i}`, "t".repeat(512)]),
							),
						},
					],
					["pluginExtra value", { pluginExtra: { token: "t".repeat(100_000) } }],
				] as const
			) {
				const response = await app.request("/", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ ...base, ...patch }),
				})
				assertEquals(response.status, 400, `${label} must be rejected, not stored`)
				const payload = await response.json()
				assertEquals(payload.error.type, "invalid_request_error", label)
				// Nothing was persisted, and no upstream call was spent on a request
				// that could never have committed.
				assertEquals(await listChannels(), [], label)
				assertEquals(fetches, 0, `${label} must not reach the upstream`)
			}
		} finally {
			globalThis.fetch = originalFetch
			closeKv()
		}
	},
})

Deno.test({
	name: "an oversized channel id in the path is a client error, not a store failure",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		try {
			const app = createChannelsApp()
			// KV refuses a key over 2049 bytes from inside the read itself, so an
			// unbounded path parameter failed as an opaque 500.
			const huge = "i".repeat(100_000)
			for (
				const [method, path] of [
					["GET", `/${huge}`],
					["DELETE", `/${huge}?version=x`],
					["POST", `/${huge}/probe`],
				] as const
			) {
				const response = await app.request(path, { method })
				assertEquals(response.status, 400, `${method} ${method === "GET" ? "read" : "write"}`)
				assertEquals((await response.json()).error.type, "invalid_request_error")
			}
		} finally {
			closeKv()
		}
	},
})

Deno.test({
	name: "cooldownMs is bounded so a mistyped value cannot bench a channel forever",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		globalThis.fetch = mockProbeFetch as typeof fetch
		try {
			const app = createChannelsApp()
			const create = (cooldownMs: unknown) =>
				app.request("/", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						name: "cooldown",
						apiKey: "key",
						compat: { openai: { baseUrl: "https://example.com" } },
						cooldownMs,
					}),
				})

			// A fixed cooldown is applied verbatim, so 1e300 ms removes the channel
			// from rotation permanently with no operator-visible recovery.
			for (const value of [1e300, Number.MAX_VALUE, 25 * 60 * 60_000]) {
				const response = await create(value)
				assertEquals(response.status, 400, `cooldownMs=${value}`)
				const payload = await response.json()
				assertEquals(payload.error.type, "invalid_request_error")
				assertEquals(payload.error.message.includes("cooldownMs"), true)
			}

			// The documented ceiling itself is still accepted.
			const accepted = await create(24 * 60 * 60_000)
			assertEquals(accepted.status, 201)
			assertEquals((await accepted.json()).channel.cooldownMs, 24 * 60 * 60_000)

			// And priority stays bounded to a range the UI can render.
			const badPriority = await app.request("/", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					name: "priority",
					apiKey: "key",
					compat: { openai: { baseUrl: "https://example.com" } },
					priority: 1e300,
				}),
			})
			assertEquals(badPriority.status, 400)
			assertEquals((await badPriority.json()).error.message.includes("priority"), true)
		} finally {
			globalThis.fetch = originalFetch
			closeKv()
		}
	},
})

Deno.test({
	name: "a second admin's stale form cannot silently revert a newer channel update",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		globalThis.fetch = mockProbeFetch as typeof fetch
		try {
			await upsertChannel({
				id: "lost-update",
				name: "original",
				enabled: true,
				priority: 1,
				apiKey: "stored-secret",
				notes: "original note",
				compat: {
					openai: {
						baseUrl: "https://provider.example",
						models: ["m"],
						transport: { auth: { mode: "none" } },
					},
				},
				createdAt: "2026-01-01T00:00:00.000Z",
				updatedAt: "2026-01-01T00:00:00.000Z",
			})
			const app = createChannelsApp()

			// Admin A opens the edit form and holds it.
			const aRead = await (await app.request("/lost-update")).json()
			const aVersion = aRead.channel.version
			assertEquals(typeof aVersion, "string")
			assertEquals(aRead.channel.priority, 1)

			// Admin B saves first, from the same starting version.
			const bSave = await app.request("/lost-update", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					version: aVersion,
					priority: 99,
					notes: "B's note",
				}),
			})
			assertEquals(bSave.status, 200)
			const bVersion = (await bSave.json()).channel.version
			assertEquals(typeof bVersion, "string")
			assertNotEquals(bVersion, aVersion)

			// Admin A now submits the form they loaded before B's write. Both take the
			// metadata-only fast path, so nothing about the request itself signals a
			// conflict — only the version does.
			const aSave = await app.request("/lost-update", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					version: aVersion,
					priority: 1,
					notes: "original note",
				}),
			})
			assertEquals(aSave.status, 409)
			assertEquals((await aSave.json()).error.type, "conflict_error")

			// B's write survived intact.
			const stored = await getChannel("lost-update")
			assertEquals(stored?.priority, 99)
			assertEquals(stored?.notes, "B's note")

			// Re-reading gives A a version that works.
			const retry = await app.request("/lost-update", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ version: bVersion, priority: 5 }),
			})
			assertEquals(retry.status, 200)
			assertEquals((await getChannel("lost-update"))?.priority, 5)

			// A write with no version at all is refused rather than treated as
			// "whatever is current" — defaulting would restore the silent overwrite.
			const noVersion = await app.request("/lost-update", {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ priority: 7 }),
			})
			assertEquals(noVersion.status, 400)
			assertEquals((await noVersion.json()).error.type, "invalid_request_error")
			assertEquals((await getChannel("lost-update"))?.priority, 5)
		} finally {
			globalThis.fetch = originalFetch
			closeKv()
		}
	},
})

Deno.test({
	name: "a stale delete cannot discard a channel someone else just reconfigured",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		try {
			await upsertChannel({
				id: "stale-route-delete",
				name: "original",
				enabled: true,
				priority: 1,
				apiKey: "key",
				compat: { openai: { baseUrl: "https://example.com", models: ["m"] } },
				createdAt: "2026-01-01T00:00:00.000Z",
				updatedAt: "2026-01-01T00:00:00.000Z",
			})
			const app = createChannelsApp()
			const staleVersion = (await getChannelEntry("stale-route-delete")).versionstamp!
			await upsertChannel({
				id: "stale-route-delete",
				name: "reconfigured by someone else",
				enabled: true,
				priority: 1,
				apiKey: "key",
				compat: { openai: { baseUrl: "https://example.com", models: ["m"] } },
				createdAt: "2026-01-01T00:00:00.000Z",
				updatedAt: "2026-01-02T00:00:00.000Z",
			})

			const stale = await app.request(
				`/stale-route-delete?version=${encodeURIComponent(staleVersion)}`,
				{ method: "DELETE" },
			)
			assertEquals(stale.status, 409)
			assertEquals((await stale.json()).error.type, "conflict_error")
			assertEquals((await getChannel("stale-route-delete"))?.name, "reconfigured by someone else")

			const missingVersion = await app.request("/stale-route-delete", { method: "DELETE" })
			assertEquals(missingVersion.status, 400)
			assertEquals(await getChannel("stale-route-delete") !== null, true)

			const current = (await getChannelEntry("stale-route-delete")).versionstamp!
			const deleted = await app.request(
				`/stale-route-delete?version=${encodeURIComponent(current)}`,
				{ method: "DELETE" },
			)
			assertEquals(deleted.status, 200)
			assertEquals(await getChannel("stale-route-delete"), null)
		} finally {
			closeKv()
		}
	},
})

Deno.test({
	name: "channel reads expose the version the UI must send back on write",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		try {
			await upsertChannel({
				id: "version-exposed",
				name: "version exposed",
				enabled: true,
				priority: 1,
				apiKey: "key",
				compat: { openai: { baseUrl: "https://example.com", models: ["m"] } },
				createdAt: "2026-01-01T00:00:00.000Z",
				updatedAt: "2026-01-01T00:00:00.000Z",
			})
			const app = createChannelsApp()
			const expected = (await getChannelEntry("version-exposed")).versionstamp

			// The list is what the admin UI builds its edit form from, so the version
			// has to be present there too — not only on the detail read.
			const listed = await (await app.request("/")).json()
			assertEquals(listed.channels[0].version, expected)
			const detail = await (await app.request("/version-exposed")).json()
			assertEquals(detail.channel.version, expected)
		} finally {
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
			// Both requests are built from the SAME version, which is what makes this
			// a probe race rather than a stale-form submission: each is current when
			// it is issued, and only the commit order decides the loser.
			const startVersion = (await getChannelEntry("concurrent-update")).versionstamp!
			const update = (name: string, baseUrl: string) =>
				app.request("/concurrent-update", {
					method: "PUT",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						version: startVersion,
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
				body: JSON.stringify({
					version: shown.channel.version,
					name: "renamed",
					pluginExtra: shownExtra,
				}),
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
					version: (await getChannelEntry("mask-roundtrip")).versionstamp,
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

Deno.test({
	name: "probe failure override requires confirmation and preserves the failed capability",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		globalThis.fetch = (() =>
			Promise.resolve(
				Response.json(
					{ error: { message: "probing is disabled by origin policy" } },
					{ status: 403 },
				),
			)) as typeof fetch
		try {
			const app = createChannelsApp()
			const input = {
				name: "manual probe override",
				enabled: true,
				apiKey: "secret-never-return",
				compat: {
					openai: {
						baseUrl: "https://provider.example",
						onlyEndpoint: "chat",
						models: ["manual-model"],
					},
				},
			}

			const first = await app.request("/", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(input),
			})
			assertEquals(first.status, 400)
			const rejected = await first.json()
			assertEquals(rejected.error.type, "validation_error")
			assertEquals(rejected.error.details, [{
				protocol: "openai",
				code: "unreachable",
				probeCode: "auth_rejected",
			}])
			assertEquals(rejected.error.override, { allowed: true, token: "probe_failure" })
			assertEquals(
				rejected.error.reasons.some((reason: string) =>
					reason.includes("probing is disabled by origin policy")
				),
				true,
			)
			assertEquals(JSON.stringify(rejected).includes("secret-never-return"), false)
			assertEquals(await listChannels(), [])

			const confirmed = await app.request("/", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ ...input, probeFailureOverride: true }),
			})
			assertEquals(confirmed.status, 201)
			const saved = await confirmed.json()
			assertEquals(saved.channel.enabled, false)
			assertEquals(saved.channel.capabilities.openai.reachable, false)
			assertEquals(
				saved.channel.capabilities.openai.error.includes(
					"probing is disabled by origin policy",
				),
				true,
			)
			assertEquals(JSON.stringify(saved).includes("secret-never-return"), false)
		} finally {
			globalThis.fetch = originalFetch
			closeKv()
		}
	},
})
