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
		const url = typeof input === "string"
			? input
			: input instanceof URL
			? input.href
			: input.url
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
		assert(
			state.cancelled,
			"a redirect body must be cancelled, not left holding the connection",
		)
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
		const stub = stubFetch((
			url,
		) => (url.includes("example.com") ? redirect(target) : html(PAGE)))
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
		new Response(body, {
			status: 200,
			headers: { "content-type": "text/plain; charset=utf-8" },
		})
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

Deno.test("a substantial GBK page survives the non-text check", async () => {
	// The case the byte check must not break. These bytes are not valid UTF-8, so
	// deciding on a strict decode of the *bytes* would refuse a page a browser
	// renders; the charset declaration is honoured first, and what this check then
	// sees is ordinary characters.
	const sentence = new Uint8Array([0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4, 0xa1, 0xa3])
	const body = new Uint8Array([
		...new TextEncoder().encode("<html><head><title>"),
		...sentence,
		...new TextEncoder().encode("</title></head><body><p>"),
		...Array.from({ length: 200 }, () => Array.from(sentence)).flat(),
		...new TextEncoder().encode("</p></body></html>"),
	])
	const stub = stubFetch(() =>
		new Response(body, { status: 200, headers: { "content-type": "text/html; charset=gbk" } })
	)
	const page = await fetchPage("https://example.com/cn", { fetch: stub.impl })
	assert(!page.text.includes("\uFFFD"), "a declared GBK page must decode cleanly")
	assertStringIncludes(page.text, "中文测试。")
	assertEquals(page.title, "中文测试。")
	assert(page.text.length > 500, `expected the whole page, got ${page.text.length} characters`)
})

Deno.test("a GBK page declared only by a meta tag survives", async () => {
	// Servers routinely omit the charset from the header and put it in the markup.
	// The sniffer reads it before the byte check runs, so this decodes cleanly too.
	const sentence = new Uint8Array([0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4, 0xa1, 0xa3])
	const body = new Uint8Array([
		...new TextEncoder().encode('<html><head><meta charset="gbk"></head><body><p>'),
		...Array.from({ length: 200 }, () => Array.from(sentence)).flat(),
		...new TextEncoder().encode("</p></body></html>"),
	])
	const stub = stubFetch(() => new Response(body, { status: 200 }))
	const page = await fetchPage("https://example.com/cn", { fetch: stub.impl })
	assert(!page.text.includes("\uFFFD"), "a meta-declared GBK page must decode cleanly")
	assertStringIncludes(page.text, "中文测试。")
})

Deno.test("a declared Shift_JIS page survives the non-text check", async () => {
	const sentence = new Uint8Array([0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea, 0x82, 0xcc, 0x83, 0x65])
	const body = new Uint8Array([
		...new TextEncoder().encode("<html><body><p>"),
		...Array.from({ length: 200 }, () => Array.from(sentence)).flat(),
		...new TextEncoder().encode("</p></body></html>"),
	])
	const stub = stubFetch(() =>
		new Response(body, {
			status: 200,
			headers: { "content-type": "text/html; charset=shift_jis" },
		})
	)
	const page = await fetchPage("https://example.com/jp", { fetch: stub.impl })
	assert(!page.text.includes("\uFFFD"), "a declared Shift_JIS page must decode cleanly")
	assertStringIncludes(page.text, "日本語")
})

Deno.test("a legitimate Latin-1 page is accepted", async () => {
	// Accent-dense prose in a declared single-byte encoding. Every one of these
	// bytes is invalid UTF-8, so this is the shape a bytes-only test would refuse.
	const latin1 = (text: string) => Uint8Array.from(Array.from(text, (ch) => ch.charCodeAt(0)))
	const prose =
		"L'\xe9t\xe9 derni\xe8re nous avons pr\xe9par\xe9 des cr\xeapes tr\xe8s sucr\xe9es. "
	const stub = stubFetch(() =>
		new Response(latin1(`<html><body><p>${prose.repeat(40)}</p></body></html>`), {
			status: 200,
			headers: { "content-type": "text/html; charset=iso-8859-1" },
		})
	)
	const page = await fetchPage("https://example.com/fr", { fetch: stub.impl })
	assert(!page.text.includes("\uFFFD"), "a declared Latin-1 page must decode cleanly")
	assertStringIncludes(page.text, "L'été dernière")
	assertStringIncludes(page.text, "crêpes très sucrées")
})

