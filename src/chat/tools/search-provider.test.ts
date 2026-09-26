/**
 * What these tests hold in place is mostly about failure, not success.
 *
 * The consequential cases are: a configured key never appearing in an error or a
 * log line, a URL the model must not be handed being dropped from an otherwise
 * good list, the fallback spending exactly one request and no more, and the
 * scraper degrading to an empty list rather than to wrong rows. The happy paths
 * are here to keep the rest honest.
 */
import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert"

import { resetCookieJarForTesting } from "./cookie-jar.ts"
import {
	parseBingResults,
	searchBing,
	type SearchDeps,
	SearchError,
	searchTavily,
	searchWeb,
} from "./search-provider.ts"

/** Long enough to be redactable, and distinctive enough to find anywhere. */
const KEY = "tvly-secret-key-abcdef123456"

interface Stub {
	fetch: typeof fetch
	/** Every URL the stub was asked for, in order. */
	urls: string[]
	/** Every request body the stub was given, in order. */
	bodies: string[]
}

/** A stub that answers by URL substring. An unmatched URL is a test bug, not a 404. */
function stubFetch(routes: Array<[string, () => Response | Promise<Response>]>): Stub {
	const urls: string[] = []
	const bodies: string[] = []
	const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input)
		urls.push(url)
		if (typeof init?.body === "string") bodies.push(init.body)
		for (const [needle, respond] of routes) {
			if (url.includes(needle)) return await respond()
		}
		throw new Error(`unstubbed request to ${url}`)
	}) as typeof fetch
	return { fetch: impl, urls, bodies }
}

function tavilyBody(payload: unknown, status = 200): Response {
	return new Response(JSON.stringify(payload), {
		status,
		headers: { "content-type": "application/json" },
	})
}

function bingPage(html: string, status = 200): Response {
	return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8" } })
}

/** One organic result in the shape Bing currently emits. */
function bingResult(
	href: string,
	title: string,
	snippet: string,
	extraClass = "",
): string {
	return `<li class="b_algo${extraClass}">
		<div class="b_tpcn"><a class="tilk" href="${href}"><div class="tptt">Example Site</div></a></div>
		<h2><a href="${href}" h="ID=SERP,5145.1">${title}</a></h2>
		<div class="b_caption"><p class="b_lineclamp4">${snippet}</p></div>
	</li>`
}

const TWO_RESULT_PAGE = `<!DOCTYPE html><html><head><title>q - Bing</title></head><body>
	<ol id="b_results">
		<li class="b_ad"><h2><a href="https://ads.example.com/promoted">An advert</a></h2></li>
		${bingResult("https://deno.land/manual", "Deno Manual", "The official Deno manual.")}
		${
	bingResult(
		"https://docs.deno.com/runtime",
		"Deno Runtime &amp; APIs",
		"Runtime docs &mdash; permissions, <strong>KV</strong> and more.",
		" b_algoBorder",
	)
}
	</ol></body></html>`

/** Collect the assertion that a promise fails as a SearchError, and hand it back. */
async function rejectsSearchError(
	call: () => Promise<unknown>,
): Promise<SearchError> {
	const err = await assertRejects(call)
	assert(err instanceof SearchError, `expected a SearchError, got ${err}`)
	return err
}

/** Capture console.error, which is where log.warn writes. */
async function captureWarnings(run: () => Promise<void>): Promise<string[]> {
	const lines: string[] = []
	const original = console.error
	console.error = (...args: unknown[]) => {
		lines.push(args.map((arg) => String(arg)).join(" "))
	}
	try {
		await run()
	} finally {
		console.error = original
	}
	return lines
}

