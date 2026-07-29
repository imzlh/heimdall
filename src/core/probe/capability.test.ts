import { assert, assertEquals, assertLess, assertMatch } from "@std/assert"
import type { Channel } from "../../types/channel.ts"
import { effectiveModels, validateChannel } from "../compat.ts"
import { probeChannel } from "./capability.ts"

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
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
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
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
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
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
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
			assertEquals(seen.size, 5)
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
			Promise.resolve(new Response("temporarily unavailable", { status: 503 }))) as typeof fetch
		const channel = testChannel({
			compat: { openai: { baseUrl: "https://api.example.com", models: ["manual"] } },
		})
		try {
			const caps = await probeChannel(channel)
			assertEquals(caps.openai?.reachable, false)
			assertEquals(caps.openai?.error, "upstream inference endpoints are unavailable")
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
			assertEquals(peak <= 20, true)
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
				const abort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"))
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
			assertEquals(startedRequests, 20)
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
				const abort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"))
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
			assertEquals(upstreamSignals.length, 6)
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
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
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
