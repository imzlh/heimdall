import { assertEquals, assertLess, assertRejects } from "@std/assert"
import { normalizeBaseUrl } from "../core/compat.ts"
import {
	BodyReadTimeoutError,
	BodyTooLargeError,
	drain,
	FetchTimeoutError,
	fetchWithTimeout,
	joinUrl,
	openaiUrl,
	readStreamWithLimit,
} from "./http.ts"

Deno.test("normalized versioned bases preserve custom paths for both protocols", () => {
	const openaiBase = normalizeBaseUrl("https://gateway.example.com/openai/v1/")!
	const anthropicBase = normalizeBaseUrl("https://gateway.example.com/anthropic/v1/")!

	assertEquals(
		openaiUrl(openaiBase, "chat/completions"),
		"https://gateway.example.com/openai/v1/chat/completions",
	)
	assertEquals(
		joinUrl(anthropicBase, "/v1/messages"),
		"https://gateway.example.com/anthropic/v1/messages",
	)
})

Deno.test("openaiUrl retains its existing direct /v1 normalization", () => {
	assertEquals(
		openaiUrl("https://api.example.com/v1/", "models"),
		"https://api.example.com/v1/models",
	)
	assertEquals(
		openaiUrl("https://gateway.example.com/custom/v1/", "/responses"),
		"https://gateway.example.com/custom/v1/responses",
	)
})

Deno.test("readStreamWithLimit rejects chunked bodies by actual bytes", async () => {
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new Uint8Array([1, 2]))
			controller.enqueue(new Uint8Array([3, 4]))
			controller.close()
		},
	})
	await assertRejects(() => readStreamWithLimit(stream, 3), BodyTooLargeError)
})

Deno.test("readStreamWithLimit rejects oversized declared content length before reading", async () => {
	let cancelled = false
	const stream = new ReadableStream<Uint8Array>({
		cancel() {
			cancelled = true
		},
	})
	await assertRejects(() => readStreamWithLimit(stream, 3, "4"), BodyTooLargeError)
	assertEquals(cancelled, true)
})

Deno.test("readStreamWithLimit does not hang when an oversized body ignores cancellation", async () => {
	const stream = new ReadableStream<Uint8Array>({
		cancel: () => new Promise<void>(() => {}),
	})
	await assertRejects(
		() => readStreamWithLimit(stream, 3, "4"),
		BodyTooLargeError,
	)
})

Deno.test("readStreamWithLimit times out a stalled response body", async () => {
	const stream = new ReadableStream<Uint8Array>({
		pull: () => new Promise(() => {}),
	})
	await assertRejects(
		() => readStreamWithLimit(stream, 10, null, { timeoutMs: 5 }),
		BodyReadTimeoutError,
	)
})

Deno.test("readStreamWithLimit deadline does not depend on source cancellation", async () => {
	const stream = new ReadableStream<Uint8Array>({
		pull: () => new Promise(() => {}),
		cancel: () => new Promise<void>(() => {}),
	})
	const started = performance.now()
	await assertRejects(
		() => readStreamWithLimit(stream, 10, null, { timeoutMs: 5 }),
		BodyReadTimeoutError,
	)
	assertLess(performance.now() - started, 200)
})

Deno.test("drain bounds a stalled cancellation and observes a late rejection", async () => {
	let rejectCancellation!: (reason: unknown) => void
	let cancelStarted = false
	const stream = new ReadableStream<Uint8Array>({
		cancel() {
			cancelStarted = true
			return new Promise<void>((_resolve, reject) => rejectCancellation = reject)
		},
	})

	await drain(new Response(stream), 5)
	assertEquals(cancelStarted, true)
	// A cancellation can reject after the deadline. The helper keeps a handler
	// attached so this does not become an unhandled rejection.
	rejectCancellation(new Error("late cancellation failure"))
	await new Promise((resolve) => setTimeout(resolve, 0))
})

Deno.test("fetchWithTimeout rejects redirects by default", async () => {
	const originalFetch = globalThis.fetch
	globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
		assertEquals(init?.redirect, "error")
		return Promise.resolve(new Response("ok"))
	}) as typeof fetch
	try {
		assertEquals((await fetchWithTimeout("https://provider.example", {}, 100)).status, 200)
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("fetchWithTimeout ignores a redirect policy smuggled through init", async () => {
	const originalFetch = globalThis.fetch
	const seen: Array<RequestRedirect | undefined> = []
	globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
		seen.push(init?.redirect)
		return Promise.resolve(new Response("ok"))
	}) as typeof fetch
	try {
		// `init` is caller-supplied data. A `redirect` key in it must never be able
		// to downgrade the fail-closed credential-protection default.
		for (const smuggled of ["follow", "manual"] as const) {
			const res = await fetchWithTimeout(
				"https://provider.example",
				{ redirect: smuggled } as RequestInit,
				100,
			)
			assertEquals(res.status, 200)
		}
		assertEquals(seen, ["error", "error"])
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("fetchWithTimeout honors an explicit opt-in redirect policy", async () => {
	const originalFetch = globalThis.fetch
	let seen: RequestRedirect | undefined
	globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
		seen = init?.redirect
		return Promise.resolve(new Response(null, { status: 302 }))
	}) as typeof fetch
	try {
		// Opting in is explicit and separate from `init`; hop re-validation is then
		// the caller's responsibility.
		const res = await fetchWithTimeout(
			"https://provider.example",
			{},
			100,
			{ redirect: "manual" },
		)
		assertEquals(res.status, 302)
		assertEquals(seen, "manual")
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("fetchWithTimeout releases its caller when fetch ignores abort", async () => {
	const originalFetch = globalThis.fetch
	globalThis.fetch = (() => new Promise<Response>(() => {})) as typeof fetch
	const started = performance.now()
	try {
		await assertRejects(
			() => fetchWithTimeout("https://provider.example", {}, 5),
			FetchTimeoutError,
		)
		assertLess(performance.now() - started, 200)
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("fetchWithTimeout releases its caller when fetch ignores parent abort", async () => {
	const originalFetch = globalThis.fetch
	globalThis.fetch = (() => new Promise<Response>(() => {})) as typeof fetch
	const controller = new AbortController()
	const pending = fetchWithTimeout(
		"https://provider.example",
		{ signal: controller.signal },
		1_000,
	)
	try {
		controller.abort(new DOMException("client left", "AbortError"))
		await assertRejects(() => pending, DOMException, "client left")
	} finally {
		globalThis.fetch = originalFetch
	}
})
