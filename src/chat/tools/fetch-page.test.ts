/**
 * What these tests pin down is mostly refusal: the URLs this module must never
 * fetch, and — more importantly — the redirect targets it must never fetch after
 * a first hop that looked fine. Several cases assert on the stub's call list
 * rather than on the thrown error, because "it threw" and "it never opened the
 * connection" are different guarantees and only the second one is the control.
 *
 * The rest cover the shape a model receives: text with chrome removed, a
 * truthful `finalUrl`, and a failure vocabulary it can act on. Abort is checked
 * on both paths because a cancelled run must not look like a broken page.
 */
import {
	assert,
	assertEquals,
	assertInstanceOf,
	assertRejects,
	assertStringIncludes,
} from "@std/assert"

import { fetchPage, isFetchableUrl, PageFetchError } from "./fetch-page.ts"

/** A stub `fetch` that records every URL it is asked for, in order. */
function stubFetch(handler: (url: string) => Response | Promise<Response>): {
	impl: typeof fetch
	calls: string[]
} {
	const calls: string[] = []
	const impl = ((input: string | URL | Request) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
		calls.push(url)
		try {
			return Promise.resolve(handler(url))
		} catch (error) {
			return Promise.reject(error)
		}
	}) as unknown as typeof fetch
	return { impl, calls }
}

/** Observable state of a response body, so a test can prove drain-without-read. */
interface BodyState {
	/** True once the consumer pulled bytes. */
	read: boolean
	/** True once the consumer cancelled instead. */
	cancelled: boolean
}

function trackedBody(text: string): { stream: ReadableStream<Uint8Array>; state: BodyState } {
	const state: BodyState = { read: false, cancelled: false }
	const stream = new ReadableStream<Uint8Array>({
		pull(controller) {
			state.read = true
			controller.enqueue(new TextEncoder().encode(text))
			controller.close()
		},
		cancel() {
			state.cancelled = true
		},
		// A high-water mark of zero is what makes `read` mean what it says. Under the
		// default mark the stream pulls eagerly at construction to fill its queue, so
		// the flag would be set before any consumer touched the body and the
		// distinction these tests turn on would be unobservable.
	}, { highWaterMark: 0 })
	return { stream, state }
}

function html(body: string, headers: Record<string, string> = {}): Response {
	return new Response(body, { status: 200, headers: { "content-type": "text/html", ...headers } })
}

function redirect(location: string, status = 302): Response {
	return new Response("moved", { status, headers: { location } })
}

const PAGE = `<html><head><title>Widget Docs</title></head><body>
	<nav><a href="/pricing">Pricing menu</a></nav>
	<script>var tracker = "beacon"</script>
	<main><p>${"The widget accepts a torque value in newton metres. ".repeat(5)}</p></main>
</body></html>`

Deno.test("isFetchableUrl accepts an https URL on a public host", () => {
	assert(isFetchableUrl("https://example.com/docs"))
	assert(isFetchableUrl("https://sub.example.co.uk:8443/a?b=c#d"))
})

Deno.test("isFetchableUrl refuses plain http", () => {
	assert(!isFetchableUrl("http://example.com/"))
	// Other schemes reach the same refusal, including the ones that read a file.
	assert(!isFetchableUrl("file:///etc/passwd"))
	assert(!isFetchableUrl("ftp://example.com/x"))
	assert(!isFetchableUrl("data:text/html,hi"))
})

Deno.test("isFetchableUrl refuses hosts that are not globally routable", () => {
	for (
		const host of [
			"localhost",
			"app.localhost",
			"127.0.0.1",
			"127.1",
			"[::1]",
			"[::ffff:127.0.0.1]",
			"10.0.0.5",
			"192.168.1.1",
			"172.16.9.9",
			"100.64.0.1",
			"fileserver.local",
			"db.internal",
			"intranet",
			"[fe80::1]",
			"0.0.0.0",
			"2130706433",
			"0x7f000001",
		]
	) {
		assert(!isFetchableUrl(`https://${host}/`), `${host} must be refused`)
	}
})

