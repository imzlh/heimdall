import { assertEquals } from "@std/assert"
import { MAX_BACKOFF_MS, SAME_CHANNEL_5XX_RETRIES } from "../config/constants.ts"
import type { Channel, ResolvedRoute } from "../types/channel.ts"
import type { InboundRequest } from "./request.ts"
import {
	isMissingEndpointStatus,
	isRetryableUpstreamStatus,
	parseRetryAfter,
	responseStreamFraming,
	runAttempt,
	shouldRelayAsStream,
} from "./attempt.ts"

function standardAttempt(headers = new Headers()): {
	route: ResolvedRoute
	inbound: InboundRequest
} {
	const channel: Channel = {
		id: "standard-attempt",
		name: "standard-attempt",
		enabled: true,
		priority: 1,
		apiKey: "key",
		compat: { openai: { baseUrl: "https://standard.example", models: ["m"] } },
		createdAt: "",
		updatedAt: "",
	}
	return {
		route: {
			channel,
			upstreamProtocol: "openai",
			level: "partial",
			baseUrl: "https://standard.example",
			requiresConversion: false,
		},
		inbound: {
			endpoint: "openai.chat",
			method: "POST",
			search: "",
			headers,
			bodyBytes: new TextEncoder().encode('{"model":"m"}'),
			model: "m",
			stream: false,
		},
	}
}

Deno.test("parseRetryAfter rejects non-finite values and caps excessive cooldowns", () => {
	assertEquals(parseRetryAfter("Infinity"), undefined)
	assertEquals(parseRetryAfter(String(MAX_BACKOFF_MS / 1000 + 1)), MAX_BACKOFF_MS)
	assertEquals(parseRetryAfter("Wed, 01 Jan 2100 00:00:00 GMT"), MAX_BACKOFF_MS)
})

Deno.test("isRetryableUpstreamStatus covers proxy overload variants", () => {
	for (const status of [408, 429, 499, 500, 503, 529]) {
		assertEquals(isRetryableUpstreamStatus(status), true, `status ${status}`)
	}
	for (const status of [200, 400, 401, 404, 422]) {
		assertEquals(isRetryableUpstreamStatus(status), false, `status ${status}`)
	}
})

Deno.test("isMissingEndpointStatus only covers statuses that precede inference", () => {
	// The endpoint/verb does not exist: the request never reached a model, so
	// another channel cannot produce a second billable generation.
	for (const status of [404, 405]) {
		assertEquals(isMissingEndpointStatus(status), true, `status ${status}`)
	}
	// A real request error (400/422), a credential problem (401/403), quota
	// (402/429), or an ambiguous 410 must NOT fan out across the channel pool.
	for (const status of [200, 400, 401, 402, 403, 410, 422, 429, 500]) {
		assertEquals(isMissingEndpointStatus(status), false, `status ${status}`)
	}
})