Deno.test("a Latin-1 page declared as windows-1252 keeps its punctuation", async () => {
	const cp1252 = (text: string) => Uint8Array.from(Array.from(text, (ch) => ch.charCodeAt(0)))
	// Curly quotes and an em dash in the C1 range, which is where cp1252 differs
	// from Latin-1 and where a naive decode leaves control characters.
	const prose = "\x93Le caf\xe9\x94 \x97 na\xefve r\xe9sum\xe9s co\xfbtent 5\x85 "
	const stub = stubFetch(() =>
		new Response(cp1252(`<html><body><p>${prose.repeat(40)}</p></body></html>`), {
			status: 200,
			headers: { "content-type": "text/html; charset=windows-1252" },
		})
	)
	const page = await fetchPage("https://example.com/fr", { fetch: stub.impl })
	assert(!page.text.includes("\uFFFD"), "a declared cp1252 page must decode cleanly")
	assertStringIncludes(page.text, "\u201CLe café\u201D \u2014 naïve résumés")
})

Deno.test("an undeclared binary body is refused rather than decoded", async () => {
	// 64 KiB of binary with no content-type at all. Assumed to be markup, this
	// decodes to roughly twenty thousand characters of mojibake that pass an
	// empty-result check, which is precisely the "plausible-looking rubbish" a
	// model would then reason about as though it were the page.
	const bytes = new Uint8Array(64 * 1024)
	let seed = 12345
	for (let i = 0; i < bytes.length; i++) {
		seed = (seed * 1103515245 + 12345) & 0x7fffffff
		bytes[i] = (seed >>> 16) & 0xff
	}
	const stub = stubFetch(() => new Response(bytes, { status: 200 }))
	const error = await assertRejects(
		() => fetchPage("https://example.com/blob", { fetch: stub.impl }),
		PageFetchError,
	)
	assertEquals(error.kind, "unsupported")
	assertStringIncludes(error.message, "not carry a text body")
})

Deno.test("cryptographically random bytes are refused", async () => {
	const bytes = new Uint8Array(64 * 1024)
	crypto.getRandomValues(bytes)
	const stub = stubFetch(() => new Response(bytes, { status: 200 }))
	const error = await assertRejects(
		() => fetchPage("https://example.com/blob", { fetch: stub.impl }),
		PageFetchError,
	)
	assertEquals(error.kind, "unsupported")
})

Deno.test("a PDF mislabelled as text/html is refused", async () => {
	// The allowlist screens what an origin declares, so a PDF served under an
	// honest `application/pdf` never reaches the body read. This one lies, and the
	// only thing left to catch it is the bytes: without that the model receives
	// thousands of characters of `%PDF` / `obj` / `endobj` structure.
	const encoder = new TextEncoder()
	const parts: number[] = [...encoder.encode("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n")]
	for (let i = 0; i < 100; i++) {
		parts.push(...encoder.encode(`${i} 0 obj\n<< /Type /Page /Length 200 >>\nstream\n`))
		for (let j = 0; j < 200; j++) parts.push((i * 131 + j * 17) % 256)
		parts.push(...encoder.encode("\nendstream\nendobj\n"))
	}
	parts.push(...encoder.encode("trailer\n<< /Root 1 0 R >>\nstartxref\n0\n%%EOF\n"))
	const stub = stubFetch(() => new Response(new Uint8Array(parts), { status: 200, headers: {} }))
	const error = await assertRejects(
		() =>
			fetchPage("https://example.com/manual", {
				fetch: stub.impl,
			}),
		PageFetchError,
	)
	assertEquals(error.kind, "unsupported")
	assertStringIncludes(error.message, "not carry a text body")
})