Deno.test("isFetchableUrl refuses the cloud metadata endpoint", () => {
	// The highest-value SSRF target there is: unauthenticated HTTP that answers
	// with the instance's role credentials.
	assert(!isFetchableUrl("https://169.254.169.254/latest/meta-data/"))
	assert(!isFetchableUrl("https://169.254.170.2/v2/credentials"))
})

Deno.test("isFetchableUrl refuses URL credentials", () => {
	assert(!isFetchableUrl("https://user:pass@example.com/"))
	assert(!isFetchableUrl("https://user@example.com/"))
	// The userinfo trick that makes the real host look like a path component.
	assert(!isFetchableUrl("https://example.com@169.254.169.254/"))
})

Deno.test("isFetchableUrl refuses input that is not a URL", () => {
	for (const raw of ["", "not a url", "example.com/docs", "//example.com/x", "https://"]) {
		assert(!isFetchableUrl(raw), `${JSON.stringify(raw)} must be refused`)
	}
})

Deno.test("isFetchableUrl refuses a trailing-dot loopback name", () => {
	// `localhost.` resolves exactly as `localhost`, and a certificate for the bare
	// name validates against it, so the root dot must not read as a new host.
	assert(!isFetchableUrl("https://localhost./"))
	assert(!isFetchableUrl("https://printer.local./"))
})

Deno.test("allowLoopbackForTesting relaxes only the address classification", () => {
	assert(isFetchableUrl("https://127.0.0.1/", true))
	assert(isFetchableUrl("https://127.0.0.1:8443/page", true))
	assert(isFetchableUrl("https://[::1]/", true))
	// Everything else still applies, so a test cannot prove a weaker gate.
	assert(!isFetchableUrl("http://127.0.0.1/", true))
	assert(!isFetchableUrl("https://user:pass@127.0.0.1/", true))
	assert(!isFetchableUrl("https://10.0.0.5/", true))
	assert(!isFetchableUrl("https://169.254.169.254/", true))
})

Deno.test("a simple page returns its title and readable text", async () => {
	const stub = stubFetch(() => html(PAGE))
	const page = await fetchPage("https://example.com/docs", { fetch: stub.impl })
	assertEquals(page.finalUrl, "https://example.com/docs")
	assertEquals(page.title, "Widget Docs")
	assertEquals(page.contentType, "text/html")
	assertEquals(page.truncated, false)
	assertStringIncludes(page.text, "newton metres")
	assert(!page.text.includes("Pricing menu"), "nav must not reach the model")
	assert(!page.text.includes("beacon"), "script bodies must not reach the model")
	assertEquals(stub.calls, ["https://example.com/docs"])
})

Deno.test("a missing content-type is read as markup", async () => {
	// The body is bytes rather than a string because `new Response(string)` supplies
	// a `content-type` of its own, which is the very header this case removes.
	const stub = stubFetch(() => new Response(new TextEncoder().encode(PAGE), { status: 200 }))
	const page = await fetchPage("https://example.com/docs", { fetch: stub.impl })
	assertEquals(page.contentType, "text/html")
	assertEquals(page.title, "Widget Docs")
})

Deno.test("a redirect chain is followed and finalUrl names the last hop", async () => {
	const bodies: BodyState[] = []
	const stub = stubFetch((url) => {
		if (url === "https://example.com/docs") {
			const { stream, state } = trackedBody("moved along")
			bodies.push(state)
			return new Response(stream, { status: 301, headers: { location: "/v2/docs" } })
		}
		if (url === "https://example.com/v2/docs") {
			const { stream, state } = trackedBody("moved again")
			bodies.push(state)
			return new Response(stream, {
				status: 307,
				headers: { location: "https://docs.example.com/final" },
			})
		}
		return html(PAGE)
	})
	const page = await fetchPage("https://example.com/docs", { fetch: stub.impl })
	assertEquals(page.finalUrl, "https://docs.example.com/final")
	assertEquals(stub.calls, [
		"https://example.com/docs",
		"https://example.com/v2/docs",
		"https://docs.example.com/final",
	])
	assertEquals(bodies.length, 2)
	for (const state of bodies) {
		assert(state.cancelled, "a redirect body must be cancelled, not left holding the connection")
		assert(!state.read, "a redirect body must not be buffered")
	}
})