Deno.test("a recent search restricts the window; a plain one searches the whole index", async () => {
	// The reported drift. Bing ranks by relevance over an index reaching back
	// years, so "今日热点新闻" returned a single page about a statistics award — a
	// correct match for the words and useless as an answer about today. Nothing in
	// the request said the query was about now.
	const urls: string[] = []
	const serveBing = (url: string | URL | Request) => {
		urls.push(String(url instanceof Request ? url.url : url))
		return Promise.resolve(
			new Response(
				'<li class="b_algo"><h2><a href="https://example.com/a">t</a></h2><p>s</p></li>',
				{ headers: { "content-type": "text/html" } },
			),
		)
	}

	await searchBing("今日热点新闻", { fetch: serveBing as typeof fetch, recentOnly: true })
	// `ez5` is what the UI's own "past month" filter sets. A month rather than a
	// day: the narrower windows return an empty page for anything niche.
	assertStringIncludes(urls[0], 'filters=ex1:"ez5"')
	// The query still travels verbatim and percent-encoded, CJK included.
	assertStringIncludes(urls[0], encodeURIComponent("今日热点新闻"))

	await searchBing("how does tcp work", { fetch: serveBing as typeof fetch })
	// Opt-in, not the default: documentation and reference pages are frequently
	// undated, and a month filter would hide the right answer to most questions.
	assertEquals(urls[1].includes("filters="), false)

	// Tavily has its own window, and it is sent on the same condition.
	const bodies: string[] = []
	const serveTavily = (_url: string | URL | Request, init?: RequestInit) => {
		bodies.push(String(init?.body ?? ""))
		return Promise.resolve(
			Response.json({
				results: [{ title: "t", url: "https://example.com/x", content: "c" }],
			}),
		)
	}
	await searchWeb("今天的新闻", {
		fetch: serveTavily as typeof fetch,
		tavilyApiKey: KEY,
		recentOnly: true,
	})
	assertStringIncludes(bodies[0], '"days":30')
	await searchWeb("tcp handshake", { fetch: serveTavily as typeof fetch, tavilyApiKey: KEY })
	assertEquals(bodies[1].includes('"days"'), false)
})

Deno.test("tavily results and answer are parsed", async () => {
	const stub = stubFetch([[
		"api.tavily.com",
		() =>
			tavilyBody({
				answer: "Deno is a JavaScript runtime.",
				results: [
					{ title: "Deno", url: "https://deno.com/", content: "A modern runtime." },
					{ title: "Manual", url: "https://deno.land/manual", content: "Docs." },
				],
			}),
	]])
	const out = await searchWeb("deno", { fetch: stub.fetch, tavilyApiKey: KEY })
	assertEquals(out.provider, "tavily")
	assertEquals(out.answer, "Deno is a JavaScript runtime.")
	assertEquals(out.results.length, 2)
	assertEquals(out.results[0], {
		title: "Deno",
		url: "https://deno.com/",
		snippet: "A modern runtime.",
	})
})

Deno.test("the tavily key travels in the body and never in a thrown message", async () => {
	const stub = stubFetch([[
		"api.tavily.com",
		// The worst realistic case: the upstream echoes the submitted key back.
		() => tavilyBody({ detail: `invalid api key: ${KEY}` }, 401),
	]])
	const err = await rejectsSearchError(() => searchTavily("deno", KEY, { fetch: stub.fetch }))
	assertEquals(err.kind, "denied")
	assert(!err.message.includes(KEY), `key leaked into: ${err.message}`)
	assertStringIncludes(err.message, "[redacted]")
	// The body carried it; the URL never did.
	assertEquals(stub.bodies.length, 1)
	assertStringIncludes(stub.bodies[0], KEY)
	assertEquals(JSON.parse(stub.bodies[0]).api_key, KEY)
	assert(!stub.urls[0].includes(KEY), "the key must not reach the query string")
})

Deno.test("a tavily 401 still surfaces denied when the fallback cannot help", async () => {
	const stub = stubFetch([
		["api.tavily.com", () => tavilyBody({ detail: "unauthorized" }, 401)],
		["bing.com", () => bingPage("<html><body>consent required</body></html>")],
	])
	const err = await rejectsSearchError(() =>
		searchWeb("deno", { fetch: stub.fetch, tavilyApiKey: KEY })
	)
	assertEquals(err.kind, "denied")
})

Deno.test("a tavily 500 falls back to bing and returns bing results", async () => {
	const stub = stubFetch([
		["api.tavily.com", () => tavilyBody({ error: "internal" }, 500)],
		["bing.com", () => bingPage(TWO_RESULT_PAGE)],
	])
	const lines = await captureWarnings(async () => {
		const out = await searchWeb("deno", { fetch: stub.fetch, tavilyApiKey: KEY })
		assertEquals(out.provider, "bing")
		assertEquals(out.results.length, 2)
		assertEquals(out.results[0].url, "https://deno.land/manual")
	})
	assertEquals(stub.urls.length, 2)
	assert(lines.some((line) => line.includes("falling back")), "a fallback must be logged")
	for (const line of lines) assert(!line.includes(KEY), `key leaked into a log line: ${line}`)
})

Deno.test("when both backends fail the tavily error is the one thrown", async () => {
	const stub = stubFetch([
		["api.tavily.com", () => tavilyBody({ detail: "quota exhausted" }, 429)],
		["bing.com", () => bingPage("<html><body>are you a robot</body></html>")],
	])
	const err = await captureWarnings(async () => {
		const thrown = await rejectsSearchError(() =>
			searchWeb("deno", { fetch: stub.fetch, tavilyApiKey: KEY })
		)
		// Bing's own failure would have been no_results; the configured backend wins.
		assertEquals(thrown.kind, "rate_limited")
	})
	assertEquals(err.length >= 1, true)
	assertEquals(stub.urls.length, 2)
})

