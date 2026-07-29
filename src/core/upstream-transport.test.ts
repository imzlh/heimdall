import { assertEquals, assertMatch } from "@std/assert"
import type { Channel } from "../types/channel.ts"
import {
	buildUpstreamTarget,
	channelRequiresApiKey,
	channelTransportConfigError,
	configuredStreamFraming,
	transportConfiguredModels,
} from "./upstream-transport.ts"

function channel(partial: Partial<Channel> = {}): Channel {
	return {
		id: "transport-test",
		name: "transport-test",
		enabled: true,
		priority: 0,
		apiKey: "secret-key",
		compat: { openai: { baseUrl: "https://provider.example/root" } },
		createdAt: "",
		updatedAt: "",
		...partial,
	}
}

Deno.test("upstream transport preserves the standard URL and Bearer defaults", () => {
	const built = buildUpstreamTarget(channel(), "openai", {
		baseUrl: "https://provider.example/root",
		endpointPath: "chat/completions",
		search: "?trace=one&trace=two",
		headers: { accept: "application/json" },
	})
	assertEquals(
		built.url,
		"https://provider.example/root/v1/chat/completions?trace=one&trace=two",
	)
	assertEquals(built.headers.get("authorization"), "Bearer secret-key")
	assertEquals(built.headers.get("api-key"), null)
	assertEquals(built.headers.get("accept"), "application/json")
})

Deno.test("Azure transport resolves a mapped deployment and pins api-version and api-key", () => {
	const ch = channel({
		compat: {
			openai: {
				baseUrl: "https://resource.openai.azure.com",
				transport: {
					style: "azure",
					basePath: "/openai/deployments",
					apiVersion: "2025-04-01-preview",
					streamFormat: "sse-single-line",
				},
			},
		},
		modelMap: { "gpt-4o": "prod-gpt-4o" },
	})
	const built = buildUpstreamTarget(ch, "openai", {
		baseUrl: "https://resource.openai.azure.com",
		endpointPath: "chat/completions",
		requestedModel: "gpt-4o",
		search: "?api-version=client-value&trace=yes",
		headers: { authorization: "Bearer client-value" },
	})
	assertEquals(
		built.url,
		"https://resource.openai.azure.com/openai/deployments/prod-gpt-4o/chat/completions?api-version=2025-04-01-preview&trace=yes",
	)
	assertEquals(built.headers.get("authorization"), null)
	assertEquals(built.headers.get("api-key"), "secret-key")
	assertEquals(transportConfiguredModels(ch, "openai"), ["prod-gpt-4o"])
	assertEquals(configuredStreamFraming(ch, "openai"), "sse-single-line")
	assertEquals(channelTransportConfigError(ch), null)
})

Deno.test("Azure transport pins API version regardless of query-key casing", () => {
	const ch = channel({
		compat: {
			openai: {
				baseUrl: "https://resource.openai.azure.com",
				transport: { style: "azure", apiVersion: "2025-04-01-preview" },
			},
		},
		modelMap: { model: "deployment" },
	})
	const built = buildUpstreamTarget(ch, "openai", {
		baseUrl: "https://resource.openai.azure.com",
		endpointPath: "chat/completions",
		requestedModel: "model",
		search: "?API-VERSION=attacker&trace=yes",
	})
	const url = new URL(built.url)
	assertEquals(url.searchParams.getAll("api-version"), ["2025-04-01-preview"])
	assertEquals(url.searchParams.get("API-VERSION"), null)
})

Deno.test("custom base path and credential header support non-Azure upstreams", () => {
	const ch = channel({
		compat: {
			openai: {
				baseUrl: "https://provider.example/gateway",
				transport: {
					basePath: "/openai-compatible",
					auth: { mode: "custom", headerName: "x-provider-token", scheme: "Token" },
				},
			},
		},
	})
	const built = buildUpstreamTarget(ch, "openai", {
		baseUrl: "https://provider.example/gateway",
		endpointPath: "responses",
	})
	assertEquals(built.url, "https://provider.example/gateway/openai-compatible/responses")
	assertEquals(built.headers.get("x-provider-token"), "Token secret-key")
	assertEquals(built.headers.get("authorization"), null)
})

Deno.test("an API key is optional only when every servable protocol disables auth", () => {
	assertEquals(channelRequiresApiKey(channel()), true)
	assertEquals(
		channelRequiresApiKey(channel({
			apiKey: "",
			compat: {
				openai: {
					baseUrl: "https://provider.example",
					transport: { auth: { mode: "none" } },
				},
			},
		})),
		false,
	)
	assertEquals(
		channelRequiresApiKey(channel({
			compat: {
				openai: {
					baseUrl: "https://provider.example",
					transport: { auth: { mode: "none" } },
				},
				anthropic: { baseUrl: "https://anthropic.example" },
			},
		})),
		true,
	)
})

Deno.test("transport validation rejects path, header, and Azure deployment injection", () => {
	for (
		const ch of [
			channel({
				compat: {
					openai: {
						baseUrl: "https://x",
						transport: { basePath: "/v1/../admin" },
					},
				},
			}),
			channel({
				compat: {
					openai: {
						baseUrl: "https://x",
						transport: { auth: { mode: "custom", headerName: "content-length" } },
					},
				},
			}),
			channel({
				compat: {
					openai: {
						baseUrl: "https://x",
						transport: { style: "azure", apiVersion: "2025-04-01-preview" },
					},
				},
				modelMap: { model: "../../other-deployment" },
			}),
			channel({
				compat: {
					openai: {
						baseUrl: "https://x",
						transport: { streamFormat: "websocket" as "sse" },
					},
				},
			}),
		]
	) {
		assertMatch(
			channelTransportConfigError(ch) ?? "",
			/(?:path|headerName|deployment|streamFormat)/i,
		)
	}
})