Deno.test("a PDF whose bytes are mostly ASCII structure is still refused", async () => {
	// The hardest PDF: small streams, so the replacement-character proportion alone
	// sits inside the range legitimate prose occupies. The signature is what decides
	// it, which is why the byte check does not rest on the ratio alone.
	const encoder = new TextEncoder()
	const parts: number[] = [...encoder.encode("%PDF-1.4\n")]
	for (let i = 0; i < 300; i++) {
		parts.push(...encoder.encode(`${i} 0 obj\n<< /Type /Page /Length 20 >>\nstream\n`))
		for (let j = 0; j < 20; j++) parts.push(0x41 + ((i + j) % 26))
		parts.push(...encoder.encode("\nendstream\nendobj\n"))
	}
	const stub = stubFetch(() =>
		new Response(new Uint8Array(parts), {
			status: 200,
			headers: { "content-type": "text/html" },
		})
	)
	const error = await assertRejects(
		() => fetchPage("https://example.com/manual", { fetch: stub.impl }),
		PageFetchError,
	)
	assertEquals(error.kind, "unsupported")
})

Deno.test("binary served under each readable type is refused", async () => {
	// The check runs on every readable type, not only on assumed markup: a binary
	// mislabelled `text/plain` or `application/json` is the same problem.
	const signatures: Array<[string, number[]]> = [
		["gzip", [0x1f, 0x8b, 0x08, 0x00]],
		["zip", [0x50, 0x4b, 0x03, 0x04]],
		["png", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
		["jpeg", [0xff, 0xd8, 0xff, 0xe0]],
		["elf", [0x7f, 0x45, 0x4c, 0x46]],
		["webp", [0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]],
		["wav", [0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x41, 0x56, 0x45]],
		["avi", [0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x41, 0x56, 0x49, 0x20]],
	]
	for (const type of ["text/html", "text/plain", "application/json"]) {
		for (const [label, prefix] of signatures) {
			const bytes = new Uint8Array([
				...prefix,
				...Array.from({ length: 4_000 }, (_, i) => (i * 37) % 256),
			])
			const stub = stubFetch(() =>
				new Response(bytes, { status: 200, headers: { "content-type": type } })
			)
			const error = await assertRejects(
				() => fetchPage("https://example.com/file", { fetch: stub.impl }),
				PageFetchError,
				undefined,
				`${label} as ${type} must be refused`,
			)
			assertEquals(error.kind, "unsupported")
		}
	}
})

Deno.test("a GIF mislabelled as markup is refused without a signature for it", async () => {
	// No entry in the signature table matches `GIF89a`, because prose documenting
	// the format opens with exactly those characters. A real GIF is refused anyway:
	// its screen descriptor and colour table carry NUL bytes, and its LZW payload
	// decodes to a replacement ratio far above the ceiling.
	const bytes: number[] = [...new TextEncoder().encode("GIF89a")]
	bytes.push(0x40, 0x01, 0xf0, 0x00, 0xf7, 0x00, 0x00)
	for (let i = 0; i < 768; i++) bytes.push((i * 7) % 256)
	bytes.push(0x2c, 0x00, 0x00, 0x00, 0x00, 0x40, 0x01, 0xf0, 0x00, 0x00, 0x08)
	for (let i = 0; i < 8_000; i++) bytes.push((i * 131 + (i % 7) * 29) % 256)
	bytes.push(0x3b)
	const stub = stubFetch(() =>
		new Response(new Uint8Array(bytes), {
			status: 200,
			headers: { "content-type": "text/html" },
		})
	)
	const error = await assertRejects(
		() => fetchPage("https://example.com/animation", { fetch: stub.impl }),
		PageFetchError,
	)
	assertEquals(error.kind, "unsupported")
	assertStringIncludes(error.message, "not carry a text body")
})

Deno.test("prose that opens by naming a binary format is not mistaken for one", async () => {
	// The false positive a printable-ASCII signature invites. Refusing these would
	// lose ordinary documentation pages — the reason `GIF89a` is not in the table at
	// all and the reason `RIFF` is only trusted with its container ID.
	const openings = [
		"GIF89a is the header every animated GIF begins with. ",
		"GIF87a came first, and GIF8 was never a version stamp. ",
		"RIFF is a container format used by WAV and WebP files. ",
		"PKZIP archives begin with a local file header. ",
		"PDF is a page description format, though not %PDF exactly. ",
	]
	for (const opening of openings) {
		const stub = stubFetch(() =>
			new Response(`${opening}${"Further explanatory prose follows here. ".repeat(20)}`, {
				status: 200,
				headers: { "content-type": "text/plain; charset=utf-8" },
			})
		)
		const page = await fetchPage("https://example.com/notes.txt", { fetch: stub.impl })
		assertStringIncludes(page.text, opening.trim().slice(0, 20))
	}
})

Deno.test("a RIFF header with no known container ID is not refused on the prefix alone", async () => {
	// `RIFF` followed by something that is not a container this recognises is not
	// proof of a binary, so the statistical check decides. Readable text wins.
	const body = `RIFF then ordinary readable prose about container formats. ${
		"More explanatory text follows. ".repeat(20)
	}`
	const stub = stubFetch(() =>
		new Response(body, {
			status: 200,
			headers: { "content-type": "text/plain; charset=utf-8" },
		})
	)
	const page = await fetchPage("https://example.com/notes.txt", { fetch: stub.impl })
	assertStringIncludes(page.text, "container formats")
})

Deno.test("a body carrying NUL bytes is refused", async () => {
	// No text document in any encoding contains a NUL, while a compiled object, a
	// compressed stream or an undeclared UTF-16 body cannot avoid one.
	const encoder = new TextEncoder()
	const parts: number[] = [...encoder.encode("<html><body><p>Readable enough at a glance</p>")]
	for (let i = 0; i < 500; i++) parts.push(0x41, 0x42, 0x00, 0x43)
	const stub = stubFetch(() =>
		new Response(new Uint8Array(parts), {
			status: 200,
			headers: { "content-type": "text/html" },
		})
	)
	const error = await assertRejects(
		() => fetchPage("https://example.com/obj", { fetch: stub.impl }),
		PageFetchError,
	)
	assertEquals(error.kind, "unsupported")
	assertStringIncludes(error.message, "not carry a text body")
})

Deno.test("a short body with a stray replacement character is still accepted", async () => {
	// The ratio is not trusted on a handful of characters: one malformed sequence,
	// or a page that legitimately mentions U+FFFD, must not read as binary.
	const stub = stubFetch(() => html("<body><p>Caf\uFFFD news</p></body>"))
	const page = await fetchPage("https://example.com/short", { fetch: stub.impl })
	assertStringIncludes(page.text, "news")
})

Deno.test("a long page with occasional replacement characters is accepted", async () => {
	// A real page whose encoding was declared wrongly for a few characters is still
	// a page. Only a body that is mostly replacement characters is refused.
	const sentence = "The widget accepts a torque value of 20 N\uFFFDm in this configuration. "
	const stub = stubFetch(() => html(`<body><p>${sentence.repeat(60)}</p></body>`))
	const page = await fetchPage("https://example.com/docs", { fetch: stub.impl })
	assertStringIncludes(page.text, "torque value")
})

Deno.test("a UTF-8 page with a BOM is accepted", async () => {
	const body = new Uint8Array([
		0xef,
		0xbb,
		0xbf,
		...new TextEncoder().encode(`<html><body><p>${"Plain readable prose. ".repeat(40)}</p>`),
	])
	const stub = stubFetch(() => new Response(body, { status: 200 }))
	const page = await fetchPage("https://example.com/bom", { fetch: stub.impl })
	assertStringIncludes(page.text, "Plain readable prose")
	assert(!page.text.includes("\uFFFD"), "a BOM must not leave replacement characters")
})

Deno.test("a UTF-16 page with a BOM is accepted", async () => {
	// The BOM outranks the absent declaration, so this decodes to characters with
	// no NUL left in the string — unlike the same bytes with the mark stripped.
	const text = `<html><body><p>${"Readable UTF-16 prose here. ".repeat(40)}</p></body></html>`
	const units: number[] = [0xff, 0xfe]
	for (const ch of text) {
		const code = ch.charCodeAt(0)
		units.push(code & 0xff, code >> 8)
	}
	const stub = stubFetch(() => new Response(new Uint8Array(units), { status: 200 }))
	const page = await fetchPage("https://example.com/u16", { fetch: stub.impl })
	assertStringIncludes(page.text, "Readable UTF-16 prose")
})

Deno.test("an undeclared UTF-16 body with no BOM is refused", async () => {
	// Nothing identifies the encoding, so this decodes with a NUL between every
	// character: mojibake that would otherwise reach the model looking like text.
	const text = `<html><body><p>${"Prose that will arrive interleaved. ".repeat(40)}</p>`
	const units: number[] = []
	for (const ch of text) {
		const code = ch.charCodeAt(0)
		units.push(code & 0xff, code >> 8)
	}
	const stub = stubFetch(() => new Response(new Uint8Array(units), { status: 200 }))
	const error = await assertRejects(
		() => fetchPage("https://example.com/u16", { fetch: stub.impl }),
		PageFetchError,
	)
	assertEquals(error.kind, "unsupported")
})

Deno.test("markup past the extraction bound is cut and reported as truncated", async () => {
	// Extraction is synchronous and cannot be interrupted, so the input is bounded
	// instead. The caller is told it received a partial page rather than being left
	// to assume it saw the whole one.
	//
	// `maxChars` is raised past the size of the whole page so that the character
	// ceiling cannot be what truncates, which is the only way this case observes the
	// input bound rather than the output one. The marker sits past the bound, so its
	// absence is the cut.
	const filler = "<p>Torque settings for the widget are described here. </p>"
	const body = `<html><body><main>${filler.repeat(24_000)}<p>TAILMARKER</p></main></body></html>`
	assert(body.length > 1024 * 1024, `fixture must exceed the bound, was ${body.length}`)
	const stub = stubFetch(() => html(body))
	const page = await fetchPage("https://example.com/huge", {
		fetch: stub.impl,
		maxBytes: 8 * 1024 * 1024,
		maxChars: 4 * 1024 * 1024,
	})
	assertEquals(page.truncated, true)
	assertStringIncludes(page.text, "Torque settings")
	assert(!page.text.includes("TAILMARKER"), "markup past the bound must not be extracted")
	assert(
		page.text.length < body.length,
		`expected less text than markup, got ${page.text.length}`,
	)
})

Deno.test("a page inside the extraction bound is not reported as truncated", async () => {
	// The companion to the case above: the bound must not mark an ordinary page as
	// partial, or `truncated` stops meaning anything to a caller.
	const filler = "<p>Torque settings for the widget are described here. </p>"
	const body = `<html><body><main>${filler.repeat(2_000)}<p>TAILMARKER</p></main></body></html>`
	assert(body.length < 1024 * 1024, `fixture must sit inside the bound, was ${body.length}`)
	const stub = stubFetch(() => html(body))
	const page = await fetchPage("https://example.com/big", {
		fetch: stub.impl,
		maxChars: 4 * 1024 * 1024,
	})
	assertEquals(page.truncated, false)
	assertStringIncludes(page.text, "TAILMARKER")
})

Deno.test("extraction of a page at the input bound completes well inside the budget", async () => {
	// The justification for the bound, asserted rather than assumed: a full
	// allowance of the shapes that stress a scanner has to finish in a fraction of
	// the default deadline, because nothing can cut it short once it starts.
	const shapes: Array<[string, string]> = [
		["unterminated attributes", '<a href="'.repeat(120_000)],
		["deep nesting", "<div>".repeat(210_000)],
		["dropped elements", "<nav>x</nav>".repeat(90_000)],
		["entity soup", `<body>${"&amp;".repeat(210_000)}</body>`],
		["article prose", `<main>${"<p>Torque and newton metres. </p>".repeat(34_000)}</main>`],
	]
	for (const [label, body] of shapes) {
		assert(body.length >= 1024 * 1024, `${label} fixture should fill the bound`)
		const stub = stubFetch(() => html(body))
		const started = performance.now()
		try {
			await fetchPage("https://example.com/hostile", {
				fetch: stub.impl,
				maxBytes: 8 * 1024 * 1024,
			})
		} catch (error) {
			// Several of these shapes carry no readable text, which is a refusal this
			// case does not care about; the timing is what it measures.
			assertInstanceOf(error, PageFetchError)
		}
		const elapsed = performance.now() - started
		assert(elapsed < 5_000, `${label} took ${elapsed.toFixed(0)}ms`)
	}
})

Deno.test("an ordinary page extracts without warning an operator", async () => {
	// The slow-extraction warning exists so a stalled reply can be traced to a URL.
	// It must stay silent for pages that are merely large, or the line stops meaning
	// anything the first time an operator sees it. The threshold sits far above what
	// a full allowance of hostile markup measures, so nothing here should log; the
	// warning is a guard against a future regression in the extractor, not a
	// condition today's extractor reaches.
	const lines: string[] = []
	const original = console.error
	console.error = (...args: unknown[]) => {
		lines.push(args.map((arg) => String(arg)).join(" "))
	}
	try {
		const filler = "<p>Torque settings for the widget are described here. </p>"
		const stub = stubFetch(() =>
			html(`<html><body><main>${filler.repeat(18_000)}</main></body>`)
		)
		await fetchPage("https://example.com/big", {
			fetch: stub.impl,
			maxBytes: 8 * 1024 * 1024,
		})
	} finally {
		console.error = original
	}
	assertEquals(lines, [], `an ordinary page must not warn, got: ${lines.join(" | ")}`)
})

Deno.test("a self-redirect fails on the repeat instead of spending the hop budget", async () => {
	const stub = stubFetch(() => redirect("https://example.com/loop"))

	const error = await assertRejects(
		() => fetchPage("https://example.com/loop", { fetch: stub.impl }),
		PageFetchError,
	)
	assertEquals(error.kind, "blocked")
	assertStringIncludes(error.message, "https://example.com/loop")
	// One request, not the six the hop cap alone would have allowed.
	assertEquals(stub.calls, ["https://example.com/loop"])
})

Deno.test("a two-URL redirect cycle fails as soon as a URL repeats", async () => {
	const stub = stubFetch((url) =>
		url === "https://example.com/a"
			? redirect("https://example.com/b")
			: redirect("https://example.com/a")
	)
	const error = await assertRejects(
		() => fetchPage("https://example.com/a", { fetch: stub.impl }),
		PageFetchError,
	)
	assertEquals(error.kind, "blocked")
	assertStringIncludes(error.message, "https://example.com/a")
	assertEquals(stub.calls, ["https://example.com/a", "https://example.com/b"])
})

Deno.test("a longer cycle fails at the first repeat, not at the hop cap", async () => {
	const chain = ["a", "b", "c"]
	const stub = stubFetch((url) => {
		const at = chain.findIndex((name) => url.endsWith(`/${name}`))
		return redirect(`https://example.com/${chain[(at + 1) % chain.length]}`)
	})
	const error = await assertRejects(
		() => fetchPage("https://example.com/a", { fetch: stub.impl }),
		PageFetchError,
	)
	assertEquals(error.kind, "blocked")
	assertEquals(stub.calls, [
		"https://example.com/a",
		"https://example.com/b",
		"https://example.com/c",
	])
})

Deno.test("a redirect that returns to the start after a detour is caught", async () => {
	const stub = stubFetch((url) => {
		if (url === "https://example.com/start") return redirect("https://cdn.example.com/mirror")
		if (url === "https://cdn.example.com/mirror") return redirect("https://example.com/start")
		return html(PAGE)
	})
	const error = await assertRejects(
		() => fetchPage("https://example.com/start", { fetch: stub.impl }),
		PageFetchError,
	)
	assertEquals(error.kind, "blocked")
	assertStringIncludes(error.message, "https://example.com/start")
	assertEquals(stub.calls.length, 2)
})

Deno.test("the hop cap still ends a chain that never repeats a URL", async () => {
	// The loop guard does not replace the cap: a chain that keeps inventing new
	// URLs never repeats one, so the cap is what stops it.
	let hop = 0
	const stub = stubFetch(() => redirect(`https://example.com/hop/${++hop}`))
	const error = await assertRejects(
		() => fetchPage("https://example.com/start", { fetch: stub.impl }),
		PageFetchError,
	)
	assertEquals(error.kind, "blocked")
	assertStringIncludes(error.message, "redirected more than")
	assertEquals(stub.calls.length, 6)
})

Deno.test("a redirect differing only by fragment is a distinct URL", async () => {
	// `#section` does not travel to a server, but the URL is not the one already
	// requested, so the loop guard must not refuse an ordinary canonical-URL hop.
	const stub = stubFetch((url) =>
		url === "https://example.com/docs" ? redirect("https://example.com/docs#intro") : html(PAGE)
	)
	const page = await fetchPage("https://example.com/docs", { fetch: stub.impl })
	assertEquals(page.finalUrl, "https://example.com/docs#intro")
	assertEquals(stub.calls.length, 2)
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