Deno.test("no key configured issues no tavily request at all", async () => {
	const stub = stubFetch([["bing.com", () => bingPage(TWO_RESULT_PAGE)]])
	const out = await searchWeb("deno", { fetch: stub.fetch })
	assertEquals(out.provider, "bing")
	assertEquals(stub.urls.length, 1)
	assert(stub.urls[0].includes("bing.com"), stub.urls[0])
	assert(!stub.urls.some((url) => url.includes("tavily")), "tavily must not be contacted")
	assertEquals(stub.bodies.length, 0)
})

Deno.test("an empty key string is treated as absent", async () => {
	const stub = stubFetch([["bing.com", () => bingPage(TWO_RESULT_PAGE)]])
	const out = await searchWeb("deno", { fetch: stub.fetch, tavilyApiKey: "   " })
	assertEquals(out.provider, "bing")
	assertEquals(stub.urls.length, 1)
})

Deno.test("a tavily response with results: null does not throw", async () => {
	const stub = stubFetch([["api.tavily.com", () => tavilyBody({ results: null })]])
	const out = await searchTavily("deno", KEY, { fetch: stub.fetch })
	assertEquals(out.provider, "tavily")
	assertEquals(out.results, [])
})

Deno.test("malformed tavily rows are dropped or coerced, never thrown on", async () => {
	const stub = stubFetch([[
		"api.tavily.com",
		() =>
			tavilyBody({
				answer: 42,
				results: [
					{ title: "No url here", content: "dropped" },
					{ title: 7, url: "https://numeric-title.example.com/", content: "kept" },
					{ title: { nested: true }, url: "https://object-title.example.com/" },
					"a bare string row",
					null,
					{
						title: "Fine",
						url: "https://fine.example.com/",
						content: ["not", "a", "string"],
					},
				],
			}),
	]])
	const out = await searchTavily("deno", KEY, { fetch: stub.fetch })
	assertEquals(out.results.map((row) => row.url), [
		"https://numeric-title.example.com/",
		"https://object-title.example.com/",
		"https://fine.example.com/",
	])
	// A title of the wrong type becomes empty rather than "7" or "[object Object]".
	assertEquals(out.results[0].title, "")
	assertEquals(out.results[1].title, "")
	assertEquals(out.results[2].snippet, "")
	assertEquals(out.answer, undefined)
})

Deno.test("a tavily body that is not JSON is a server error", async () => {
	const stub = stubFetch([[
		"api.tavily.com",
		() => new Response("<html>gateway</html>", { status: 200 }),
	]])
	const err = await rejectsSearchError(() => searchTavily("deno", KEY, { fetch: stub.fetch }))
	assertEquals(err.kind, "server_error")
})

Deno.test("unsafe result URLs are dropped while valid rows survive", async () => {
	const stub = stubFetch([[
		"api.tavily.com",
		() =>
			tavilyBody({
				results: [
					{ title: "Script", url: "javascript:alert(1)", content: "" },
					{ title: "Private", url: "http://10.0.0.1/", content: "" },
					{ title: "Loopback", url: "https://localhost/", content: "" },
					{ title: "Metadata", url: "https://169.254.169.254/", content: "" },
					{ title: "Data", url: "data:text/html,<h1>x</h1>", content: "" },
					{ title: "Userinfo", url: "https://user:pass@evil.example.com/", content: "" },
					{ title: "Good", url: "https://example.com/page", content: "kept" },
					{ title: "Plain HTTP", url: "http://plain.example.com/", content: "kept" },
				],
			}),
	]])
	const out = await searchTavily("deno", KEY, { fetch: stub.fetch, maxResults: 10 })
	assertEquals(out.results.map((row) => row.url), [
		"https://example.com/page",
		"http://plain.example.com/",
	])
})

