import { assert, assertEquals, assertLess, assertMatch } from "@std/assert"
import type { Channel } from "../../types/channel.ts"
import type { ChannelCapabilities } from "../../types/capability.ts"
import { effectiveModels, validateChannel } from "../compat.ts"
import { buildModelCatalog } from "../models/discovery.ts"
import { MAX_CONCURRENT_DEPLOYMENT_PROBES, probeChannel } from "./capability.ts"

function testChannel(partial: Partial<Channel> = {}): Channel {
	return {
		id: "c1",
		name: "test",
		enabled: true,
		priority: 1,
		apiKey: "channel-key",
		compat: { openai: { baseUrl: "https://api.example.com" } },
		createdAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
		...partial,
	}
}

Deno.test({
	name: "an out-of-credits refusal confirms the endpoint instead of hiding it",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		// The live failure. A relay serving grok answered the chat probe with "You
		// have run out of credits or need a Grok subscription" on an ordinary
		// rejection status. That is a statement about the wallet and proof the route
		// is there — the request reached billing, which sits behind routing — but it
		// read as `unavailable`, so `chat: false` was recorded and every
		// conversational model the channel served became unroutable. The reader saw
		// grok-4.5 in the picker and got "matching upstreams serve this model but
		// expose no endpoint that can carry this request" in a millisecond.
		//
		// Distinct from the 401/403 branch, which keeps an exhausted shared pool out
		// of rotation: there the credential itself was the gate. Here the key was
		// accepted, and a top-up or a daily reset fixes the balance without changing
		// what the channel serves — so the endpoint is recorded as present and the
		// upstream's own words reach the reader on the next request.
		globalThis.fetch = ((input: string | URL | Request) => {
			const url = String(input instanceof Request ? input.url : input)
			if (url.includes("/models")) {
				return Promise.resolve(Response.json({ data: [{ id: "grok-4.5" }] }))
			}
			if (url.includes("/chat/completions")) {
				return Promise.resolve(Response.json({
					error: {
						message:
							"You have run out of credits or need a Grok subscription. Add credits at " +
							"https://grok.com/?_s=usage or upgrade at https://grok.com/supergrok.",
					},
				}, { status: 400 }))
			}
			return Promise.resolve(new Response("not found", { status: 404 }))
		}) as typeof fetch
		try {
			const caps = await probeChannel(testChannel())
			assertEquals(caps.openai?.endpoints.chat, true)
			assertEquals(caps.openai?.reachable, true)
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "a spent balance in Chinese is read the same way",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		// This deployment's relays answer in Chinese, so the phrases have to be
		// matched too — an English-only rule would leave the same outage in place for
		// every domestic relay.
		globalThis.fetch = ((input: string | URL | Request) => {
			const url = String(input instanceof Request ? input.url : input)
			if (url.includes("/models")) {
				return Promise.resolve(Response.json({ data: [{ id: "m1" }] }))
			}
			if (url.includes("/chat/completions")) {
				return Promise.resolve(
					Response.json({ error: { message: "余额不足，请充值后再试" } }, {
						status: 402,
					}),
				)
			}
			return Promise.resolve(new Response("not found", { status: 404 }))
		}) as typeof fetch
		try {
			const caps = await probeChannel(testChannel())
			assertEquals(caps.openai?.endpoints.chat, true)
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "an Anthropic model listing is requested past its 20-item default page",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		// Anthropic's /v1/models paginates at 20 by default, so a bare GET lost every
		// model past the twentieth. On an Anthropic-only channel those never entered
		// the catalogue and no re-probe would ever find them — the listing is not
		// wrong, just truncated, so nothing looked broken.
		let listingUrl = ""
		globalThis.fetch = ((input: RequestInfo | URL) => {
			const url = String(input instanceof Request ? input.url : input)
			if (url.includes("/models")) {
				listingUrl = url
				return Promise.resolve(Response.json({
					data: Array.from({ length: 25 }, (_, i) => ({ id: `claude-${i}` })),
				}))
			}
			if (url.includes("/messages")) {
				return Promise.resolve(
					Response.json({ error: { message: "max_tokens is required" } }, {
						status: 400,
					}),
				)
			}
			return Promise.resolve(new Response("not found", { status: 404 }))
		}) as typeof fetch
		try {
			const caps = await probeChannel(testChannel({
				compat: { anthropic: { baseUrl: "https://api.anthropic.example" } },
			}))
			assertMatch(listingUrl, /[?&]limit=1000\b/)
			assertEquals(caps.anthropic?.models?.length, 25)
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "a transient /models failure keeps the previous listing instead of blanking it",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		// The outage this guards. `fetchModels` collapsed a network blip, a 429 on the
		// listing, an oversized body and unparseable JSON alike into "no models", and
		// the sweep wrote that unconditionally — so a channel whose inference
		// endpoints had just probed healthy served nothing at all until the next
		// successful sweep, every request refused before an upstream was contacted.
		globalThis.fetch = ((input: RequestInfo | URL) => {
			const url = String(input instanceof Request ? input.url : input)
			if (url.includes("/models")) return Promise.reject(new TypeError("connection reset"))
			if (url.includes("/chat/completions")) {
				return Promise.resolve(
					Response.json({ error: { message: "messages is required" } }, { status: 400 }),
				)
			}
			return Promise.resolve(new Response("not found", { status: 404 }))
		}) as typeof fetch
		try {
			const previous: ChannelCapabilities = {
				probedAt: Date.now() - 60_000,
				openai: {
					reachable: true,
					endpoints: { models: true, chat: true },
					models: ["kept-a", "kept-b"],
					modelModalities: { "kept-b": { output: ["image"] } },
				},
			}
			const caps = await probeChannel(testChannel(), { previous })
			// This sweep's own verdicts stand: chat was confirmed, and the listing
			// endpoint is reported as it answered now, not as it answered before.
			assertEquals(caps.openai?.endpoints.chat, true)
			assertEquals(caps.openai?.endpoints.models, false)
			// But the models are carried forward, because a listing that could not be
			// read is not an empty listing.
			assertEquals(caps.openai?.models, ["kept-a", "kept-b"])
			// Carried together with the ids they key: dropping them would turn
			// "declared image-only" back into "unknown" and re-admit a generator to the
			// chat catalogue.
			assertEquals(caps.openai?.modelModalities, { "kept-b": { output: ["image"] } })
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "a listing shape the gateway cannot read is not treated as an empty catalogue",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		// A 200 in a wrapper no known shape matches — here `{data:{models:[...]}}`,
		// where `data` is a non-array object so the `??` chain stops before `models`.
		// Read as "empty" this recurs on every sweep, with no transient component.
		globalThis.fetch = ((input: RequestInfo | URL) => {
			const url = String(input instanceof Request ? input.url : input)
			if (url.includes("/models")) {
				return Promise.resolve(Response.json({ data: { models: [{ id: "hidden" }] } }))
			}
			if (url.includes("/chat/completions")) {
				return Promise.resolve(
					Response.json({ error: { message: "messages is required" } }, { status: 400 }),
				)
			}
			return Promise.resolve(new Response("not found", { status: 404 }))
		}) as typeof fetch
		try {
			const previous: ChannelCapabilities = {
				probedAt: Date.now() - 60_000,
				openai: {
					reachable: true,
					endpoints: { models: true, chat: true },
					models: ["kept"],
				},
			}
			const caps = await probeChannel(testChannel(), { previous })
			// The endpoint answered, so `models: true` is correct here — the shape, not
			// the route, is what went unrecognized.
			assertEquals(caps.openai?.endpoints.models, true)
			assertEquals(caps.openai?.models, ["kept"])
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "a listing that is genuinely empty replaces the previous one",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		// The other side of the distinction: a readable listing that really has no
		// models must not be overridden by a stale one, or a channel that stopped
		// serving a model would keep advertising it indefinitely.
		globalThis.fetch = ((input: RequestInfo | URL) => {
			const url = String(input instanceof Request ? input.url : input)
			if (url.includes("/models")) return Promise.resolve(Response.json({ data: [] }))
			if (url.includes("/chat/completions")) {
				return Promise.resolve(
					Response.json({ error: { message: "messages is required" } }, { status: 400 }),
				)
			}
			return Promise.resolve(new Response("not found", { status: 404 }))
		}) as typeof fetch
		try {
			const previous: ChannelCapabilities = {
				probedAt: Date.now() - 60_000,
				openai: {
					reachable: true,
					endpoints: { models: true, chat: true },
					models: ["gone"],
				},
			}
			const caps = await probeChannel(testChannel(), { previous })
			assertEquals(caps.openai?.models, [])
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "an edit-only OpenAI source is reachable without generation support",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		globalThis.fetch = ((input: RequestInfo | URL) => {
			const url = String(input instanceof Request ? input.url : input)
			if (url.endsWith("/v1/models")) {
				return Promise.resolve(Response.json({ data: [{ id: "image-editor" }] }))
			}
			if (url.endsWith("/v1/images/edits")) {
				return Promise.resolve(new Response("missing prompt", { status: 400 }))
			}
			return Promise.resolve(new Response("not found", { status: 404 }))
		}) as typeof fetch

		const channel = testChannel()
		try {
			const caps = await probeChannel(channel)
			assertEquals(caps.openai?.reachable, true)
			assertEquals(caps.openai?.endpoints.images, false)
			assertEquals(caps.openai?.endpoints.imageEdits, true)
			assertEquals(caps.openai?.error, undefined)
			assertEquals(validateChannel(channel, caps).ok, true)
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "capability probe rejects an unauthorized key even with manual models",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		globalThis.fetch = (() =>
			Promise.resolve(new Response("unauthorized", { status: 401 }))) as typeof fetch
		const channel: Channel = {
			id: "c1",
			name: "unauthorized",
			enabled: true,
			priority: 1,
			apiKey: "wrong",
			compat: { openai: { baseUrl: "https://example.com", models: ["manual"] } },
			createdAt: new Date().toISOString(),
			updatedAt: new Date().toISOString(),
		}
		try {
			const caps = await probeChannel(channel)
			assertEquals(caps.openai?.reachable, false)
			assertEquals(validateChannel(channel, caps).ok, false)
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "capability probe merges plugin models from a nonstandard authenticated catalog",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string"
				? input
				: input instanceof URL
				? input.href
				: input.url
			if (url === "https://catalog.example.com/list") {
				const headers = new Headers(init?.headers)
				assertEquals(headers.get("x-panel-token"), "panel-secret")
				return Promise.resolve(Response.json({
					payload: {
						catalog: [
							{ meta: { slug: "plugin-model" } },
							{ meta: { slug: " plugin-model " } },
							{ meta: { slug: "second-plugin-model" } },
						],
					},
				}))
			}
			if (url.endsWith("/v1/models")) {
				return Promise.resolve(new Response("not found", { status: 404 }))
			}
			return Promise.resolve(new Response("invalid body", { status: 400 }))
		}) as typeof fetch

		const channel = testChannel({
			pluginId: "custom-model-discovery",
			pluginExtra: {
				models_url: "https://catalog.example.com/list",
				models_path: "payload.catalog",
				model_id_path: "meta.slug",
				auth_mode: "custom",
				header_name: "x-panel-token",
				header_value: "panel-secret",
			},
		})
		try {
			const caps = await probeChannel(channel)
			assertEquals(caps.openai?.models, ["plugin-model", "second-plugin-model"])
			assertEquals(caps.openai?.endpoints.models, false)
			assertEquals(effectiveModels(channel, "openai", caps), caps.openai?.models)
			assertEquals(validateChannel(channel, caps).ok, true)
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "manual models override plugin discovery and plugin errors preserve standard models",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		globalThis.fetch = ((input: RequestInfo | URL) => {
			const url = typeof input === "string"
				? input
				: input instanceof URL
				? input.href
				: input.url
			if (url.includes("catalog-fail")) {
				return Promise.resolve(new Response("provider error", { status: 502 }))
			}
			if (url.includes("catalog-ok")) {
				return Promise.resolve(Response.json({ data: [{ id: "plugin-model" }] }))
			}
			if (url.endsWith("/v1/models")) {
				return Promise.resolve(Response.json({ data: [{ id: "standard-model" }] }))
			}
			return Promise.resolve(new Response("invalid body", { status: 400 }))
		}) as typeof fetch

		try {
			const manual = testChannel({
				compat: {
					openai: { baseUrl: "https://api.example.com", models: ["manual-model"] },
				},
				pluginId: "custom-model-discovery",
				pluginExtra: { models_url: "https://catalog-ok.example.com", auth_mode: "none" },
			})
			const manualCaps = await probeChannel(manual)
			assertEquals(manualCaps.openai?.models, ["standard-model", "plugin-model"])
			assertEquals(effectiveModels(manual, "openai", manualCaps), ["manual-model"])

			const fallback = testChannel({
				pluginId: "custom-model-discovery",
				pluginExtra: { models_url: "https://catalog-fail.example.com", auth_mode: "none" },
			})
			const fallbackCaps = await probeChannel(fallback)
			assertEquals(fallbackCaps.openai?.models, ["standard-model"])
			assertEquals(effectiveModels(fallback, "openai", fallbackCaps), ["standard-model"])
			assertEquals(validateChannel(fallback, fallbackCaps).ok, true)
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "model discovery never sends a channel key to a different origin",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		let crossOriginFetches = 0
		globalThis.fetch = ((input: RequestInfo | URL) => {
			const url = typeof input === "string"
				? input
				: input instanceof URL
				? input.href
				: input.url
			if (url.startsWith("https://catalog.example")) crossOriginFetches++
			if (url.endsWith("/v1/models")) {
				return Promise.resolve(Response.json({ data: [{ id: "standard-model" }] }))
			}
			return Promise.resolve(new Response("invalid body", { status: 400 }))
		}) as typeof fetch
		const channel = testChannel({
			pluginId: "custom-model-discovery",
			pluginExtra: {
				models_url: "https://catalog.example/models?token=secret",
				auth_mode: "bearer",
			},
		})
		try {
			const caps = await probeChannel(channel)
			assertEquals(crossOriginFetches, 0)
			assertEquals(caps.openai?.models, ["standard-model"])
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "capability probe uses the same Azure deployment URL and auth contract as forwarding",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		const seen = new Set<string>()
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(
				typeof input === "string" ? input : input instanceof URL ? input : input.url,
			)
			assertEquals(url.searchParams.getAll("api-version"), ["2025-04-01-preview"])
			assertMatch(url.pathname, /^\/openai\/deployments\/prod-gpt\//)
			const headers = new Headers(init?.headers)
			assertEquals(headers.get("api-key"), "azure-key")
			assertEquals(headers.get("authorization"), null)
			assertEquals(init?.redirect, "error")
			seen.add(url.pathname)
			if (init?.method === "GET") {
				return Promise.resolve(new Response("missing", { status: 404 }))
			}
			return Promise.resolve(new Response("invalid body", { status: 400 }))
		}) as typeof fetch

		const channel = testChannel({
			apiKey: "azure-key",
			compat: {
				openai: {
					baseUrl: "https://resource.openai.azure.com",
					transport: { style: "azure", apiVersion: "2025-04-01-preview" },
				},
			},
			modelMap: { "gpt-4o": "prod-gpt" },
		})
		try {
			const caps = await probeChannel(channel)
			assertEquals(caps.openai?.reachable, true)
			assertEquals(caps.openai?.endpoints.models, false)
			assertEquals(caps.openai?.models, ["prod-gpt"])
			assertEquals(validateChannel(channel, caps).ok, true)
			// Every inference endpoint the gateway can route to is probed, each under
			// the deployment URL. `images/edits` is probed separately from
			// `images/generations` because a relay commonly serves one and 404s the
			// other, and inheriting the generation bit made the gateway offer image
			// editing it could not perform.
			assertEquals(
				[...seen].filter((path) => path.includes("/images/")).sort(),
				[
					"/openai/deployments/prod-gpt/images/edits",
					"/openai/deployments/prod-gpt/images/generations",
				],
			)
			// One more than the inference endpoints above: `/files` is probed too, so a
			// channel that can take an image upload can be handed a file id instead of
			// megabytes of base64 in every request body.
			assertEquals(seen.size, 7)
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "capability probe does not accept transient upstream failures as reachability",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		globalThis.fetch = (() =>
			Promise.resolve(
				new Response("temporarily unavailable", { status: 503 }),
			)) as typeof fetch
		const channel = testChannel({
			compat: { openai: { baseUrl: "https://api.example.com", models: ["manual"] } },
		})
		try {
			const caps = await probeChannel(channel)
			assertEquals(caps.openai?.reachable, false)
			// The reason names what actually happened rather than a generic
			// unavailability, because a channel rejected at save time never serves a
			// request that would explain itself in a log later. A 503 to every endpoint
			// is a source that answered but produced nothing usable.
			assertEquals(
				caps.openai?.error,
				"upstream endpoints did not answer with a usable completion",
			)
			assertEquals(validateChannel(channel, caps).ok, false)
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "Azure capability probe probes every deployment and unions their endpoints",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		const seen = new Set<string>()
		globalThis.fetch = ((input: RequestInfo | URL) => {
			const url = new URL(
				typeof input === "string" ? input : input instanceof URL ? input : input.url,
			)
			const deployment = url.pathname.split("/")[3]
			seen.add(deployment)
			return Promise.resolve(
				new Response(deployment === "bad-deployment" ? "down" : "invalid body", {
					status: deployment === "bad-deployment" ? 503 : 400,
				}),
			)
		}) as typeof fetch
		const channel = testChannel({
			apiKey: "azure-key",
			compat: {
				openai: {
					baseUrl: "https://resource.openai.azure.com",
					transport: { style: "azure", apiVersion: "2025-04-01-preview" },
				},
			},
			modelMap: { good: "good-deployment", bad: "bad-deployment" },
		})
		try {
			const caps = await probeChannel(channel)
			// Every configured deployment is still probed...
			assertEquals(seen, new Set(["good-deployment", "bad-deployment"]))
			// ...but a transiently-down deployment (503) no longer vetoes the
			// endpoints the healthy deployment (400 => exists) confirmed.
			assertEquals(caps.openai?.reachable, true)
			assertEquals(caps.openai?.endpoints.chat, true)
			assertEquals(caps.openai?.error, undefined)
			assertEquals(validateChannel(channel, caps).ok, true)
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "Azure capability probe unions endpoints across model-partitioned deployments",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		globalThis.fetch = ((input: RequestInfo | URL) => {
			const url = new URL(
				typeof input === "string" ? input : input instanceof URL ? input : input.url,
			)
			const deployment = url.pathname.split("/")[3]
			const endpoint = url.pathname.split("/").slice(4).join("/")
			// The chat deployment only serves chat/completions; the embedding
			// deployment only serves embeddings. Each 404s the other's endpoints.
			const supported = deployment === "chat-deployment"
				? endpoint === "chat/completions" || endpoint === "completions"
				: endpoint === "embeddings"
			return Promise.resolve(
				new Response(supported ? "invalid body" : "not found", {
					status: supported ? 400 : 404,
				}),
			)
		}) as typeof fetch
		const channel = testChannel({
			apiKey: "azure-key",
			compat: {
				openai: {
					baseUrl: "https://resource.openai.azure.com",
					transport: { style: "azure", apiVersion: "2025-04-01-preview" },
				},
			},
			modelMap: { "gpt-4": "chat-deployment", "text-embed": "embed-deployment" },
		})
		try {
			const caps = await probeChannel(channel)
			// Neither deployment supports both endpoints, yet the union marks both
			// as existing and the channel is reachable rather than mutually vetoed.
			assertEquals(caps.openai?.reachable, true)
			assertEquals(caps.openai?.endpoints.chat, true)
			assertEquals(caps.openai?.endpoints.completions, true)
			assertEquals(caps.openai?.endpoints.embeddings, true)
			assertEquals(caps.openai?.endpoints.responses, false)
			assertEquals(caps.openai?.endpoints.images, false)
			assertEquals(caps.openai?.error, undefined)
			assertEquals(validateChannel(channel, caps).ok, true)
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "Azure capability probe recognizes operation-not-supported 400 responses",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		globalThis.fetch = ((input: RequestInfo | URL) => {
			const url = new URL(
				typeof input === "string" ? input : input instanceof URL ? input : input.url,
			)
			if (url.pathname.endsWith("/responses")) {
				return Promise.resolve(Response.json({
					error: {
						code: "OperationNotSupported",
						message: "The responses operation does not work with this deployment",
					},
				}, { status: 400 }))
			}
			return Promise.resolve(new Response("invalid request", { status: 400 }))
		}) as typeof fetch
		const channel = testChannel({
			apiKey: "azure-key",
			compat: {
				openai: {
					baseUrl: "https://resource.openai.azure.com",
					transport: { style: "azure", apiVersion: "2025-04-01-preview" },
				},
			},
			modelMap: { model: "deployment" },
		})
		try {
			const caps = await probeChannel(channel)
			assertEquals(caps.openai?.endpoints.responses, false)
			assertEquals(caps.openai?.endpoints.chat, true)
			assertEquals(caps.openai?.reachable, true)
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "Azure capability probe bounds concurrent deployment requests",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		let active = 0
		let peak = 0
		globalThis.fetch = (() => {
			active++
			peak = Math.max(peak, active)
			return new Promise<Response>((resolve) => {
				setTimeout(() => {
					active--
					resolve(new Response("invalid request", { status: 400 }))
				}, 2)
			})
		}) as typeof fetch
		const modelMap = Object.fromEntries(
			Array.from({ length: 16 }, (_, index) => [`model-${index}`, `deployment-${index}`]),
		)
		const channel = testChannel({
			apiKey: "azure-key",
			compat: {
				openai: {
					baseUrl: "https://resource.openai.azure.com",
					transport: { style: "azure", apiVersion: "2025-04-01-preview" },
				},
			},
			modelMap,
		})
		try {
			await probeChannel(channel)
			// 16 deployments must not all be in flight at once. The ceiling is the
			// deployment bound times the endpoints probed per deployment, stated as a
			// product so adding an endpoint does not read as a concurrency regression.
			// The `+ 1` is the per-channel `/files` GET: it is issued once alongside the
			// deployment waves rather than per deployment, so it sits outside the pool
			// the bound governs and can overlap the first wave.
			const endpointsPerDeployment = 6
			assertEquals(
				peak <= MAX_CONCURRENT_DEPLOYMENT_PROBES * endpointsPerDeployment + 1,
				true,
				`peak concurrency ${peak} exceeded the deployment bound`,
			)
			// Still meaningfully bounded: far below the 16 deployments requested.
			assertEquals(peak < 16 * endpointsPerDeployment, true)
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "channel probe deadline aborts the active Azure wave and skips queued deployments",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		const signals: AbortSignal[] = []
		let startedRequests = 0
		globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
			startedRequests++
			const signal = init?.signal
			assert(signal)
			signals.push(signal)
			return new Promise<Response>((_resolve, reject) => {
				const abort = () =>
					reject(signal.reason ?? new DOMException("Aborted", "AbortError"))
				if (signal.aborted) abort()
				else signal.addEventListener("abort", abort, { once: true })
			})
		}) as typeof fetch
		const modelMap = Object.fromEntries(
			Array.from({ length: 16 }, (_, index) => [`model-${index}`, `deployment-${index}`]),
		)
		const channel = testChannel({
			apiKey: "azure-key",
			compat: {
				openai: {
					baseUrl: "https://resource.openai.azure.com",
					transport: { style: "azure", apiVersion: "2025-04-01-preview" },
				},
			},
			modelMap,
		})
		try {
			const startedAt = performance.now()
			const caps = await probeChannel(channel, { timeoutMs: 20 })
			assertLess(performance.now() - startedAt, 500)
			// Only the first wave of deployments ever starts: the deadline fires and
			// the remaining 12 are never dispatched. Stated as a product so probing
			// one more endpoint does not read as a bound regression. The `+ 1` is the
			// per-channel `/files` GET, which is dispatched once regardless of how many
			// deployments there are.
			assertEquals(startedRequests, MAX_CONCURRENT_DEPLOYMENT_PROBES * 6 + 1)
			assertEquals(signals.every((signal) => signal.aborted), true)
			assertEquals(caps.openai?.reachable, false)
			assertEquals(caps.error, "channel capability probe timed out after 20ms")
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "channel probe propagates a caller abort to active upstream requests",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		const upstreamSignals: AbortSignal[] = []
		globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
			const signal = init?.signal
			assert(signal)
			upstreamSignals.push(signal)
			return new Promise<Response>((_resolve, reject) => {
				const abort = () =>
					reject(signal.reason ?? new DOMException("Aborted", "AbortError"))
				if (signal.aborted) abort()
				else signal.addEventListener("abort", abort, { once: true })
			})
		}) as typeof fetch
		const controller = new AbortController()
		const cancelTimer = setTimeout(
			() => controller.abort(new Error("client disconnected")),
			20,
		)
		try {
			const startedAt = performance.now()
			const caps = await probeChannel(testChannel(), {
				signal: controller.signal,
				timeoutMs: 1_000,
			})
			assertLess(performance.now() - startedAt, 500)
			// One implicit deployment: the model listing plus every inference endpoint,
			// which now includes `images/edits` alongside `images/generations`, plus the
			// `/files` GET that decides whether images can be uploaded by reference.
			assertEquals(upstreamSignals.length, 8)
			assertEquals(upstreamSignals.every((signal) => signal.aborted), true)
			assertEquals(caps.openai?.reachable, false)
			assertEquals(caps.error, "channel capability probe aborted")
		} finally {
			clearTimeout(cancelTimer)
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "channel deadline cancels plugin model discovery without discarding core results",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		let discoverySignal: AbortSignal | undefined
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			const url = typeof input === "string"
				? input
				: input instanceof URL
				? input.href
				: input.url
			if (url === "https://catalog.example.com/models") {
				discoverySignal = init?.signal ?? undefined
				assert(discoverySignal)
				return new Promise<Response>((_resolve, reject) => {
					const abort = () =>
						reject(discoverySignal?.reason ?? new DOMException("Aborted", "AbortError"))
					if (discoverySignal?.aborted) abort()
					else discoverySignal?.addEventListener("abort", abort, { once: true })
				})
			}
			if (url.endsWith("/v1/models")) {
				return Promise.resolve(Response.json({ data: [{ id: "standard-model" }] }))
			}
			return Promise.resolve(new Response("invalid body", { status: 400 }))
		}) as typeof fetch
		const channel = testChannel({
			pluginId: "custom-model-discovery",
			pluginExtra: {
				models_url: "https://catalog.example.com/models",
				auth_mode: "none",
			},
		})
		try {
			const startedAt = performance.now()
			const caps = await probeChannel(channel, { timeoutMs: 20 })
			assertLess(performance.now() - startedAt, 500)
			assertEquals(discoverySignal?.aborted, true)
			assertEquals(caps.error, "channel capability probe timed out after 20ms")
			assertEquals(caps.openai?.reachable, true)
			assertEquals(caps.openai?.models, ["standard-model"])
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "capability probe rejects a 200 that is not shaped like a completion",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		// A decommissioned route that answers every POST with HTTP 200 and a status
		// envelope. Observed in the wild:
		// {"code":0,"msg":"该接口未接入公益站独立网关，旧转发链路已关闭","data":null}
		//
		// Trusting the status code here enrolled the channel with chat:true, and
		// every real request was then rejected for lacking `choices`. The channel
		// advertised models it could not serve and took its share of traffic.
		globalThis.fetch = ((input: string | URL | Request) => {
			const url = String(input instanceof Request ? input.url : input)
			if (url.includes("/models")) {
				return Promise.resolve(
					Response.json({ object: "list", data: [{ id: "ghost-model" }] }),
				)
			}
			return Promise.resolve(
				Response.json({
					code: 0,
					msg: "该接口未接入公益站独立网关，旧转发链路已关闭",
					data: null,
				}),
			)
		}) as typeof fetch
		try {
			const caps = await probeChannel(testChannel())
			assertEquals(caps.openai?.endpoints.chat, false)
			assertEquals(caps.openai?.endpoints.completions, false)
			// A models listing has no result-array contract, so discovery still works;
			// what must not happen is concluding that inference works.
			assertEquals(caps.openai?.endpoints.models, true)
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "capability probe accepts a 200 that does carry the result array",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		// Some upstreams are lax and answer an empty body with a real (if useless)
		// completion. That endpoint genuinely works, so it must still pass.
		globalThis.fetch = ((input: string | URL | Request) => {
			const url = String(input instanceof Request ? input.url : input)
			if (url.includes("/models")) {
				return Promise.resolve(Response.json({ object: "list", data: [{ id: "m1" }] }))
			}
			if (url.includes("/chat/completions")) {
				return Promise.resolve(
					Response.json({
						object: "chat.completion",
						choices: [{ index: 0, message: {} }],
					}),
				)
			}
			return Promise.resolve(new Response("nope", { status: 404 }))
		}) as typeof fetch
		try {
			const caps = await probeChannel(testChannel())
			assertEquals(caps.openai?.endpoints.chat, true)
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "capability probe treats an error envelope as proof the endpoint exists",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		// Rejecting the probe's empty body is the *correct* upstream behaviour, and
		// some return 200 with an error envelope rather than a 4xx. The endpoint is
		// clearly present, so it must not be marked unavailable.
		globalThis.fetch = ((input: string | URL | Request) => {
			const url = String(input instanceof Request ? input.url : input)
			if (url.includes("/models")) {
				return Promise.resolve(Response.json({ object: "list", data: [{ id: "m1" }] }))
			}
			if (url.includes("/chat/completions")) {
				return Promise.resolve(
					Response.json({
						error: { message: "messages is required", type: "invalid_request_error" },
					}),
				)
			}
			return Promise.resolve(new Response("nope", { status: 404 }))
		}) as typeof fetch
		try {
			const caps = await probeChannel(testChannel())
			assertEquals(caps.openai?.endpoints.chat, true)
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "a 500 is not proof an endpoint exists, whatever the body says",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		// The verdict is a rule about status. A 5xx means nothing demonstrably handled
		// the request, so it is not evidence — even when the body names a faulted
		// parameter, which under the old body-reading policy counted as proof.
		//
		// That policy is what this test used to assert, and it is gone because it did
		// not hold: every relay that phrased a refusal a new way took a channel down
		// until a pattern was added for it. Telling a transient 500 from a retired
		// route is the health layer's job, not the probe's.
		globalThis.fetch = ((input: string | URL | Request) => {
			const url = String(input instanceof Request ? input.url : input)
			if (url.includes("/models")) {
				return Promise.resolve(
					Response.json({ object: "list", data: [{ id: "gpt-image-2" }] }),
				)
			}
			if (url.includes("/images/generations")) {
				return Promise.resolve(
					Response.json({
						error: {
							message: "you must provide a model parameter",
							type: "invalid_request_error",
							param: "model",
						},
					}, { status: 500 }),
				)
			}
			return Promise.resolve(new Response("not found", { status: 404 }))
		}) as typeof fetch
		try {
			const caps = await probeChannel(testChannel())
			assertEquals(caps.openai?.endpoints.images, false)
			assertEquals(caps.openai?.endpoints.imageEdits, false)
			// The upstream's own words survive for the operator either way.
			assertMatch(String(caps.openai?.error), /model parameter/)
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "a 4xx that is not 403 or 404 confirms the endpoint",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		// The other half of the rule, and the fix for three separate outages. Each of
		// these is a true statement made by code sitting behind the route — a missing
		// field, a model the relay does not dispatch, a spent balance — and each was
		// previously read as an absent endpoint, which made every model on the channel
		// answer 503 before anything was contacted.
		const bodies: Record<string, { status: number; message: string }> = {
			"/chat/completions": { status: 400, message: "messages is required" },
			"/completions": { status: 400, message: "unknown provider for model" },
			"/responses": { status: 402, message: "You have run out of credits" },
			"/embeddings": { status: 429, message: "too many requests" },
		}
		globalThis.fetch = ((input: string | URL | Request) => {
			const url = String(input instanceof Request ? input.url : input)
			if (url.includes("/models")) {
				return Promise.resolve(Response.json({ object: "list", data: [{ id: "m1" }] }))
			}
			for (const [path, reply] of Object.entries(bodies)) {
				if (url.includes(path)) {
					return Promise.resolve(
						Response.json({ error: { message: reply.message } }, {
							status: reply.status,
						}),
					)
				}
			}
			return Promise.resolve(new Response("not found", { status: 404 }))
		}) as typeof fetch
		try {
			const caps = await probeChannel(testChannel())
			assertEquals(caps.openai?.endpoints.chat, true)
			assertEquals(caps.openai?.endpoints.completions, true)
			assertEquals(caps.openai?.endpoints.responses, true)
			assertEquals(caps.openai?.endpoints.embeddings, true)
			// A real 404 still means absent.
			assertEquals(caps.openai?.endpoints.images, false)
			assertEquals(caps.openai?.reachable, true)
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "an image-model retry confirms the endpoint without sending billable inputs",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		const imageBodies: string[] = []
		globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
			const url = String(input instanceof Request ? input.url : input)
			if (url.includes("/models")) {
				return Promise.resolve(
					Response.json({ object: "list", data: [{ id: "gpt-image-2" }] }),
				)
			}
			if (url.includes("/images/")) {
				const body = String(init?.body ?? "")
				imageBodies.push(body)
				if (url.includes("/images/generations") && body.includes("gpt-image-2")) {
					return Promise.resolve(
						Response.json({
							error: {
								message: "prompt is required",
								type: "invalid_request_error",
								param: "prompt",
							},
						}, { status: 400 }),
					)
				}
				return Promise.resolve(
					body.includes("gpt-image-2")
						? new Response("not found", { status: 404 })
						: Response.json({ error: { message: "no default image model" } }, {
							status: 500,
						}),
				)
			}
			return Promise.resolve(new Response("not found", { status: 404 }))
		}) as typeof fetch

		try {
			const caps = await probeChannel(testChannel())
			assertEquals(caps.openai?.endpoints.images, true)
			assertEquals(caps.openai?.endpoints.imageEdits, false)
			assertEquals(imageBodies, [
				"{}",
				"{}",
				'{"model":"gpt-image-2"}',
				'{"model":"gpt-image-2"}',
			])
			for (const body of imageBodies) {
				// Neither a prompt nor image bytes: naming a model must not turn a
				// capability probe into a billable request. Checked as JSON keys, since
				// the model id itself legitimately contains "image".
				const sent = JSON.parse(body) as Record<string, unknown>
				assertEquals(Object.keys(sent).filter((key) => key !== "model"), [])
			}
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "a model-dispatching relay's chat endpoint is confirmed by naming a model",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		// The shape that took a live gateway down. A relay dispatching by model
		// answers the absent `model` field before it looks at the route, so the
		// model-less probe hears "unknown provider for model" — a complaint about the
		// body, not a verdict on the endpoint. Recorded as `chat: false` it made
		// `resolveRoute` refuse every conversation on the channel, and because no
		// upstream is contacted for an unroutable model the reader got a 503 in a
		// millisecond with nothing tried and nothing excluded. The image endpoints
		// were rescued from the identical ambiguity by their own retry while chat sat
		// unconfirmed beside them.
		const chatBodies: string[] = []
		globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
			const url = String(input instanceof Request ? input.url : input)
			if (url.includes("/models")) {
				return Promise.resolve(
					Response.json({ object: "list", data: [{ id: "grok-4.5" }] }),
				)
			}
			if (url.includes("/chat/completions")) {
				const body = String(init?.body ?? "")
				chatBodies.push(body)
				if (!body.includes("grok-4.5")) {
					return Promise.resolve(
						Response.json({ error: { message: "unknown provider for model" } }, {
							status: 500,
						}),
					)
				}
				return Promise.resolve(
					Response.json({
						error: {
							message: "Invalid request: messages is required",
							param: "messages",
						},
					}, { status: 400 }),
				)
			}
			return Promise.resolve(new Response("not found", { status: 404 }))
		}) as typeof fetch
		try {
			const caps = await probeChannel(testChannel())
			assertEquals(caps.openai?.endpoints.chat, true)
			// The cheap model-less probe runs first; the named one is the fallback.
			assertEquals(chatBodies.length, 2)
			assertEquals(chatBodies[0], "{}")
			assertEquals(chatBodies[1], '{"model":"grok-4.5"}')
			// Naming a model must not smuggle in messages: that would be billable.
			const sent = JSON.parse(chatBodies[1]) as Record<string, unknown>
			assertEquals(Object.keys(sent), ["model"])
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "a model the upstream says belongs to the image endpoints does not veto chat",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		// The live failure this walk exists for. A relay serving grok listed
		// `grok-imagine-image`, which the id hints do not catch — `imagine` is not
		// `imagen` — so it read as a chat candidate and spent the single retry being
		// told it "is only supported on /v1/images/generations and /v1/images/edits".
		// That left `chat: false` with `models` and both image endpoints true, which is
		// `reachable`: every grok model entered the catalogue and every request for one
		// was refused by `resolveRoute` before an upstream was contacted, so the reader
		// chose a listed model and got a 503 in a millisecond.
		//
		// The upstream named the problem exactly. Believing it and trying the next
		// model is what recovers the channel, and it is why the fix is not another
		// substring in the hint list — the next vendor would need one too.
		const chatBodies: string[] = []
		globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
			const url = String(input instanceof Request ? input.url : input)
			if (url.includes("/models")) {
				return Promise.resolve(Response.json({
					data: [{ id: "grok-imagine-image" }, { id: "grok-4.5" }],
				}))
			}
			if (url.includes("/chat/completions")) {
				const body = String(init?.body ?? "")
				chatBodies.push(body)
				if (body.includes("grok-imagine-image")) {
					return Promise.resolve(Response.json({
						error: {
							message:
								"model grok-imagine-image is only supported on /v1/images/generations and /v1/images/edits",
						},
					}, { status: 500 }))
				}
				if (body.includes("grok-4.5")) {
					return Promise.resolve(Response.json({
						error: {
							message: "Invalid request: messages is required",
							param: "messages",
						},
					}, { status: 400 }))
				}
				return Promise.resolve(
					Response.json({ error: { message: "unknown provider for model" } }, {
						status: 500,
					}),
				)
			}
			return Promise.resolve(new Response("not found", { status: 404 }))
		}) as typeof fetch
		try {
			const caps = await probeChannel(testChannel())
			assertEquals(caps.openai?.endpoints.chat, true)
			// `grok-imagine-image` is tried first, because the hints do not catch it —
			// that is the bug, reproduced. Recovery comes from the walk, not the hints:
			// the refusal names the model, so the next candidate is asked, and its
			// complaint about the missing `messages` array proves the endpoint exists.
			assertEquals(chatBodies, [
				"{}",
				'{"model":"grok-imagine-image"}',
				'{"model":"grok-4.5"}',
			])
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "the named chat walk stops at the first rejection that is not about the model",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		// The bound that keeps the walk cheap. A rejection about the credential, the
		// route, or the body is a verdict every candidate shares, so asking a second
		// model repeats a question already answered — one extra request, not three.
		const chatBodies: string[] = []
		globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
			const url = String(input instanceof Request ? input.url : input)
			if (url.includes("/models")) {
				return Promise.resolve(Response.json({
					data: [{ id: "talker-a" }, { id: "talker-b" }, { id: "talker-c" }],
				}))
			}
			if (url.includes("/chat/completions")) {
				const body = String(init?.body ?? "")
				chatBodies.push(body)
				if (body === "{}") {
					return Promise.resolve(
						Response.json({ error: { message: "unknown provider for model" } }, {
							status: 500,
						}),
					)
				}
				return Promise.resolve(
					Response.json({ error: { message: "upstream is having a bad day" } }, {
						status: 502,
					}),
				)
			}
			return Promise.resolve(new Response("not found", { status: 404 }))
		}) as typeof fetch
		try {
			const caps = await probeChannel(testChannel())
			assertEquals(caps.openai?.endpoints.chat, false)
			assertEquals(chatBodies, ["{}", '{"model":"talker-a"}'])
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "the named chat walk is bounded when every model is rejected in turn",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		// A listing is untrusted input and can be long. Every candidate answering
		// "wrong model" must not turn one probe into a scan of the catalogue.
		const chatBodies: string[] = []
		globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
			const url = String(input instanceof Request ? input.url : input)
			if (url.includes("/models")) {
				return Promise.resolve(Response.json({
					data: Array.from({ length: 12 }, (_, i) => ({ id: `talker-${i}` })),
				}))
			}
			if (url.includes("/chat/completions")) {
				chatBodies.push(String(init?.body ?? ""))
				return Promise.resolve(
					Response.json({ error: { message: "unknown provider for model" } }, {
						status: 500,
					}),
				)
			}
			return Promise.resolve(new Response("not found", { status: 404 }))
		}) as typeof fetch
		try {
			const caps = await probeChannel(testChannel())
			assertEquals(caps.openai?.endpoints.chat, false)
			// The model-less probe, then at most MAX_NAMED_PROBE_MODELS named ones.
			assertEquals(chatBodies.length, 4)
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "the chat retry tries a chat model before the listing's image generator",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		// A generator named here would be dispatched to a model that cannot chat, and
		// its refusal ("this model does not support chat") describes the model rather
		// than the route — the same category error the retry exists to escape. So the
		// candidates are ordered, not filtered: the generator is still reachable last,
		// because on a channel whose every listed id looks like one, naming it is the
		// only way to name a model at all.
		const chatBodies: string[] = []
		globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
			const url = String(input instanceof Request ? input.url : input)
			if (url.includes("/models")) {
				return Promise.resolve(
					// Generator first, so picking the head of the list is not enough.
					Response.json({ data: [{ id: "gpt-image-2" }, { id: "talker" }] }),
				)
			}
			if (url.includes("/chat/completions")) {
				const body = String(init?.body ?? "")
				chatBodies.push(body)
				return Promise.resolve(
					Response.json({ error: { message: "unknown provider for model" } }, {
						status: 500,
					}),
				)
			}
			return Promise.resolve(new Response("not found", { status: 404 }))
		}) as typeof fetch
		try {
			await probeChannel(testChannel())
			assertEquals(chatBodies, ["{}", '{"model":"talker"}', '{"model":"gpt-image-2"}'])
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "a chat endpoint that is genuinely absent is not revived by the retry",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		// The counterpart, and the reason the retry is safe to add. A 404 is a
		// statement about the route that naming a model cannot change, so an
		// embeddings-only source must not be enrolled as a conversational one.
		let chatProbes = 0
		globalThis.fetch = ((input: string | URL | Request) => {
			const url = String(input instanceof Request ? input.url : input)
			if (url.includes("/models")) {
				return Promise.resolve(Response.json({ data: [{ id: "embed-1" }] }))
			}
			if (url.includes("/chat/completions")) {
				chatProbes++
				return Promise.resolve(new Response("not found", { status: 404 }))
			}
			if (url.includes("/embeddings")) {
				return Promise.resolve(
					Response.json({ error: { message: "input is required", param: "input" } }, {
						status: 400,
					}),
				)
			}
			return Promise.resolve(new Response("not found", { status: 404 }))
		}) as typeof fetch
		try {
			const caps = await probeChannel(testChannel())
			assertEquals(caps.openai?.endpoints.chat, false)
			assertEquals(caps.openai?.endpoints.embeddings, true)
			assertEquals(caps.openai?.reachable, true)
			// `missing` is settled evidence, so the retry is not spent on it.
			assertEquals(chatProbes, 1)
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "a non-ok error envelope without a faulted parameter is not proof of existence",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		// The counterpart to the test above, and the reason the parameter check is
		// narrow. A retired route still returns an error object, so accepting any
		// envelope on a non-ok status would enroll endpoints that answer nothing —
		// the same false positive the empty-body probe exists to catch.
		globalThis.fetch = ((input: string | URL | Request) => {
			const url = String(input instanceof Request ? input.url : input)
			if (url.includes("/models")) {
				return Promise.resolve(Response.json({ object: "list", data: [{ id: "m1" }] }))
			}
			if (url.includes("/chat/completions")) {
				return Promise.resolve(
					Response.json({ error: { message: "internal error", type: "server_error" } }, {
						status: 500,
					}),
				)
			}
			return Promise.resolve(new Response("not found", { status: 404 }))
		}) as typeof fetch
		try {
			const caps = await probeChannel(testChannel())
			assertEquals(caps.openai?.endpoints.chat, false)
			assertEquals(caps.openai?.reachable, false)
			// The upstream's own words survive, which is what makes this diagnosable.
			assertMatch(String(caps.openai?.error), /internal error/)
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "an unconfirmed endpoint keeps the upstream explanation for the operator",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		// A reachable channel discards the aggregate `error`, so a single endpoint
		// failing on its own used to leave a bare `false` with no explanation
		// anywhere. The body is read on every status so the reason exists at all.
		globalThis.fetch = ((input: string | URL | Request) => {
			const url = String(input instanceof Request ? input.url : input)
			if (url.includes("/models")) {
				return Promise.resolve(Response.json({ object: "list", data: [{ id: "m1" }] }))
			}
			if (url.includes("/chat/completions")) {
				return Promise.resolve(
					Response.json(
						{ error: { message: "messages is required", param: "messages" } },
						{
							status: 400,
						},
					),
				)
			}
			// A 5xx: nothing demonstrably handled this, so the endpoint stays
			// unconfirmed and the upstream's words are what explain it.
			return Promise.resolve(
				Response.json(
					{ error: { message: "image generation is disabled for this tier" } },
					{
						status: 503,
					},
				),
			)
		}) as typeof fetch
		try {
			const caps = await probeChannel(testChannel())
			assertEquals(caps.openai?.reachable, true)
			assertEquals(caps.openai?.endpoints.images, false)
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "an image endpoint is confirmed by naming a model the listing advertises",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		// A relay that substitutes its own default model answers a model-less probe
		// with a complaint about that substituted default — "no available channel
		// for model dall-e" — which says nothing about the endpoint. Read as a
		// verdict it recorded generation missing, so the channel was enrolled with an
		// image model that could never be routed to. Naming a model the listing does
		// advertise makes the upstream complain about the absent prompt instead.
		const bodies: string[] = []
		globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
			const url = String(input instanceof Request ? input.url : input)
			if (url.includes("/models")) {
				return Promise.resolve(
					Response.json({ object: "list", data: [{ id: "gpt-image-2" }] }),
				)
			}
			if (url.includes("/images/generations")) {
				const body = String(init?.body ?? "")
				bodies.push(body)
				if (!body.includes("gpt-image-2")) {
					return Promise.resolve(
						Response.json({
							error: {
								message: "No available channel for model dall-e (distributor)",
							},
						}, { status: 503 }),
					)
				}
				return Promise.resolve(
					Response.json({
						error: { message: "prompt is required", param: "prompt" },
					}, { status: 400 }),
				)
			}
			return Promise.resolve(new Response("not found", { status: 404 }))
		}) as typeof fetch
		try {
			const caps = await probeChannel(testChannel())
			assertEquals(caps.openai?.endpoints.images, true)
			// The cheap model-less probe runs first; the named one is the fallback.
			assertEquals(bodies.length, 2)
			assertEquals(bodies[0], "{}")
			assert(bodies[1].includes("gpt-image-2"))
			// Naming a model must not smuggle in a prompt: that would be billable.
			assert(!bodies[1].includes("prompt"))
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "a model-named image probe is not attempted when the listing has no image model",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		// The retry costs an extra upstream request per probe, so it is spent only
		// where it can settle the question. A chat-only listing cannot.
		let imageProbes = 0
		globalThis.fetch = ((input: string | URL | Request) => {
			const url = String(input instanceof Request ? input.url : input)
			if (url.includes("/models")) {
				return Promise.resolve(Response.json({ object: "list", data: [{ id: "talker" }] }))
			}
			if (url.includes("/images/")) {
				imageProbes++
				return Promise.resolve(new Response("nope", { status: 503 }))
			}
			if (url.includes("/chat/completions")) {
				return Promise.resolve(
					Response.json({ error: { message: "messages required", param: "messages" } }, {
						status: 400,
					}),
				)
			}
			return Promise.resolve(new Response("not found", { status: 404 }))
		}) as typeof fetch
		try {
			const caps = await probeChannel(testChannel())
			assertEquals(caps.openai?.endpoints.images, false)
			// One generations probe and one edits probe, with no retry for either.
			assertEquals(imageProbes, 2)
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "an unreadable error body does not discard the status that came with it",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		// Reading the body is for diagnosis, not for the verdict. An oversized error
		// page would otherwise throw past the whole classification and report the
		// endpoint unreachable, so a 400 that proves the endpoint exists became
		// "error" on the strength of the page's size — and a channel whose endpoints
		// all answer that way is refused at save.
		globalThis.fetch = ((input: string | URL | Request) => {
			const url = String(input instanceof Request ? input.url : input)
			if (url.includes("/models")) {
				return Promise.resolve(Response.json({ object: "list", data: [{ id: "m1" }] }))
			}
			if (url.includes("/chat/completions")) {
				// A declared length far past the probe's ceiling: refused before a byte
				// is read.
				return new Response("x", {
					status: 400,
					headers: { "content-length": String(1024 * 1024) },
				}) as unknown as Promise<Response>
			}
			return Promise.resolve(new Response("not found", { status: 404 }))
		}) as typeof fetch
		try {
			const caps = await probeChannel(testChannel())
			// The status still decides: 400 is a validating endpoint.
			assertEquals(caps.openai?.endpoints.chat, true)
			assertEquals(caps.openai?.reachable, true)
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "a 405 on a route the relay retired is not proof it exists",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		// The cost of a status-only rule, stated plainly. 405 means the path was
		// matched and the method refused, so by the rule the endpoint is there — and
		// this relay is lying about a route it retired.
		//
		// Accepted deliberately. Being wrong here spends one request that relays the
		// upstream's own "no handler for this path" to the reader. Being wrong the
		// other way — the body-reading policy this replaced — made three separate
		// relays vanish entirely, every model answering 503 before anything was
		// contacted, because each phrased its refusal in a way no pattern matched.
		globalThis.fetch = ((input: string | URL | Request) => {
			const url = String(input instanceof Request ? input.url : input)
			if (url.includes("/models")) {
				return Promise.resolve(Response.json({ object: "list", data: [{ id: "m1" }] }))
			}
			if (url.includes("/chat/completions")) {
				return Promise.resolve(
					Response.json({ error: { message: "messages required", param: "messages" } }, {
						status: 400,
					}),
				)
			}
			return Promise.resolve(
				Response.json({
					error: { message: "no handler for this path", type: "invalid_request_error" },
				}, { status: 405 }),
			)
		}) as typeof fetch
		try {
			const caps = await probeChannel(testChannel())
			assertEquals(caps.openai?.endpoints.chat, true)
			// A 405 counts, which is the tradeoff: an endpoint that answers nothing is
			// recorded present rather than a working one being recorded absent.
			assertEquals(caps.openai?.endpoints.embeddings, true)
			assertEquals(caps.openai?.endpoints.images, true)
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "an auth-shaped rejection declaring a quota is not treated as a bad credential",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		// Shared free pools report an exhausted quota as 403 with a rate-limit
		// envelope. Reading that as a revoked key benches a working channel over a
		// condition that clears on its own, and discards the reset time the upstream
		// just supplied.
		globalThis.fetch = ((input: string | URL | Request) => {
			const url = String(input instanceof Request ? input.url : input)
			if (url.includes("/models")) {
				return Promise.resolve(Response.json({ object: "list", data: [{ id: "m1" }] }))
			}
			return Promise.resolve(
				Response.json({
					error: {
						message: "本时段全站额度已用完，请在 今天 21:00 后再试",
						type: "rate_limit_error",
						code: "global_fixed_window_quota_exhausted",
					},
				}, { status: 403, headers: { "retry-after": "5169" } }),
			)
		}) as typeof fetch
		try {
			const caps = await probeChannel(testChannel())
			assertEquals(caps.openai?.reachable, false)
			// Named as a quota problem, not an authentication one.
			assertMatch(String(caps.openai?.error), /quota is exhausted/)
			// And the upstream's own words survive, since this channel will never
			// serve a request that could log them.
			assertMatch(String(caps.openai?.error), /21:00/)
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "a status-envelope source is not blamed on authentication",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		// A retired relay answers 200 with a status envelope on most endpoints while
		// one of them reports a spent quota. Reporting "authentication rejected" here
		// sends the operator to check a credential that was never the problem.
		globalThis.fetch = ((input: string | URL | Request) => {
			const url = String(input instanceof Request ? input.url : input)
			if (url.includes("/models")) {
				return Promise.resolve(Response.json({ object: "list", data: [{ id: "m1" }] }))
			}
			if (url.includes("/responses")) {
				return Promise.resolve(
					Response.json({ error: { message: "no quota", type: "rate_limit_error" } }, {
						status: 403,
					}),
				)
			}
			return Promise.resolve(
				Response.json({
					code: 0,
					msg: "该接口未接入公益站独立网关，旧转发链路已关闭",
					data: null,
				}),
			)
		}) as typeof fetch
		try {
			const caps = await probeChannel(testChannel())
			assertEquals(caps.openai?.reachable, false)
			const error = String(caps.openai?.error)
			assertEquals(error.includes("authentication rejected"), false)
			// The upstream's own explanation is the actionable part.
			assertMatch(error, /未接入/)
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

// --- per-model modality capture ---------------------------------------------

/**
 * Serve a models listing and accept every inference endpoint, so a probe reduces
 * to "what did the listing say about each model".
 */
function listingFetch(listing: unknown): typeof fetch {
	return ((input: string | URL | Request) => {
		const url = String(input instanceof Request ? input.url : input)
		if (url.includes("/models")) return Promise.resolve(Response.json(listing))
		return Promise.resolve(
			Response.json({ error: { message: "missing model" } }, { status: 400 }),
		)
	}) as typeof fetch
}

Deno.test({
	name: "capability probe captures per-model modalities from an OpenRouter-shaped listing",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		// The live SenseNova listing shape, including the `openrouter.slug` marker
		// that identifies the convention these modality fields come from.
		globalThis.fetch = listingFetch({
			object: "list",
			data: [
				{
					id: "sensenova-u1-fast",
					input_modalities: ["text"],
					output_modalities: ["image"],
					"openrouter.slug": "sensenova/u1-fast",
				},
				{
					id: "deepseek-v4-flash",
					input_modalities: ["text"],
					output_modalities: ["text"],
				},
				{
					id: "sensenova-6.7-flash-lite",
					input_modalities: ["text", "image"],
					output_modalities: ["text"],
				},
			],
		})
		try {
			const caps = await probeChannel(testChannel())
			// The id list keeps its shape: every existing consumer reads string[].
			assertEquals(caps.openai?.models, [
				"sensenova-u1-fast",
				"deepseek-v4-flash",
				"sensenova-6.7-flash-lite",
			])
			assertEquals(caps.openai?.modelModalities, {
				"sensenova-u1-fast": { input: ["text"], output: ["image"] },
				"deepseek-v4-flash": { input: ["text"], output: ["text"] },
				"sensenova-6.7-flash-lite": { input: ["text", "image"], output: ["text"] },
			})
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "capability probe records no modality data for a plain OpenAI listing",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		// Exactly what OpenAI's spec defines. Inventing an empty modality map here
		// would let a reader mistake "nothing was said" for "nothing is supported".
		globalThis.fetch = listingFetch({
			object: "list",
			data: [
				{ id: "gpt-4o", object: "model", created: 1, owned_by: "openai" },
				{ id: "dall-e-3", object: "model", created: 2, owned_by: "openai" },
			],
		})
		try {
			const caps = await probeChannel(testChannel())
			assertEquals(caps.openai?.models, ["gpt-4o", "dall-e-3"])
			assertEquals(caps.openai?.modelModalities, undefined)
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "capability probe keeps modality data only for models it recorded",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		globalThis.fetch = listingFetch({
			data: [
				{ id: "kept", output_modalities: ["image"] },
				// Dropped by id normalization, so describing it would claim modality
				// data for a model this snapshot does not say it serves.
				{ id: "   ", output_modalities: ["image"] },
				{ id: 42, output_modalities: ["image"] },
				{ output_modalities: ["image"] },
			],
		})
		try {
			const caps = await probeChannel(testChannel())
			assertEquals(caps.openai?.models, ["kept"])
			assertEquals(caps.openai?.modelModalities, { kept: { output: ["image"] } })
			for (const model of Object.keys(caps.openai?.modelModalities ?? {})) {
				assertEquals(caps.openai?.models?.includes(model), true)
			}
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "capability probe survives malformed modality fields",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		// An upstream is free to send anything; a listing must never be able to
		// crash the probe and mark an otherwise healthy channel unreachable.
		globalThis.fetch = listingFetch({
			data: [
				{ id: "string-instead-of-array", output_modalities: "image" },
				{ id: "nulls", output_modalities: [null, "image", 7] },
				{ id: "empty", output_modalities: [] },
				{ id: "nested", output_modalities: [["image"]] },
				{ id: "cased", output_modalities: ["IMAGE"] },
			],
		})
		try {
			const caps = await probeChannel(testChannel())
			assertEquals(caps.openai?.reachable, true)
			const modalities = caps.openai?.modelModalities ?? {}
			// A non-array field is not a declaration at all, so no entry is made.
			assertEquals(Object.hasOwn(modalities, "string-instead-of-array"), false)
			// Unusable entries are filtered; the array itself was still published.
			assertEquals(modalities["nulls"], { output: ["image"] })
			assertEquals(modalities["empty"], { output: [] })
			assertEquals(modalities["nested"], { output: [] })
			// Casing is preserved as sent; comparison normalizes at read time.
			assertEquals(modalities["cased"], { output: ["IMAGE"] })
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "capability probe bounds the modality values it persists",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		// The listing is untrusted input that lands in a persisted record, so a
		// flood of values must not be able to grow that record without limit.
		globalThis.fetch = listingFetch({
			data: [{
				id: "flood",
				output_modalities: [
					...Array.from({ length: 200 }, (_, i) => `modality-${i}`),
					"x".repeat(500),
				],
			}],
		})
		try {
			const caps = await probeChannel(testChannel())
			const output = caps.openai?.modelModalities?.["flood"]?.output ?? []
			assertLess(output.length, 20)
			for (const modality of output) assertLess(modality.length, 65)
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "modality data flows from the probe into the image catalog",
	permissions: { env: true, read: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		globalThis.fetch = ((input: string | URL | Request) => {
			const url = String(input instanceof Request ? input.url : input)
			if (url.includes("/models")) {
				return Promise.resolve(Response.json({
					data: [
						{ id: "u1-fast", output_modalities: ["image"] },
						{ id: "v4-flash", output_modalities: ["text"] },
						{ id: "undescribed" },
					],
				}))
			}
			// Every inference endpoint validates, so the channel advertises images.
			return Promise.resolve(
				Response.json({ error: { message: "missing model" } }, { status: 400 }),
			)
		}) as typeof fetch
		try {
			const channel = testChannel()
			const caps = await probeChannel(channel)
			assertEquals(caps.openai?.endpoints.images, true)
			const catalog = buildModelCatalog([channel], new Map([[channel.id, caps]]))
			// The automatic picker is conservative: a channel-wide image endpoint
			// confirms routing, not that every undescribed model can draw. The wider
			// candidate list still lets an administrator explicitly pin a custom
			// generator whose upstream omitted modality metadata.
			assertEquals(catalog.images, ["u1-fast"])
			assertEquals(catalog.imageCandidates, ["u1-fast", "undescribed"])
			// The chat list is untouched by any of it.
			assertEquals(catalog.public, ["u1-fast", "undescribed", "v4-flash"])
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})