Deno.test("runAttempt marks only missing-endpoint 4xx as failover-safe", async () => {
	const { inbound, route } = standardAttempt()
	const originalFetch = globalThis.fetch
	try {
		for (
			const [status, expected] of [[404, true], [405, true], [400, false], [422, false]] as const
		) {
			globalThis.fetch = (() =>
				Promise.resolve(
					new Response(JSON.stringify({ error: { message: "nope" } }), {
						status,
						headers: { "content-type": "application/json" },
					}),
				)) as typeof fetch
			const result = await runAttempt(inbound, route)
			assertEquals(result.kind, "client_error", `status ${status}`)
			if (result.kind === "client_error") {
				assertEquals(result.status, status)
				assertEquals(result.failoverSafe ?? false, expected, `status ${status}`)
				// The caller still owns the body; it is the fallback response.
				await result.response.body?.cancel()
			}
		}
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("shouldRelayAsStream tolerates missing media types for requested SSE", () => {
	assertEquals(shouldRelayAsStream("text/event-stream; charset=utf-8", false), true)
	assertEquals(shouldRelayAsStream("", true), true)
	assertEquals(shouldRelayAsStream("text/plain", true), true)
	assertEquals(shouldRelayAsStream("application/octet-stream", true), true)
	assertEquals(shouldRelayAsStream("application/json", true), false)
	assertEquals(shouldRelayAsStream("text/plain", false), false)
	assertEquals(responseStreamFraming("application/x-ndjson", true), "ndjson")
	assertEquals(
		responseStreamFraming("application/json", true, "sse-single-line"),
		"sse-single-line",
	)
	assertEquals(responseStreamFraming("application/x-ndjson", false), undefined)
})

Deno.test("runAttempt rejects bodyless inference success statuses", async () => {
	const channel: Channel = {
		id: "bodyless",
		name: "bodyless",
		enabled: true,
		priority: 1,
		apiKey: "key",
		compat: { openai: { baseUrl: "https://bodyless.example", models: ["m"] } },
		createdAt: "",
		updatedAt: "",
	}
	const route: ResolvedRoute = {
		channel,
		upstreamProtocol: "openai",
		level: "partial",
		baseUrl: "https://bodyless.example",
		requiresConversion: false,
	}
	const inbound: InboundRequest = {
		endpoint: "openai.chat",
		method: "POST",
		search: "",
		headers: new Headers(),
		bodyBytes: new TextEncoder().encode('{"model":"m"}'),
		model: "m",
		stream: false,
	}
	const originalFetch = globalThis.fetch
	try {
		for (const status of [204, 205, 304]) {
			globalThis.fetch = (() => Promise.resolve(new Response(null, { status }))) as typeof fetch
			const result = await runAttempt(inbound, route)
			assertEquals(result.kind, "switch")
			if (result.kind === "switch") assertEquals(result.failure.status, status)
		}
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("runAttempt rejects non-2xx statuses that fetch can expose", async () => {
	const { inbound, route } = standardAttempt()
	const originalFetch = globalThis.fetch
	try {
		for (const status of [300, 305, 306]) {
			globalThis.fetch = (() =>
				Promise.resolve(
					new Response('{"id":"not-a-completion"}', {
						status,
						headers: { "content-type": "application/json" },
					}),
				)) as typeof fetch
			const result = await runAttempt(inbound, route)
			assertEquals(result.kind, "switch", `status ${status}`)
			if (result.kind === "switch") assertEquals(result.failure.status, status)
		}
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("runAttempt retries POST only with a forwarded non-empty idempotency key", async (t) => {
	const originalFetch = globalThis.fetch
	try {
		await t.step("empty key is neither forwarded nor replay-safe", async () => {
			const { inbound, route } = standardAttempt(new Headers({ "idempotency-key": "" }))
			let calls = 0
			globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
				calls++
				assertEquals(new Headers(init?.headers).get("idempotency-key"), null)
				return Promise.resolve(new Response("busy", { status: 503 }))
			}) as typeof fetch

			assertEquals((await runAttempt(inbound, route)).kind, "switch")
			assertEquals(calls, 1)
		})

		await t.step("non-empty key is forwarded on every bounded replay", async () => {
			const { inbound, route } = standardAttempt(
				new Headers({ "idempotency-key": "retry-key" }),
			)
			let calls = 0
			globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
				calls++
				assertEquals(new Headers(init?.headers).get("idempotency-key"), "retry-key")
				return Promise.resolve(new Response("busy", { status: 503 }))
			}) as typeof fetch

			assertEquals((await runAttempt(inbound, route)).kind, "switch")
			assertEquals(calls, SAME_CHANNEL_5XX_RETRIES + 1)
		})
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("runAttempt sends Azure requests through deployment URL and api-key auth", async () => {
	const channel: Channel = {
		id: "azure",
		name: "azure",
		enabled: true,
		priority: 1,
		apiKey: "azure-key",
		compat: {
			openai: {
				baseUrl: "https://resource.openai.azure.com",
				models: ["deployment-gpt"],
				transport: {
					style: "azure",
					apiVersion: "2025-04-01-preview",
				},
			},
		},
		modelMap: { "gpt-4o": "deployment-gpt" },
		createdAt: "",
		updatedAt: "",
	}
	const route: ResolvedRoute = {
		channel,
		upstreamProtocol: "openai",
		level: "partial",
		baseUrl: "https://resource.openai.azure.com",
		requiresConversion: false,
	}
	const inbound: InboundRequest = {
		endpoint: "openai.chat",
		method: "POST",
		search: "?api-version=untrusted&trace=one",
		headers: new Headers(),
		bodyBytes: new TextEncoder().encode('{"model":"gpt-4o","messages":[]}'),
		model: "gpt-4o",
		stream: false,
	}
	const originalFetch = globalThis.fetch
	globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
		assertEquals(
			String(input),
			"https://resource.openai.azure.com/openai/deployments/deployment-gpt/chat/completions?api-version=2025-04-01-preview&trace=one",
		)
		const headers = new Headers(init?.headers)
		assertEquals(headers.get("api-key"), "azure-key")
		assertEquals(headers.get("authorization"), null)
		assertEquals(init?.redirect, "error")
		assertEquals(
			new TextDecoder().decode(init?.body as ArrayBuffer),
			'{"model":"deployment-gpt","messages":[]}',
		)
		return Promise.resolve(Response.json({ id: "ok" }))
	}) as typeof fetch
	try {
		const result = await runAttempt(inbound, route)
		assertEquals(result.kind, "success")
	} finally {
		globalThis.fetch = originalFetch
	}
})