Deno.test("duplicate URLs collapse to one row", async () => {
	const stub = stubFetch([[
		"api.tavily.com",
		() =>
			tavilyBody({
				results: [
					{ title: "First", url: "https://example.com/page", content: "one" },
					{ title: "Fragment", url: "https://example.com/page#section", content: "two" },
					{ title: "Trailing slash", url: "https://example.com/page/", content: "three" },
					{ title: "Uppercase host", url: "https://EXAMPLE.com/page", content: "four" },
					{ title: "Real second", url: "https://example.com/other", content: "five" },
					{
						title: "Query differs",
						url: "https://example.com/page?id=2",
						content: "six",
					},
				],
			}),
	]])
	const out = await searchTavily("deno", KEY, { fetch: stub.fetch, maxResults: 10 })
	assertEquals(out.results.map((row) => row.url), [
		"https://example.com/page",
		"https://example.com/other",
		"https://example.com/page?id=2",
	])
	assertEquals(out.results[0].snippet, "one")
})

Deno.test("maxResults is respected and capped at ten", async () => {
	const rows = Array.from({ length: 25 }, (_, i) => ({
		title: `Row ${i}`,
		url: `https://example.com/${i}`,
		content: "x",
	}))
	const stub = stubFetch([["api.tavily.com", () => tavilyBody({ results: rows })]])
	const three = await searchTavily("deno", KEY, { fetch: stub.fetch, maxResults: 3 })
	assertEquals(three.results.length, 3)
	assertEquals(JSON.parse(stub.bodies[0]).max_results, 3)

	const capped = await searchTavily("deno", KEY, { fetch: stub.fetch, maxResults: 25 })
	assertEquals(capped.results.length, 10)
	assertEquals(JSON.parse(stub.bodies[1]).max_results, 10)

	const floored = await searchTavily("deno", KEY, { fetch: stub.fetch, maxResults: 0 })
	assertEquals(floored.results.length, 1)

	const defaulted = await searchTavily("deno", KEY, { fetch: stub.fetch })
	assertEquals(defaulted.results.length, 5)
})

Deno.test("all results filtered out reports no_results", async () => {
	const stub = stubFetch([[
		"api.tavily.com",
		() =>
			tavilyBody({
				results: [
					{ title: "Loopback", url: "http://127.0.0.1:8080/admin", content: "" },
					{
						title: "Metadata",
						url: "http://169.254.169.254/latest/meta-data/",
						content: "",
					},
				],
			}),
	]])
	const err = await rejectsSearchError(() =>
		searchWeb("deno", { fetch: stub.fetch, tavilyApiKey: KEY })
	)
	assertEquals(err.kind, "no_results")
	// No fallback: tavily answered, so there is nothing for bing to add.
	assertEquals(stub.urls.length, 1)
})

Deno.test("a scraped page with no readable results reports no_results", async () => {
	const stub = stubFetch([[
		"bing.com",
		() => bingPage("<html><body><div>Please verify you are human.</div></body></html>"),
	]])
	const err = await rejectsSearchError(() => searchBing("deno", { fetch: stub.fetch }))
	assertEquals(err.kind, "no_results")
})

Deno.test("bing returning no results with no key configured stays no_results", async () => {
	const stub = stubFetch([["bing.com", () => bingPage("<html><body>nothing</body></html>")]])
	const err = await rejectsSearchError(() => searchWeb("deno", { fetch: stub.fetch }))
	// Not rewritten as a configuration fault: the model must say it found nothing.
	assertEquals(err.kind, "no_results")
})

Deno.test("bing failing with no key configured reports no_backend", async () => {
	const stub = stubFetch([["bing.com", () => bingPage("blocked", 503)]])
	const err = await rejectsSearchError(() => searchWeb("deno", { fetch: stub.fetch }))
	assertEquals(err.kind, "no_backend")
})

Deno.test("a realistic two-result page parses", () => {
	const results = parseBingResults(TWO_RESULT_PAGE, 5)
	assertEquals(results.length, 2)
	assertEquals(results[0], {
		title: "Deno Manual",
		url: "https://deno.land/manual",
		snippet: "The official Deno manual.",
	})
	// The heading link, not the breadcrumb above it, and not the advert block.
	assert(
		!results.some((row) => row.url.includes("ads.example.com")),
		"an ad block must not parse",
	)
	assertEquals(results[1].url, "https://docs.deno.com/runtime")
})

Deno.test("entities in titles and snippets decode", () => {
	const results = parseBingResults(TWO_RESULT_PAGE, 5)
	assertEquals(results[1].title, "Deno Runtime & APIs")
	assertEquals(results[1].snippet, "Runtime docs — permissions, KV and more.")
})