Deno.test("a redirect to http is blocked and the downgraded URL is never fetched", async () => {
	const stub = stubFetch((url) => {
		if (url === "https://example.com/docs") return redirect("http://example.com/docs")
		return html(PAGE)
	})
	const error = await assertRejects(
		() => fetchPage("https://example.com/docs", { fetch: stub.impl }),
		PageFetchError,
	)
	assertEquals(error.kind, "blocked")
	assertStringIncludes(error.message, "http://example.com/docs")
	assertEquals(stub.calls, ["https://example.com/docs"])
})

Deno.test("a redirect to a private address is blocked and never fetched", async () => {
	for (
		const target of [
			"https://169.254.169.254/latest/meta-data/",
			"https://10.0.0.5/admin",
			"https://localhost/",
		]
	) {
		const stub = stubFetch((url) => (url.includes("example.com") ? redirect(target) : html(PAGE)))
		const error = await assertRejects(
			() => fetchPage("https://example.com/docs", { fetch: stub.impl }),
			PageFetchError,
		)
		assertEquals(error.kind, "blocked")
		assertStringIncludes(error.message, target)
		assertEquals(stub.calls, ["https://example.com/docs"])
	}
})

Deno.test("the hop cap ends a redirect loop after a bounded number of requests", async () => {
	let hop = 0
	const stub = stubFetch(() => redirect(`https://example.com/hop/${++hop}`))
	const error = await assertRejects(
		() => fetchPage("https://example.com/start", { fetch: stub.impl }),
		PageFetchError,
	)
	assertEquals(error.kind, "blocked")
	// The original request plus five redirects, and not one request more.
	assertEquals(stub.calls.length, 6)
	assertEquals(stub.calls[0], "https://example.com/start")
	assertEquals(stub.calls[5], "https://example.com/hop/5")
})

Deno.test("a redirect without a location is reported rather than followed", async () => {
	const stub = stubFetch(() => new Response("gone somewhere", { status: 302 }))
	const error = await assertRejects(
		() => fetchPage("https://example.com/docs", { fetch: stub.impl }),
		PageFetchError,
	)
	assertEquals(error.kind, "server_error")
	assertEquals(stub.calls.length, 1)
})

Deno.test("404 is not_found", async () => {
	const stub = stubFetch(() => new Response("nope", { status: 404 }))
	const error = await assertRejects(
		() => fetchPage("https://example.com/gone", { fetch: stub.impl }),
		PageFetchError,
	)
	assertEquals(error.kind, "not_found")
})

Deno.test("410 is not_found", async () => {
	const stub = stubFetch(() => new Response("gone", { status: 410 }))
	const error = await assertRejects(
		() => fetchPage("https://example.com/gone", { fetch: stub.impl }),
		PageFetchError,
	)
	assertEquals(error.kind, "not_found")
})

Deno.test("403 is denied", async () => {
	const stub = stubFetch(() => new Response("no", { status: 403 }))
	const error = await assertRejects(
		() => fetchPage("https://example.com/private", { fetch: stub.impl }),
		PageFetchError,
	)
	assertEquals(error.kind, "denied")
})

Deno.test("429 is rate_limited", async () => {
	const stub = stubFetch(() => new Response("slow down", { status: 429 }))
	const error = await assertRejects(
		() => fetchPage("https://example.com/api", { fetch: stub.impl }),
		PageFetchError,
	)
	assertEquals(error.kind, "rate_limited")
})

