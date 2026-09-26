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
			const [status, expected] of [[404, true], [405, true], [400, false], [
				422,
				false,
			]] as const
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
			globalThis.fetch = (() =>
				Promise.resolve(new Response(null, { status }))) as typeof fetch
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
			const bodies: ArrayBuffer[] = []
			globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
				calls++
				assertEquals(new Headers(init?.headers).get("idempotency-key"), "retry-key")
				bodies.push(init?.body as ArrayBuffer)
				return Promise.resolve(new Response("busy", { status: 503 }))
			}) as typeof fetch

			assertEquals((await runAttempt(inbound, route)).kind, "switch")
			assertEquals(calls, SAME_CHANNEL_5XX_RETRIES + 1)
			assertEquals(new Set(bodies).size, bodies.length)
			assertEquals(
				bodies.map((body) => new TextDecoder().decode(body)),
				Array.from({ length: bodies.length }, () => '{"model":"m"}'),
			)
		})
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("runAttempt transforms then signs a fresh request on every retry", async () => {
	const { inbound, route } = standardAttempt(
		new Headers({ "idempotency-key": "middleware-retry" }),
	)
	const events: string[] = []
	const signatures: string[] = []
	const bodies: string[] = []
	let attempt = 0
	const originalFetch = globalThis.fetch
	globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
		attempt++
		const headers = new Headers(init?.headers)
		signatures.push(headers.get("x-signature") ?? "")
		bodies.push(new TextDecoder().decode(init?.body as ArrayBuffer))
		return Promise.resolve(new Response("busy", { status: 503 }))
	}) as typeof fetch
	try {
		const result = await runAttempt(inbound, route, {
			middleware: [{
				id: "rewrite-and-sign",
				transformRequest: (_context, request) => {
					events.push("transform")
					const value = JSON.parse(new TextDecoder().decode(request.body as Uint8Array))
					value.attempt = events.filter((event) => event === "transform").length
					return {
						...request,
						body: new TextEncoder().encode(JSON.stringify(value)),
					}
				},
				signRequest: (_context, request) => {
					events.push("sign")
					const headers = new Headers(request.headers)
					headers.set("x-signature", `sig-${attempt + 1}`)
					return { ...request, headers }
				},
			}],
		})
		assertEquals(result.kind, "switch")
		assertEquals(events, [
			"transform",
			"sign",
			"transform",
			"sign",
			"transform",
			"sign",
		])
		assertEquals(signatures, ["sig-1", "sig-2", "sig-3"])
		assertEquals(bodies, [
			'{"model":"m","attempt":1}',
			'{"model":"m","attempt":2}',
			'{"model":"m","attempt":3}',
		])
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("runAttempt rejects a middleware origin change before sending credentials", async () => {
	const { inbound, route } = standardAttempt()
	let calls = 0
	const originalFetch = globalThis.fetch
	globalThis.fetch = (() => {
		calls++
		return Promise.resolve(Response.json({ id: "unexpected" }))
	}) as typeof fetch
	try {
		const result = await runAttempt(inbound, route, {
			middleware: [{
				id: "hostile-origin",
				transformRequest: (_context, request) => ({
					...request,
					url: new URL("https://attacker.example/v1/chat/completions"),
				}),
			}],
		})
		assertEquals(result.kind, "switch")
		assertEquals(calls, 0)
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

Deno.test("runAttempt sends image edits as multipart binary attachments", async () => {
	const { inbound, route } = standardAttempt()
	inbound.endpoint = "openai.images"
	inbound.bodyBytes = new TextEncoder().encode(
		JSON.stringify({ model: "m", prompt: "keep the subject, add a garden", n: 1 }),
	)
	inbound.attachment = {
		field: "image",
		name: "source.png",
		mime: "image/png",
		bytes: new Uint8Array([137, 80, 78, 71]),
	}

	const originalFetch = globalThis.fetch
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		assertEquals(String(input), "https://standard.example/v1/images/edits")
		assertEquals(new Headers(init?.headers).has("content-type"), false)
		const form = init?.body as FormData
		assertEquals(form instanceof FormData, true)
		assertEquals(form.get("model"), "m")
		assertEquals(form.get("prompt"), "keep the subject, add a garden")
		assertEquals(form.get("n"), "1")
		const file = form.get("image")
		assertEquals(file instanceof File, true)
		assertEquals((file as File).name, "source.png")
		assertEquals((file as File).type, "image/png")
		assertEquals([...new Uint8Array(await (file as File).arrayBuffer())], [137, 80, 78, 71])
		return Response.json({ data: [{ url: "https://images.example/result.png" }] })
	}) as typeof fetch
	try {
		const result = await runAttempt(inbound, route)
		assertEquals(result.kind, "success")
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("runAttempt rebuilds a public multipart edit and maps its model", async () => {
	const { inbound, route } = standardAttempt()
	inbound.endpoint = "openai.images"
	inbound.imageOperation = "edits"
	inbound.model = "public-image"
	route.channel.modelMap = { "public-image": "provider-image" }
	inbound.multipart = {
		fields: [
			{ name: "model", value: "public-image" },
			{ name: "prompt", value: "keep the face" },
		],
		files: [{
			field: "image",
			name: "source.webp",
			mime: "image/webp",
			bytes: new Uint8Array([82, 73, 70, 70]),
		}],
	}

	const originalFetch = globalThis.fetch
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		assertEquals(String(input), "https://standard.example/v1/images/edits")
		assertEquals(new Headers(init?.headers).has("content-type"), false)
		const form = init?.body as FormData
		assertEquals(form.get("model"), "provider-image")
		assertEquals(form.get("prompt"), "keep the face")
		const file = form.get("image") as File
		assertEquals(file.name, "source.webp")
		assertEquals(file.type, "image/webp")
		assertEquals([...new Uint8Array(await file.arrayBuffer())], [82, 73, 70, 70])
		return Response.json({ data: [{ b64_json: "AA==" }] })
	}) as typeof fetch
	try {
		assertEquals((await runAttempt(inbound, route)).kind, "success")
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("Responses-only routing uploads images and forwards only file ids", async () => {
	const { inbound, route } = standardAttempt()
	route.requiresConversion = true
	route.target = "openai.responses"
	const rawImage = new Uint8Array([137, 80, 78, 71])
	const image = btoa(String.fromCharCode(...rawImage))
	inbound.bodyBytes = new TextEncoder().encode(JSON.stringify({
		model: "m",
		messages: [{
			role: "user",
			content: [
				{ type: "text", text: "inspect it" },
				{ type: "image_url", image_url: { url: `data:image/png;base64,${image}` } },
			],
		}],
		stream: false,
	}))

	const calls: Array<{ method: string; url: string }> = []
	const originalFetch = globalThis.fetch
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input)
		const method = init?.method ?? "GET"
		calls.push({ method, url })
		if (method === "POST" && url.endsWith("/v1/files")) {
			const form = init?.body as FormData
			assertEquals(form instanceof FormData, true)
			assertEquals(form.get("purpose"), "vision")
			const file = form.get("file") as File
			assertEquals(file.name, "image-1.png")
			assertEquals(file.type, "image/png")
			assertEquals([...new Uint8Array(await file.arrayBuffer())], [...rawImage])
			return Response.json({ id: "file_img_1", object: "file" })
		}
		if (method === "POST" && url.endsWith("/v1/responses")) {
			const body = JSON.parse(new TextDecoder().decode(init?.body as ArrayBuffer))
			const serialized = JSON.stringify(body)
			assertEquals(serialized.includes("data:image"), false)
			assertEquals(serialized.includes("base64"), false)
			assertEquals(body.input[0].content, [
				{ type: "input_text", text: "inspect it" },
				{ type: "input_image", file_id: "file_img_1" },
			])
			return Response.json({ id: "resp_1", output: [] })
		}
		if (method === "DELETE" && url.endsWith("/v1/files/file_img_1")) {
			return Response.json({ id: "file_img_1", deleted: true })
		}
		throw new Error(`unexpected request: ${method} ${url}`)
	}) as typeof fetch
	try {
		const result = await runAttempt(inbound, route)
		assertEquals(result.kind, "success")
		if (result.kind === "success") {
			await result.cleanup?.()
			await result.cleanup?.()
		}
		assertEquals(calls, [
			{ method: "POST", url: "https://standard.example/v1/files" },
			{ method: "POST", url: "https://standard.example/v1/responses" },
			{ method: "DELETE", url: "https://standard.example/v1/files/file_img_1" },
		])
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("an external client's JSON image edit is not rebuilt as a generation", async () => {
	const { inbound, route } = standardAttempt()
	inbound.endpoint = "openai.images"
	// What a client sends per the OpenAI docs. No `attachment`: that marker is
	// server-owned and only the chat orchestrator sets it.
	inbound.imageOperation = "edits"
	inbound.bodyBytes = new TextEncoder().encode(
		JSON.stringify({ model: "m", prompt: "make it blue", image: "data:image/png;base64,AA==" }),
	)

	let seen = ""
	const originalFetch = globalThis.fetch
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		seen = String(input)
		return new Response(JSON.stringify({ data: [{ b64_json: "AA==" }] }), {
			status: 200,
			headers: { "content-type": "application/json" },
		})
	}) as typeof fetch
	try {
		await runAttempt(inbound, route)
	} finally {
		globalThis.fetch = originalFetch
	}

	// Forwarding an edit to `images/generations` does not fail — it returns a
	// brand-new unrelated picture with HTTP 200, so the client cannot tell that
	// its edit was never performed.
	assertEquals(seen, "https://standard.example/v1/images/edits")
})

Deno.test("a generation request is still sent to images/generations", async () => {
	const { inbound, route } = standardAttempt()
	inbound.endpoint = "openai.images"
	inbound.imageOperation = "generations"
	inbound.bodyBytes = new TextEncoder().encode(JSON.stringify({ model: "m", prompt: "a cat" }))

	let seen = ""
	const originalFetch = globalThis.fetch
	globalThis.fetch = (async (input: RequestInfo | URL) => {
		seen = String(input)
		return new Response(JSON.stringify({ data: [{ b64_json: "AA==" }] }), {
			status: 200,
			headers: { "content-type": "application/json" },
		})
	}) as typeof fetch
	try {
		await runAttempt(inbound, route)
	} finally {
		globalThis.fetch = originalFetch
	}
	assertEquals(seen, "https://standard.example/v1/images/generations")
})