Deno.test("a bing tracking redirector is unwrapped to the destination in u", () => {
	// aHR0cHM6Ly94LmNvbQ == https://x.com ; a1 prefix is how Bing sometimes tags it.
	const html = `<ol>
		<li class="b_algo"><h2><a href="https://www.bing.com/ck/a?!&&p=abc&u=aHR0cHM6Ly94LmNvbQ">
			Redirected result</a></h2><div class="b_caption"><p>Snippet.</p></div></li>
		<li class="b_algo"><h2><a href="/ck/a?!&&u=a1aHR0cHM6Ly95LmV4YW1wbGUuY29tL3BhZ2U">
			Prefixed target</a></h2><div class="b_caption"><p>Also kept.</p></div></li>
		<li class="b_algo"><h2><a href="/ck/a?relative=1">No u param</a></h2>
			<div class="b_caption"><p>Dropped.</p></div></li>
		${bingResult("https://real.example.com/page", "Real result", "Kept.")}
	</ol>`
	const results = parseBingResults(html, 5)
	assertEquals(results.map((row) => row.url), [
		"https://x.com/",
		"https://y.example.com/page",
		"https://real.example.com/page",
	])
})

Deno.test("attribute order, quoting and extra classes are tolerated", () => {
	const html = `<ol>
		<li data-x="1" class='x b_algo y' id="r1"><h2><a
			h="ID=SERP,1" href='https://single.example.com/a' target="_blank">Single quoted</a></h2>
			<div><p class="b_lineclamp2">Snippet one.</p></div></li>
		<li class=b_algo><h2><a href=https://unquoted.example.com/b>Unquoted href</a></h2>
			<p>Snippet two.</p></li>
	</ol>`
	const results = parseBingResults(html, 5)
	assertEquals(results.length, 2)
	assertEquals(results[0].url, "https://single.example.com/a")
	assertEquals(results[0].title, "Single quoted")
	assertEquals(results[0].snippet, "Snippet one.")
	assertEquals(results[1].url, "https://unquoted.example.com/b")
})

Deno.test("b_algoheader inside a result does not start a second block", () => {
	const html = `<ol><li class="b_algo">
		<div class="b_algoheader"><h2><a href="https://example.com/one">Only result</a></h2></div>
		<p>Snippet.</p></li></ol>`
	const results = parseBingResults(html, 5)
	assertEquals(results.length, 1)
	assertEquals(results[0].url, "https://example.com/one")
})

Deno.test("malformed markup returns an empty list rather than throwing", () => {
	for (
		const html of [
			"",
			"not html at all",
			'<li class="b_algo">',
			'<li class="b_algo"><h2><a href=',
			'<li class="b_algo"><h2><a>No href</a></h2><p>x</p></li>',
			'<li class="b_algo"><h2><a href="https://example.com/"></a></h2></li>',
			'<li class="b_algo"><h2><a href="javascript:alert(1)">Script</a></h2></li>',
			'<li class="b_algo_other"><h2><a href="https://example.com/">Wrong class</a></h2></li>',
			'<li class="b_algo"><h2><a href="/relative/only">Relative</a></h2></li>',
			'<div class="b_algo"><h2><a href="https://example.com/">Not a list item</a></h2></div>',
		]
	) {
		assertEquals(parseBingResults(html, 5), [], `expected [] for: ${html.slice(0, 60)}`)
	}
	assertEquals(parseBingResults(undefined as unknown as string, 5), [])
})

Deno.test("a five megabyte hostile page returns promptly", () => {
	const cases = [
		// An unterminated tag at every position: the shape that makes a naive
		// scanner quadratic.
		"<li ".repeat(1_250_000),
		// Result blocks whose anchors never close.
		`<li class="b_algo"><a href="${"x".repeat(64)}`.repeat(55_000),
		"<div>".repeat(1_000_000),
		`<li class="b_algo"><h2><a href='${"&amp;".repeat(20)}`.repeat(40_000),
	]
	for (const html of cases) {
		assert(html.length >= 5_000_000, `fixture should be multi-megabyte, was ${html.length}`)
		const started = performance.now()
		const results = parseBingResults(html, 5)
		const elapsed = performance.now() - started
		assert(Array.isArray(results), "must return an array")
		assert(elapsed < 5_000, `parse took ${elapsed.toFixed(0)}ms`)
	}
})

Deno.test("an aborted signal produces no request and surfaces as an abort", async () => {
	const controller = new AbortController()
	controller.abort()
	const stub = stubFetch([
		["api.tavily.com", () => tavilyBody({ results: [] })],
		["bing.com", () => bingPage(TWO_RESULT_PAGE)],
	])
	const deps: SearchDeps = { fetch: stub.fetch, signal: controller.signal, tavilyApiKey: KEY }
	for (
		const call of [
			() => searchWeb("deno", deps),
			() => searchTavily("deno", KEY, deps),
			() => searchBing("deno", deps),
		]
	) {
		const err = await assertRejects(call)
		assert(!(err instanceof SearchError), "cancellation must not become a SearchError")
		assert(err instanceof DOMException && err.name === "AbortError", `unexpected: ${err}`)
	}
	assertEquals(stub.urls, [])
})