Deno.test("503 is server_error", async () => {
	const stub = stubFetch(() => new Response("down", { status: 503 }))
	const error = await assertRejects(
		() => fetchPage("https://example.com/api", { fetch: stub.impl }),
		PageFetchError,
	)
	assertEquals(error.kind, "server_error")
})

Deno.test("an error response body is drained", async () => {
	const { stream, state } = trackedBody("a long error page nobody reads")
	const stub = stubFetch(() => new Response(stream, { status: 500 }))
	await assertRejects(
		() => fetchPage("https://example.com/api", { fetch: stub.impl }),
		PageFetchError,
	)
	assert(state.cancelled, "an error body must not be left holding the connection")
	assert(!state.read, "an error body must not be buffered")
})

Deno.test("a content type we cannot read is refused without reading the body", async () => {
	const { stream, state } = trackedBody("%PDF-1.7 binary rubbish")
	const stub = stubFetch(() =>
		new Response(stream, { status: 200, headers: { "content-type": "application/pdf" } })
	)
	const error = await assertRejects(
		() => fetchPage("https://example.com/manual.pdf", { fetch: stub.impl }),
		PageFetchError,
	)
	assertEquals(error.kind, "unsupported")
	assertStringIncludes(error.message, "application/pdf")
	assert(!state.read, "an unreadable type must cost headers only, not a download")
	assert(state.cancelled, "the refused body must be cancelled")
})

Deno.test("a body larger than the limit is too_large", async () => {
	const stub = stubFetch(() =>
		new Response("small in fact", {
			status: 200,
			headers: { "content-type": "text/html", "content-length": "9000000" },
		})
	)
	const error = await assertRejects(
		() => fetchPage("https://example.com/huge", { fetch: stub.impl, maxBytes: 1024 }),
		PageFetchError,
	)
	assertEquals(error.kind, "too_large")
})

Deno.test("text/plain is not treated as markup", async () => {
	const body = "Release 2.1 &amp; later require <b>bold</b> config keys."
	const stub = stubFetch(() =>
		new Response(body, { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } })
	)
	const page = await fetchPage("https://example.com/notes.txt", { fetch: stub.impl })
	assertEquals(page.contentType, "text/plain")
	assertEquals(page.title, undefined)
	// Neither entity decoding nor tag stripping: a plain body means what it says.
	assertStringIncludes(page.text, "&amp;")
	assertStringIncludes(page.text, "<b>bold</b>")
})

Deno.test("a JSON body is returned as text", async () => {
	const body = '{"version":"2.1","channels":["stable","beta"]}'
	const stub = stubFetch(() =>
		new Response(body, { status: 200, headers: { "content-type": "application/json" } })
	)
	const page = await fetchPage("https://example.com/versions.json", { fetch: stub.impl })
	assertEquals(page.contentType, "application/json")
	assertStringIncludes(page.text, '"channels"')
	assertStringIncludes(page.text, "stable")
})

Deno.test("a page with no readable text is unsupported rather than empty", async () => {
	// An empty string invites the model to invent what the page said, so the
	// absence has to reach the caller as a failure.
	const stub = stubFetch(() => html("<html><body><script>var a = 1</script></body></html>"))
	const error = await assertRejects(
		() => fetchPage("https://example.com/app", { fetch: stub.impl }),
		PageFetchError,
	)
	assertEquals(error.kind, "unsupported")
	assertStringIncludes(error.message, "no readable text")
})

Deno.test("a declared legacy charset is honoured", async () => {
	// 中文 in GBK. Decoded as UTF-8 this is replacement characters, and the model
	// would reason about the mojibake as though it were the page's content.
	const gbk = new Uint8Array([
		0x3c,
		0x70,
		0x3e,
		0xd6,
		0xd0,
		0xce,
		0xc4,
		0x3c,
		0x2f,
		0x70,
		0x3e,
	])
	const stub = stubFetch(() =>
		new Response(gbk, { status: 200, headers: { "content-type": "text/html; charset=gbk" } })
	)
	const page = await fetchPage("https://example.com/cn", { fetch: stub.impl })
	assertEquals(page.text, "中文")
	assert(!page.text.includes("\uFFFD"), "no replacement characters may survive")
})