Deno.test("an empty or whitespace query is rejected before any request", async () => {
	const stub = stubFetch([["", () => tavilyBody({ results: [] })]])
	for (const query of ["", "   ", "\t\n ", undefined as unknown as string]) {
		await assertRejects(
			() => searchWeb(query, { fetch: stub.fetch, tavilyApiKey: KEY }),
			RangeError,
		)
		await assertRejects(() => searchTavily(query, KEY, { fetch: stub.fetch }), RangeError)
		await assertRejects(() => searchBing(query, { fetch: stub.fetch }), RangeError)
	}
	assertEquals(stub.urls, [])
})

Deno.test("an overlong query is truncated rather than refused", async () => {
	const stub = stubFetch([["api.tavily.com", () => tavilyBody({ results: [] })]])
	await searchTavily("x".repeat(5_000), KEY, { fetch: stub.fetch })
	const sent = JSON.parse(stub.bodies[0]).query as string
	assertEquals(sent.length, 400)
})

Deno.test("a tavily timeout is classified as timeout, not network", async () => {
	const stub = stubFetch([[
		"api.tavily.com",
		() => new Promise<Response>(() => {}),
	]])
	const err = await rejectsSearchError(() =>
		searchTavily("deno", KEY, { fetch: stub.fetch, timeoutMs: 20 })
	)
	assertEquals(err.kind, "timeout")
})

Deno.test("a transport failure is classified as network without leaking the key", async () => {
	const stub = stubFetch([[
		"api.tavily.com",
		() => {
			throw new TypeError(`connection refused while sending api_key=${KEY}`)
		},
	]])
	const err = await rejectsSearchError(() => searchTavily("deno", KEY, { fetch: stub.fetch }))
	assertEquals(err.kind, "network")
	assert(!err.message.includes(KEY), `key leaked into: ${err.message}`)
})

Deno.test("the bing request carries browser headers and the query", async () => {
	let seen: Headers | undefined
	let requested = ""
	const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
		requested = String(input)
		seen = new Headers(init?.headers)
		assertEquals(init?.redirect, "manual")
		assertStringIncludes(requested, "q=deno%20kv&count=3")
		assertStringIncludes(requested, "mkt=zh-CN")
		assertStringIncludes(requested, "setlang=zh-Hans")
		return bingPage(TWO_RESULT_PAGE)
	}) as typeof fetch
	const out = await searchBing("deno kv", { fetch: fetchImpl, maxResults: 3 })
	assertEquals(out.provider, "bing")
	assert(seen?.get("user-agent")?.includes("Mozilla/5.0"), "a browser user-agent is required")
	assert(
		seen?.get("accept-language")?.includes("zh-CN"),
		"accept-language must prefer zh-CN",
	)
})

Deno.test("bing follows a geographic redirect within its own service", async () => {
	const urls: string[] = []
	const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input)
		urls.push(url)
		assertEquals(init?.redirect, "manual")
		if (urls.length === 1) {
			return new Response(null, {
				status: 302,
				headers: { location: "https://cn.bing.com/search?q=deno&count=5" },
			})
		}
		return bingPage(TWO_RESULT_PAGE)
	}) as typeof fetch

	const out = await searchBing("deno", { fetch: fetchImpl })
	assertEquals(out.provider, "bing")
	assertEquals(urls.length, 2)
	assertEquals(new URL(urls[1]).hostname, "cn.bing.com")
})

Deno.test("the seeded cookie is sent to the scraped backend", async () => {
	resetCookieJarForTesting()
	let seen: Headers | undefined
	const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
		seen = new Headers(init?.headers)
		return bingPage(TWO_RESULT_PAGE)
	}) as typeof fetch
	await searchBing("deno", { fetch: fetchImpl, searchCookie: "MUID=seeded; SRCHD=AF=QBRE" })
	const cookie = seen?.get("cookie") ?? ""
	assertStringIncludes(cookie, "MUID=seeded")
	assertStringIncludes(cookie, "SRCHD=AF=QBRE")
})

Deno.test("no cookie header is sent when nothing is configured", async () => {
	resetCookieJarForTesting()
	let seen: Headers | undefined
	const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
		seen = new Headers(init?.headers)
		return bingPage(TWO_RESULT_PAGE)
	}) as typeof fetch
	await searchBing("deno", { fetch: fetchImpl })
	// Absent rather than empty: a request carrying `Cookie: ` is not the same
	// request as one carrying no cookie at all, and this backend's whole value is
	// looking like an ordinary browser.
	assertEquals(seen?.has("cookie"), false)
})

Deno.test("a cookie the host sets is carried into the next search", async () => {
	resetCookieJarForTesting()
	const cookies: (string | null)[] = []
	const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
		cookies.push(new Headers(init?.headers).get("cookie"))
		const res = bingPage(TWO_RESULT_PAGE)
		res.headers.append("set-cookie", "MUID=minted-by-host; Path=/; Secure")
		return res
	}) as typeof fetch

	await searchBing("first", { fetch: fetchImpl })
	await searchBing("second", { fetch: fetchImpl })
	// The first request had nothing to send; the second carries what the host issued.
	// That is the entire point of the jar — a per-request jar would be permanently
	// cold and the header would never appear.
	assertEquals(cookies[0], null)
	assertStringIncludes(cookies[1] ?? "", "MUID=minted-by-host")
})

Deno.test("a cookie set on a redirect hop is absorbed and sent on the next hop", async () => {
	resetCookieJarForTesting()
	const cookies: (string | null)[] = []
	const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
		cookies.push(new Headers(init?.headers).get("cookie"))
		if (cookies.length === 1) {
			// The search host mints its identity cookies on exactly this response — the
			// 302 that sends a new region to its country subdomain. A jar filled only
			// from the final response would stay empty precisely when it matters.
			return new Response(null, {
				status: 302,
				headers: {
					location: "https://cn.bing.com/search?q=deno",
					"set-cookie": "SRCHUID=V=2&GUID=abc; Path=/",
				},
			})
		}
		assertStringIncludes(String(input), "cn.bing.com")
		return bingPage(TWO_RESULT_PAGE)
	}) as typeof fetch

	const out = await searchBing("deno", { fetch: fetchImpl })
	assertEquals(out.provider, "bing")
	assertEquals(cookies.length, 2)
	assertEquals(cookies[0], null)
	assertStringIncludes(cookies[1] ?? "", "SRCHUID=V=2&GUID=abc")
})

Deno.test("the paid backend is never sent the scraped backend's cookie", async () => {
	resetCookieJarForTesting()
	let seen: Headers | undefined
	const stub = (async (_input: RequestInfo | URL, init?: RequestInit) => {
		seen = new Headers(init?.headers)
		return tavilyBody({ results: [{ url: "https://a.example/x", title: "T", content: "C" }] })
	}) as typeof fetch
	await searchTavily("deno", KEY, { fetch: stub, searchCookie: "MUID=seeded" })
	// The API authenticates with a key. A cookie here would be an unnecessary
	// identifier attached to a paid, credentialed request.
	assertEquals(seen?.has("cookie"), false)
})

Deno.test("bing refuses a redirect away from its search service", async () => {
	let requests = 0
	const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
		requests++
		assertEquals(init?.redirect, "manual")
		return new Response(null, {
			status: 302,
			headers: { location: "https://evil.example/search?q=deno" },
		})
	}) as typeof fetch

	const err = await rejectsSearchError(() => searchBing("deno", { fetch: fetchImpl }))
	assertEquals(err.kind, "server_error")
	assertEquals(requests, 1)
})

Deno.test("the bing endpoint seam is honoured", async () => {
	const stub = stubFetch([["127.0.0.1:9", () => bingPage(TWO_RESULT_PAGE)]])
	const out = await searchBing("deno", {
		fetch: stub.fetch,
		bingEndpoint: "http://127.0.0.1:9/search?mkt=en-US",
	})
	assertEquals(out.provider, "bing")
	assertStringIncludes(stub.urls[0], "/search?mkt=en-US&q=deno")
})

Deno.test("scraped rows pass the same URL gate as API rows", () => {
	const html = `<ol>
		${bingResult("http://192.168.1.1/router", "Private host", "dropped")}
		${bingResult("https://good.example.com/x", "Public host", "kept")}
	</ol>`
	// The scanner applies the gate itself, so the export is safe on its own rather
	// than only when piped through searchBing.
	assertEquals(parseBingResults(html, 5).map((row) => row.url), ["https://good.example.com/x"])
	const stub = stubFetch([["bing.com", () => bingPage(`<html><body>${html}</body></html>`)]])
	return searchBing("deno", { fetch: stub.fetch }).then((out) => {
		assertEquals(out.results.map((row) => row.url), ["https://good.example.com/x"])
	})
})