Deno.test("text past the character limit is truncated and flagged", async () => {
	const long = "Sentence about the widget and its torque settings. ".repeat(200)
	const stub = stubFetch(() => html(`<body><p>${long}</p></body>`))
	const page = await fetchPage("https://example.com/long", { fetch: stub.impl, maxChars: 500 })
	assertEquals(page.truncated, true)
	assert(page.text.length <= 500, `expected at most 500 characters, got ${page.text.length}`)
	assertStringIncludes(page.text, "torque settings")
})

Deno.test("an already-aborted signal produces no request and rethrows the abort", async () => {
	const controller = new AbortController()
	controller.abort()
	const stub = stubFetch(() => html(PAGE))
	const error = await assertRejects(() =>
		fetchPage("https://example.com/docs", { fetch: stub.impl, signal: controller.signal })
	)
	assertInstanceOf(error, DOMException)
	assertEquals(error.name, "AbortError")
	assert(!(error instanceof PageFetchError), "a cancelled run is not a tool failure")
	assertEquals(stub.calls, [], "an aborted run must not spend a request")
})

Deno.test("an abort mid-flight surfaces as an abort, not a page error", async () => {
	const controller = new AbortController()
	const reason = new Error("run cancelled by the reader")
	const stub = stubFetch((_url) =>
		new Promise<Response>((_resolve, reject) => {
			// Stand in for a request already on the wire when the run ends.
			controller.signal.addEventListener("abort", () => reject(controller.signal.reason), {
				once: true,
			})
			setTimeout(() => controller.abort(reason), 5)
		})
	)
	const error = await assertRejects(() =>
		fetchPage("https://example.com/slow", { fetch: stub.impl, signal: controller.signal })
	)
	assertEquals(error, reason)
	assert(!(error instanceof PageFetchError), "a cancelled run is not a tool failure")
	assertEquals(stub.calls, ["https://example.com/slow"])
})

Deno.test("an exhausted deadline is a timeout", async () => {
	const stub = stubFetch(() => html(PAGE))
	const error = await assertRejects(
		() => fetchPage("https://example.com/docs", { fetch: stub.impl, timeoutMs: 0 }),
		PageFetchError,
	)
	assertEquals(error.kind, "timeout")
	assertEquals(stub.calls, [], "a spent budget must not spend a request")
})

Deno.test("a transport failure is a network error", async () => {
	const stub = stubFetch(() => {
		throw new TypeError("dns lookup failed")
	})
	const error = await assertRejects(
		() => fetchPage("https://example.com/docs", { fetch: stub.impl }),
		PageFetchError,
	)
	assertEquals(error.kind, "network")
	assertStringIncludes(error.message, "dns lookup failed")
})

Deno.test("an initial URL the gate refuses never reaches fetch", async () => {
	const stub = stubFetch(() => html(PAGE))
	const error = await assertRejects(
		() => fetchPage("http://169.254.169.254/latest/meta-data/", { fetch: stub.impl }),
		PageFetchError,
	)
	assertEquals(error.kind, "blocked")
	assertEquals(stub.calls, [])
})

Deno.test("allowLoopbackForTesting lets a test serve from loopback", async () => {
	const stub = stubFetch(() => html(PAGE))
	const page = await fetchPage("https://127.0.0.1:8443/docs", {
		fetch: stub.impl,
		allowLoopbackForTesting: true,
	})
	assertEquals(page.finalUrl, "https://127.0.0.1:8443/docs")
	assertEquals(page.title, "Widget Docs")
})