Deno.test("parseBingResults gates unsafe hosts and schemes without a caller's help", () => {
	// The trap this closes: the parser is exported, and a future caller that does
	// not pipe it through finalizeResults would otherwise hand a model a private
	// address that its own page fetcher would then be asked for.
	for (
		const href of [
			"https://10.0.0.1/x",
			"http://127.0.0.1:8080/admin",
			"https://localhost/",
			"https://169.254.169.254/latest/meta-data/",
			"https://[::1]/",
			"https://user:pass@evil.example.com/",
			"javascript:alert(1)",
			"data:text/html,<h1>x</h1>",
			"file:///etc/passwd",
		]
	) {
		const html = `<ol>${bingResult(href, "Unsafe row", "must not surface")}</ol>`
		assertEquals(parseBingResults(html, 5), [], `${href} must be dropped by the parser`)
	}
})

Deno.test("an over-long result URL is dropped rather than truncated", async () => {
	// A truncated URL is a different URL that may still be fetchable, so a row past
	// the bound is refused outright instead of being cut down to a plausible one.
	const long = `https://example.com/${"a".repeat(2_100)}`
	assert(long.length > 2_048, "fixture must exceed the bound")
	const stub = stubFetch([[
		"api.tavily.com",
		() =>
			tavilyBody({
				results: [
					{ title: "Overlong", url: long, content: "dropped" },
					{ title: "Fine", url: "https://example.com/short", content: "kept" },
				],
			}),
	]])
	const out = await searchTavily("deno", KEY, { fetch: stub.fetch, maxResults: 10 })
	assertEquals(out.results.map((row) => row.url), ["https://example.com/short"])
	// No fragment of the refused URL survives anywhere in the returned rows.
	for (const row of out.results) assert(row.url.length <= 2_048, `${row.url.length} chars`)
})

Deno.test("a URL at the bound survives while one character more does not", async () => {
	const prefix = "https://example.com/"
	const atLimit = `${prefix}${"a".repeat(2_048 - prefix.length)}`
	const overLimit = `${prefix}${"b".repeat(2_048 - prefix.length + 1)}`
	assertEquals(atLimit.length, 2_048)
	assertEquals(overLimit.length, 2_049)
	const stub = stubFetch([[
		"api.tavily.com",
		() =>
			tavilyBody({
				results: [
					{ title: "Over", url: overLimit, content: "" },
					{ title: "At", url: atLimit, content: "" },
				],
			}),
	]])
	const out = await searchTavily("deno", KEY, { fetch: stub.fetch, maxResults: 10 })
	assertEquals(out.results.map((row) => row.url), [atLimit])
})

Deno.test("a half-megabyte tavily URL never reaches the caller", async () => {
	// The shape the response byte ceiling alone permits: one row whose URL fills
	// most of the 512 KiB Tavily budget, which would then be resent with the whole
	// transcript on every later round of the same reply.
	const huge = `https://example.com/${"x".repeat(400 * 1024)}`
	const stub = stubFetch([[
		"api.tavily.com",
		() => tavilyBody({ results: [{ title: "Huge", url: huge, content: "" }] }),
	]])
	const out = await searchTavily("deno", KEY, { fetch: stub.fetch })
	assertEquals(out.results, [])
})

Deno.test("an over-long scraped URL is dropped by the scanner", () => {
	const long = `https://example.com/${"a".repeat(2_100)}`
	const html = `<ol>
		${bingResult(long, "Overlong scraped", "dropped")}
		${bingResult("https://good.example.com/x", "Fine", "kept")}
	</ol>`
	assertEquals(parseBingResults(html, 5).map((row) => row.url), ["https://good.example.com/x"])
})

Deno.test("percent-encoding is measured on the URL a caller receives", async () => {
	// Parsing escapes each non-ASCII character to three bytes of `%XX`, so a string
	// well inside the bound leaves it once normalised — 720 characters of CJK become
	// 6320. Bounding the input rather than the `href` would let the longer form
	// through, which is the form that is actually resent with every later round.
	const raw = `https://example.com/${"\u4e2d".repeat(700)}`
	assert(raw.length < 2_048, `the raw string must be inside the bound, was ${raw.length}`)
	const normalized = new URL(raw).href
	assert(
		normalized.length > 2_048,
		`the normalised form must exceed it, was ${normalized.length}`,
	)
	const stub = stubFetch([[
		"api.tavily.com",
		() => tavilyBody({ results: [{ title: "Encoded", url: raw, content: "" }] }),
	]])
	const out = await searchTavily("deno", KEY, { fetch: stub.fetch })
	assertEquals(out.results, [])
})
