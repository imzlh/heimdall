/**
 * Web search results for the chat agent's `web_search` tool: a query in,
 * structured rows out. Nothing here formats anything for a model, and nothing
 * here decides whether the tool is offered.
 *
 * Two backends, in a deliberate order. Tavily is a paid search API an operator
 * configures with a key, and it is the one that answers when a key exists. With
 * no key the module scrapes Bing's HTML results page instead, so a deployment
 * that never bought a search subscription still has a working tool rather than a
 * capability that silently does not exist. The scraped path is best-effort by
 * construction: it depends on Bing's markup, which is not an interface anybody
 * promised to keep stable, and on a datacentre IP being served results at all
 * rather than a consent page or a bot challenge. Its failure is an expected
 * operating condition, not an exception — which is why a configured Tavily key
 * failing is the error an operator is shown even when the fallback also failed.
 * The scraper going quiet tells an operator nothing they can act on; their key
 * being rejected does.
 *
 * Structural fragility of the scraped path is bounded to one shape: an empty
 * result list. Every parse step drops a row it cannot understand rather than
 * guessing at it, so when Bing changes its markup the tool reports "no results"
 * and the model says it found nothing. The alternative — a parser that returns
 * whatever it managed to scrape out of unfamiliar markup — hands the model
 * fragments of page chrome that it will summarise as though they were findings.
 * Honest silence is recoverable; confabulation reaches the reader.
 *
 * ## Scraped result QUALITY is not a parser problem
 *
 * Read this before investigating a report that scraped search returns irrelevant
 * results. Measured against `cn.bing.com`, that host honours roughly the FIRST
 * term of a query and discards the rest. The discriminator is word order: `make
 * coffee` returns pages about the `make` build tool, while `coffee make` returns
 * pages about coffee. Likewise `手冲咖啡 做法` returns dictionary entries for the
 * character `手`, and `deno kv unstable api` returns the Deno home page.
 *
 * These were ruled out by measurement, so re-testing them is wasted effort:
 *
 * - **Not this parser.** Bing's own `format=rss` feed, which involves no HTML
 *   parsing whatsoever, returns the same wrong rows for the same queries.
 * - **Not the HTTP client or its TLS fingerprint.** `curl` — a separate stack —
 *   returns byte-identical degraded results to Deno's `fetch`.
 * - **Not the URL shape.** `form=QBRE`, `form=QBLH`, `qs=ds`, `go=<submit>`,
 *   `cc`, `mkt`, `setlang`, `ensearch` and combinations of them change nothing.
 * - **Not cookies.** Dropping every cookie, sending a full set copied from a real
 *   logged-in browser, and sending a forged set all behave the same.
 *
 * What cookies do buy is a floor, which is why {@linkcode SearchDeps.searchCookie}
 * and `cookie-jar.ts` exist: a cookie-less request is occasionally answered by a
 * page that ignores the query entirely, and carrying cookies removes that. The
 * remaining term-dropping is a property of what that host serves this deployment,
 * and the fix for it is a configured API backend rather than a better scraper.
 *
 * Every string this module returns is untrusted third-party content. Titles,
 * snippets and Tavily's `answer` are written by whoever controls the pages that
 * were indexed, and they routinely contain text addressed at a model rather than
 * a reader. This module does not sanitise, wrap or delimit any of it, because the
 * safe framing depends on where the caller is putting it — a tool-result JSON
 * envelope, a prompt section, a transcript rendered to a browser — and a wrapper
 * chosen here would be the wrong one for at least one of those. What this module
 * does guarantee is bounds and provenance: every field is length-capped —
 * including the URL, which is otherwise the one row field with no ceiling of its
 * own — every URL is a `http:`/`https:` address on a publicly routable host, and
 * `provider` says which backend the text came from.
 *
 * URL filtering is the one place a bad row is dropped rather than reported. A
 * result list is not worth discarding because one row was unusable, but a
 * `javascript:` URL or a private address must never be handed to a model that
 * also has a page fetcher — the model would read the search result and follow it,
 * turning one search into a request against the machine's own network.
 */

import {
	BodyReadTimeoutError,
	BodyTooLargeError,
	drain,
	FetchTimeoutError,
	fetchWithTimeout,
	readResponseBody,
} from "../../util/http.ts"
import { isPubliclyRoutableHostname } from "../../util/host-gate.ts"
import { boundText, log, redactValues } from "../../util/log.ts"
import { cookieHeader, mergeSetCookie } from "./cookie-jar.ts"
import type { DeepLink, NewsResult } from "./bing-serp.ts"
import { parseSerp } from "./bing-serp.ts"
import { decodeTextResponse, extractPlainText } from "./html-text.ts"

// Re-exported so a caller shaping search output for a model imports one module
// rather than two: these types are part of what a search returns, and where the
// markup happens to be parsed is not that caller's concern.
export type { DeepLink, NewsResult }

/** Tavily's search endpoint. The key travels in the body, which is what it expects. */
const TAVILY_SEARCH_URL = "https://api.tavily.com/search"

/**
 * Bing's HTML results page, overridable only so a test can serve locally.
 *
 * `mkt` / `setlang` pin the results market to Chinese so a bare datacentre or
 * ISP request matches what a zh-CN browser would see, rather than defaulting to
 * the en-US ranking the Accept-Language header alone does not always buy.
 */
const BING_SEARCH_URL = "https://www.bing.com/search?mkt=zh-CN&setlang=zh-Hans"

/**
 * How recent a result must be, when a caller asks for recency at all.
 *
 * Bing ranks by relevance and its index reaches back years, so a query about
 * what is happening now is answered with whatever matched the words best — a
 * search for today's trending news returned a single page about an award, which
 * reads to a reader as the search being broken rather than as the query being
 * ambiguous about time. `filters=ex1:"ez5"` is the parameter the date filter in
 * the UI sets for "past month"; the narrower windows exist too, but a month is
 * the one that still returns a full page of rows for a niche query while cutting
 * the years-old matches that cause the drift.
 *
 * Opt-in per call rather than always on: pinning every search to a month would
 * hide the documentation, reference and background pages that are the right
 * answer to most questions, and those have no date at all.
 */
const BING_RECENT_FILTER = 'filters=ex1:"ez5"'

/**
 * Per-request timeout.
 *
 * A search sits inside a chat turn that a reader is watching, so the budget is
 * far below the repo's general upstream timeouts: a backend that has not
 * answered in this long has already cost more than the answer is worth, and the
 * fallback still has to run after it.
 */
const SEARCH_REQUEST_TIMEOUT_MS = 15_000

/**
 * Ceiling on a caller-supplied timeout. A tool call that blocks a reply for
 * minutes is indistinguishable from a hung run, and the caller's own deadline is
 * not visible from here.
 */
const MAX_SEARCH_TIMEOUT_MS = 60_000

/** Rows returned when the caller does not say. */
const DEFAULT_MAX_RESULTS = 5

/**
 * Most rows any caller may ask for.
 *
 * Every row is titles and snippets that are resent with the whole transcript on
 * each later round of the same reply, so the cost of a generous list is paid
 * repeatedly rather than once. Beyond ten the marginal row is rarely what the
 * model needed.
 */
const MAX_ALLOWED_RESULTS = 10

/**
 * Longest query passed to a backend.
 *
 * A model asked to search will sometimes emit an entire document as the query.
 * Truncating rather than rejecting keeps the call useful — the leading words are
 * the ones that carry the intent — and keeps a hostile prompt from turning one
 * tool call into a megabyte-scale outbound request.
 */
const MAX_QUERY_CHARS = 400

/** Cap on a result title, which is page-controlled text. */
const MAX_RESULT_TITLE_CHARS = 300

/** Cap on a result snippet, the largest per-row field. */
const MAX_RESULT_SNIPPET_CHARS = 1_000

/** Cap on Tavily's direct answer, which is prose and can run long. */
const MAX_ANSWER_CHARS = 2_000

/**
 * Longest result URL surfaced to a caller.
 *
 * Without this the only bound on a URL is the response byte ceiling, so one row
 * could carry a half-megabyte string — and a result URL is not paid for once. It
 * travels into the model's context with the search results and is resent with the
 * whole transcript on every later round of the same reply, which is exactly the
 * cost `MAX_RESULT_TITLE_CHARS` and `MAX_RESULT_SNIPPET_CHARS` exist to bound.
 *
 * An over-long row is dropped rather than truncated. A cut URL is not a shorter
 * version of the same address, it is a different address that may well still
 * resolve, and offering a model something it can act on that points somewhere
 * nobody chose is worse than offering it nothing. This must not exceed the
 * ceiling the fetch tool accepts — `MAX_FETCH_URL_CHARS` in
 * `src/config/constants.ts`, currently 2048 — because a URL past that point
 * cannot be fetched at all, so surfacing it only offers the model a dead end. It
 * is deliberately a local constant rather than an import: the fetch tool's limit
 * is a fact about a different module, and this one must stay bounded even if that
 * module raises its own.
 */
const MAX_RESULT_URL_CHARS = 2_048

/** Bound on a Tavily JSON response. A search result set is small; this is slack. */
const MAX_TAVILY_RESPONSE_BYTES = 512 * 1024

/**
 * Bound on a Bing results page.
 *
 * Whole-page HTML with scripts and inline data regularly exceeds a megabyte, so
 * this is far larger than the JSON bound. It is still a hard ceiling: the reader
 * cancels the body rather than letting an oversized page buy unbounded memory.
 */
const MAX_BING_RESPONSE_BYTES = 4 * 1024 * 1024

/** Bound on an error body read purely to explain a failure to an operator. */
const MAX_ERROR_BODY_BYTES = 4 * 1024

/** Cap on an upstream fragment quoted into an error message or a log line. */
const MAX_ERROR_DETAIL_CHARS = 200

/**
 * Bing's tracking redirector path.
 *
 * Organic rows often point here instead of at the destination. The real URL is
 * base64 in the `u` query parameter, so it is recovered offline — following the
 * redirect is never required, and would only reintroduce a `bing.com` hop the
 * model must not treat as the result itself. A row whose `u` cannot be decoded
 * is still dropped rather than surfaced as a tracking link.
 */
const BING_REDIRECTOR_PATH = "/ck/a"

/**
 * Headers that make the request look like a browser.
 *
 * Not evasion for its own sake: without them the response is a stub page with no
 * organic results at all, so the request is spent for nothing. It does not make
 * the backend reliable — a datacentre IP is frequently served a consent page or
 * an interstitial challenge regardless — which is the whole reason this backend
 * is treated as best-effort and its failure as ordinary.
 *
 * `accept-language` is zh-CN first: this deployment's readers and queries are
 * predominantly Chinese, and an en-US preference is what made the scraped page
 * diverge from a local browser on the same ISP IP.
 */
const BING_BROWSER_HEADERS: Readonly<Record<string, string>> = {
	"user-agent":
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
		"Chrome/122.0.0.0 Safari/537.36",
	"accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
	accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
}

export interface SearchResult {
	title: string
	url: string
	/** Provider-supplied extract. May be empty for the scraped backend. */
	snippet: string
	/**
	 * Site attribution the backend rendered, when it gave one.
	 *
	 * Bing's own label rather than the page's words, which is why it is a field of
	 * its own: a model told which site said something can weigh it.
	 */
	site?: string
	/**
	 * Publication date the backend stated, verbatim.
	 *
	 * Left as written — `Jul 24, 2026`, `4 days ago` — rather than normalised to an
	 * instant. Converting a relative age would require choosing an origin, and the
	 * only one available is the moment of scraping, which would then be reported to
	 * a reader as though the publisher had stated it.
	 */
	date?: string
	/** Subsection links the backend offered under this result. */
	deepLinks?: DeepLink[]
}

export interface SearchResults {
	/** Which backend answered, for the caller's logging and diagnostics. */
	provider: "tavily" | "bing"
	results: SearchResult[]
	/** Tavily's direct answer when it supplied one. */
	answer?: string
	/**
	 * News articles the backend surfaced alongside the ranked results.
	 *
	 * Absent rather than empty when the page carried none, so a caller can tell
	 * "no news block" from "a news block with nothing in it".
	 */
	news?: NewsResult[]
}

export type SearchErrorKind =
	| "no_backend"
	| "denied"
	| "rate_limited"
	| "server_error"
	| "timeout"
	| "network"
	| "no_results"
	/**
	 * A result URL that must not be surfaced.
	 *
	 * Not produced here. This module drops an unusable row and returns the rest,
	 * because one bad row is not worth the whole list. The kind exists for the
	 * caller layer, where refusing a single URL the model asked to be acted on —
	 * a fetch of a specific search result — is a whole-request answer rather than
	 * one row of many.
	 */
	| "blocked"

export class SearchError extends Error {
	constructor(message: string, readonly kind: SearchErrorKind) {
		super(message)
		this.name = "SearchError"
	}
}

export interface SearchDeps {
	fetch?: typeof fetch
	signal?: AbortSignal
	timeoutMs?: number
	maxResults?: number
	/** Tavily key; absent means go straight to the scraped fallback. */
	tavilyApiKey?: string
	/** Test seam: override the Bing endpoint so a test can serve locally. */
	bingEndpoint?: string
	/**
	 * Restrict results to the recent past.
	 *
	 * For questions about what is happening now, where a relevance-ranked index
	 * reaching back years is the wrong corpus. Both backends honour it in their own
	 * way; neither is asked to when it is absent, because most questions are better
	 * answered by an undated reference page than by whatever was published lately.
	 */
	recentOnly?: boolean
	/**
	 * Operator-supplied starting cookie for the scraped backend.
	 *
	 * Raises the floor rather than the ceiling. A cookie-less request to the search
	 * host is occasionally answered by a page that ignores the query outright — a
	 * coffee query came back as an airline home page — and carrying cookies removes
	 * that. It does not improve ranking: the host's habit of honouring only the
	 * first query term is identical with no cookie, with a real browser's cookies,
	 * and with forged ones. See `cookie-jar.ts` for the measurements.
	 *
	 * Unused by the API backend, which authenticates with a key.
	 */
	searchCookie?: string
}

/**
 * Tavily failures worth spending the fallback on.
 *
 * All five mean the configured backend did not answer the question, so there is
 * something for the other backend to try. `no_results` is absent on purpose: it
 * is an answer, and Tavily saying nothing matched is not improved by asking a
 * scraper the same thing.
 */
const TAVILY_FALLBACK_KINDS: ReadonlySet<SearchErrorKind> = new Set<SearchErrorKind>([
	"denied",
	"rate_limited",
	"server_error",
	"timeout",
	"network",
])

/**
 * Trim, reject empty, and cap length.
 *
 * An empty query is a caller bug rather than a search outcome — the tool layer
 * validates the model's arguments before it gets here — so it throws a
 * `RangeError` instead of a `SearchError`. Keeping it out of `SearchErrorKind`
 * means every `SearchError` a caller catches describes something a backend did.
 */
function normalizeQuery(query: string): string {
	const text = typeof query === "string" ? query.trim() : ""
	if (!text) throw new RangeError("search query must not be empty")
	return text.length > MAX_QUERY_CHARS ? text.slice(0, MAX_QUERY_CHARS).trimEnd() : text
}

/** Resolve the row count, tolerating absent, fractional and out-of-range values. */
function boundedResultCount(value: number | undefined): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_MAX_RESULTS
	const floored = Math.floor(value)
	if (floored < 1) return 1
	return Math.min(floored, MAX_ALLOWED_RESULTS)
}

function timeoutOf(deps: SearchDeps): number {
	const value = deps.timeoutMs
	if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
		return SEARCH_REQUEST_TIMEOUT_MS
	}
	return Math.min(value, MAX_SEARCH_TIMEOUT_MS)
}

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError")
}

/**
 * Whether a failure is the caller's own cancellation.
 *
 * Cancellation must never be laundered into a backend failure. Read as one it
 * would look like a reason to spend the fallback request, so a reader who
 * stopped the run would still pay for a second outbound call.
 */
function isCallerAbort(err: unknown, signal?: AbortSignal): boolean {
	if (signal?.aborted) return true
	return err instanceof DOMException && err.name === "AbortError"
}

/** Bounded, redacted view of a thrown value, safe to quote into a message. */
function describeFailure(err: unknown, secret?: string): string {
	const raw = err instanceof Error ? err.message : String(err)
	return boundText(secret ? redactValues(raw, [secret]) : raw, MAX_ERROR_DETAIL_CHARS)
}

/**
 * Classify a transport-level failure and throw it as a `SearchError`.
 *
 * The credential is threaded through so a driver message that happens to quote
 * the request cannot carry the key into an error a caller may log.
 */
function throwSearchFailure(
	err: unknown,
	provider: string,
	signal?: AbortSignal,
	secret?: string,
): never {
	if (isCallerAbort(err, signal)) throw err
	if (err instanceof SearchError) throw err
	if (err instanceof FetchTimeoutError || err instanceof BodyReadTimeoutError) {
		throw new SearchError(`${provider} did not answer within the search timeout`, "timeout")
	}
	if (err instanceof BodyTooLargeError) {
		throw new SearchError(`${provider} returned an oversized response body`, "server_error")
	}
	throw new SearchError(
		`${provider} could not be reached: ${describeFailure(err, secret)}`,
		"network",
	)
}

/**
 * Issue one request.
 *
 * Refuses redirects by default, matching every other outbound call in the repo:
 * Tavily bouncing a request that carries the key to an upstream-chosen host would
 * replay the credential there. A caller that carries no credential may ask for
 * `"manual"` and decide for itself, which is how the scraped backend follows the
 * search host's own geographic hop without becoming a general-purpose fetcher.
 *
 * `deps.fetch` exists only so tests can answer without a network. It bypasses
 * `fetchWithTimeout` because that helper deliberately has no injection point, so
 * the seam reproduces the two properties that change behaviour here — the
 * timeout, aborting with the same `FetchTimeoutError` so classification is
 * shared, and the redirect policy — and nothing else.
 */
async function request(
	url: string,
	init: RequestInit & { redirect?: "error" | "manual" },
	deps: SearchDeps,
): Promise<Response> {
	const timeoutMs = timeoutOf(deps)
	throwIfAborted(deps.signal)
	const redirect = init.redirect ?? "error"
	const injected = deps.fetch
	if (!injected) return await fetchWithTimeout(url, init, timeoutMs, { redirect })

	const controller = new AbortController()
	const upstream = init.signal ?? undefined
	const onAbort = () =>
		controller.abort(upstream?.reason ?? new DOMException("Aborted", "AbortError"))
	if (upstream) {
		if (upstream.aborted) onAbort()
		else upstream.addEventListener("abort", onAbort, { once: true })
	}
	let rejectAbort = (_reason: unknown): void => {}
	const aborted = new Promise<never>((_, reject) => rejectAbort = reject)
	const onControllerAbort = () =>
		rejectAbort(controller.signal.reason ?? new DOMException("Aborted", "AbortError"))
	controller.signal.addEventListener("abort", onControllerAbort, { once: true })
	const timer = setTimeout(() => controller.abort(new FetchTimeoutError(timeoutMs)), timeoutMs)
	let completed = false
	let pending: Promise<Response> | undefined
	try {
		// A caller that has already stopped must not produce a request at all;
		// trusting the callee to honour an aborted signal would let a stub spend one.
		if (controller.signal.aborted) throw controller.signal.reason
		pending = Promise.resolve(
			injected(url, { ...init, redirect, signal: controller.signal }),
		)
		// Raced rather than awaited, exactly as `fetchWithTimeout` does it: the
		// deadline has to hold even when the callee ignores its signal, or a
		// non-conforming implementation turns a bounded search into a hung reply.
		const res = await Promise.race([pending, aborted])
		completed = true
		return res
	} finally {
		clearTimeout(timer)
		controller.signal.removeEventListener("abort", onControllerAbort)
		upstream?.removeEventListener("abort", onAbort)
		if (!completed && pending) {
			// The race keeps a late rejection observed. A late response still owns a
			// connection, so discard its body behind the bounded drain helper.
			void pending.then((res) => drain(res), () => {})
		}
	}
}

/**
 * The URL gate every returned row passes.
 *
 * Scheme, embedded credentials, hostname class and length are all checked here
 * rather than trusting the backend. A row is a string a page author chose, and
 * the caller's next move may be to fetch it.
 *
 * Length is measured on the parsed `href` rather than on the input, because
 * parsing is what decides the string a caller actually receives: percent-encoding
 * an unescaped character makes the normalised form longer than what the backend
 * sent, so bounding the input would not bound what reaches the model.
 */
function safeResultUrl(raw: unknown): URL | undefined {
	if (typeof raw !== "string" || !raw) return undefined
	let url: URL
	try {
		url = new URL(raw)
	} catch {
		return undefined
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") return undefined
	// Userinfo in a result URL is never legitimate here, and a fetcher handed one
	// sends the credential to whatever host follows the `@`.
	if (url.username || url.password) return undefined
	if (url.href.length > MAX_RESULT_URL_CHARS) return undefined
	return isPubliclyRoutableHostname(url.hostname) ? url : undefined
}

/**
 * Identity for deduplication.
 *
 * The fragment is dropped and a trailing slash normalised, because two rows that
 * differ only there are the same page and spending two of a small row budget on
 * it wastes the model's context. The query string is kept: it routinely selects
 * the content.
 */
function dedupeKey(url: URL): string {
	const path = url.pathname.replace(/\/+$/, "")
	return `${url.protocol}//${url.host}${path}${url.search}`
}

/**
 * Gate, deduplicate and bound a backend's rows. Applied by every backend.
 *
 * Rows are rebuilt field by field rather than spread, so a backend cannot smuggle
 * a key past this — the URL in particular is replaced with the parsed form the
 * gate approved rather than the string the backend sent. Every optional field has
 * to be named here to survive, which is the cost of that guarantee: a field added
 * to `SearchResult` and not added here is silently dropped, and no type error
 * says so.
 */
function finalizeResults(rows: readonly SearchResult[], maxResults: number): SearchResult[] {
	const wanted = boundedResultCount(maxResults)
	const seen = new Set<string>()
	const out: SearchResult[] = []
	for (const row of rows) {
		if (out.length >= wanted) break
		const url = safeResultUrl(row.url)
		if (!url) continue
		const key = dedupeKey(url)
		if (seen.has(key)) continue
		seen.add(key)
		out.push({
			title: row.title,
			url: url.href,
			snippet: row.snippet,
			...(row.site ? { site: row.site } : {}),
			...(row.date ? { date: row.date } : {}),
			// Deep links carry URLs of their own, so each is gated exactly as the row
			// it hangs off. An unusable one is dropped rather than discarding the
			// result: the parent page is still the answer to the query.
			...(row.deepLinks ? { deepLinks: finalizeDeepLinks(row.deepLinks) } : {}),
		})
	}
	return out
}

/** Gate a row's deep links, dropping any whose URL cannot be surfaced. */
function finalizeDeepLinks(links: readonly DeepLink[]): DeepLink[] {
	const out: DeepLink[] = []
	for (const link of links) {
		const url = safeResultUrl(link.url)
		if (!url) continue
		out.push({
			title: link.title,
			url: url.href,
			...(link.snippet ? { snippet: link.snippet } : {}),
		})
	}
	return out
}

/**
 * Gate news rows.
 *
 * Separate from `finalizeResults` because news is not deduplicated against the
 * organic rows: the same story appearing both as a ranked page and as a news card
 * is two different presentations of it, and the card carries a publisher and an
 * age the ranked row does not.
 */
function finalizeNews(rows: readonly NewsResult[], maxRows: number): NewsResult[] {
	const seen = new Set<string>()
	const out: NewsResult[] = []
	for (const row of rows) {
		if (out.length >= maxRows) break
		const url = safeResultUrl(row.url)
		if (!url) continue
		const key = dedupeKey(url)
		if (seen.has(key)) continue
		seen.add(key)
		out.push({
			title: row.title,
			url: url.href,
			snippet: row.snippet,
			...(row.source ? { source: row.source } : {}),
			...(row.age ? { age: row.age } : {}),
		})
	}
	return out
}

/**
 * Normalise a provider-supplied text field.
 *
 * A field of the wrong type is treated as absent rather than coerced: `String()`
 * on an object yields `[object Object]`, which would reach the model as though
 * the provider had said it.
 */
function boundedField(value: unknown, maxChars: number): string {
	if (typeof value !== "string" || !value) return ""
	return extractPlainText(value, maxChars).text.replace(/\n+/g, " ").trim()
}

function parseJson(bytes: Uint8Array): unknown {
	try {
		return JSON.parse(new TextDecoder().decode(bytes))
	} catch {
		return undefined
	}
}

/**
 * Read an upstream error body so an operator learns why the key was refused.
 *
 * Both maskings are applied, per the contract in `redactValues`: the pattern
 * pass catches a credential echoed with its name, and the exact-value pass
 * catches a bare one echoed with neither. Tavily echoing the submitted key back
 * in a validation error is exactly the shape that defeats patterns alone.
 */
async function readErrorDetail(res: Response, secret: string, deps: SearchDeps): Promise<string> {
	let bytes: Uint8Array
	try {
		bytes = await readResponseBody(res, MAX_ERROR_BODY_BYTES, timeoutOf(deps), deps.signal)
	} catch {
		// An unreadable explanation is not a verdict; the status already decided.
		await drain(res)
		return ""
	}
	const raw = new TextDecoder().decode(bytes).trim()
	if (!raw) return ""
	return boundText(redactValues(raw, [secret]), MAX_ERROR_DETAIL_CHARS)
}

async function tavilyStatusError(
	res: Response,
	secret: string,
	deps: SearchDeps,
): Promise<SearchError> {
	const detail = await readErrorDetail(res, secret, deps)
	const suffix = detail ? `: ${detail}` : ""
	if (res.status === 401 || res.status === 403) {
		return new SearchError(
			`tavily rejected the configured key (HTTP ${res.status})${suffix}`,
			"denied",
		)
	}
	if (res.status === 429) {
		return new SearchError(`tavily rate limited the search${suffix}`, "rate_limited")
	}
	// 5xx and every other non-ok status land together. From here they are the same
	// fact — the configured backend did not answer — and the status carries the
	// detail an operator needs to tell them apart.
	return new SearchError(`tavily failed with HTTP ${res.status}${suffix}`, "server_error")
}

/**
 * Read rows out of a Tavily response without trusting its shape.
 *
 * `results` may be missing, null, or not an array; a row may be a scalar; every
 * field may be absent or the wrong type. A row with no usable URL is dropped
 * because the URL is the only part a caller can act on, while a row whose title
 * failed to parse is kept — discarding a real result over a malformed label
 * loses more than the empty title costs.
 */
function readTavilyPayload(payload: unknown): { rows: SearchResult[]; answer?: string } {
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) return { rows: [] }
	const record = payload as Record<string, unknown>
	const raw = Array.isArray(record.results) ? record.results : []
	const rows: SearchResult[] = []
	for (const item of raw) {
		if (!item || typeof item !== "object" || Array.isArray(item)) continue
		const entry = item as Record<string, unknown>
		const url = typeof entry.url === "string" ? entry.url.trim() : ""
		if (!url) continue
		rows.push({
			title: boundedField(entry.title, MAX_RESULT_TITLE_CHARS),
			url,
			snippet: boundedField(entry.content, MAX_RESULT_SNIPPET_CHARS),
		})
	}
	const answer = boundedField(record.answer, MAX_ANSWER_CHARS)
	return answer ? { rows, answer } : { rows }
}

/**
 * Search via Tavily.
 *
 * Returns an empty list rather than throwing when the response carries no usable
 * rows. Tavily answering "nothing matched" is a result, not a backend failure,
 * and treating it as one would send the caller to the scraped fallback to ask a
 * question that has already been answered.
 */
export async function searchTavily(
	query: string,
	apiKey: string,
	deps: SearchDeps = {},
): Promise<SearchResults> {
	const text = normalizeQuery(query)
	const wanted = boundedResultCount(deps.maxResults)
	throwIfAborted(deps.signal)
	// The key goes in the body, which is what this API expects. A body is also the
	// one place it will not be captured by proxy access logs the way a query
	// parameter would.
	const body = JSON.stringify({
		api_key: apiKey,
		query: text,
		max_results: wanted,
		search_depth: "basic",
		include_answer: true,
		// Tavily's own recency window, in days. Sent only when the caller asked for
		// recent results; its default corpus is the whole index, exactly as Bing's is.
		...(deps.recentOnly ? { days: 30, topic: "news" } : {}),
	})
	let res: Response
	try {
		res = await request(
			TAVILY_SEARCH_URL,
			{
				method: "POST",
				headers: { "content-type": "application/json", accept: "application/json" },
				body,
				signal: deps.signal,
			},
			deps,
		)
	} catch (err) {
		throwSearchFailure(err, "tavily", deps.signal, apiKey)
	}
	if (!res.ok) throw await tavilyStatusError(res, apiKey, deps)

	let bytes: Uint8Array
	try {
		bytes = await readResponseBody(res, MAX_TAVILY_RESPONSE_BYTES, timeoutOf(deps), deps.signal)
	} catch (err) {
		throwSearchFailure(err, "tavily", deps.signal, apiKey)
	}
	const payload = parseJson(bytes)
	if (payload === undefined) {
		throw new SearchError("tavily returned a body that is not JSON", "server_error")
	}
	const { rows, answer } = readTavilyPayload(payload)
	const results = finalizeResults(rows, wanted)
	return answer ? { provider: "tavily", results, answer } : { provider: "tavily", results }
}

/**
 * Search by scraping Bing's HTML results page.
 *
 * An empty parse throws `no_results`. Unlike Tavily's empty answer this is not a
 * statement about the web: a datacentre IP is routinely served a consent page or
 * a bot challenge, and Bing's markup changes without notice, so nothing parsed
 * most likely means the backend did not work. Reporting it as a failure is what
 * lets `searchWeb` surface the configured backend's error instead — the one an
 * operator can actually fix.
 */
/**
 * Hops the scraped backend will follow within the search host's own domain.
 *
 * Two is enough for the geographic redirect a search host does on the first
 * request from a given region — `www` to a country subdomain, occasionally via one
 * more — and small enough that a redirect loop costs almost nothing.
 */
const MAX_BING_REDIRECTS = 2

/**
 * Whether a redirect target is the same search service, so following it is safe.
 *
 * The house rule is that outbound calls refuse redirects, because every other
 * caller sends channel credentials and following an upstream-chosen `Location`
 * would replay them at an arbitrary host. That reasoning does not reach this
 * request: it carries no credential at all, only a public query string, so the
 * thing being protected is not present.
 *
 * What is still worth refusing is a hop to somewhere else entirely, which would
 * make the gateway a fetcher for whatever a search host chose to name. Matching on
 * the registrable suffix rather than an exact host is deliberate: the redirect that
 * has to work is precisely the one that changes the subdomain.
 */
function isSameSearchService(from: string, to: string): boolean {
	let target: URL
	let origin: URL
	try {
		target = new URL(to)
		origin = new URL(from)
	} catch {
		return false
	}
	if (target.protocol !== "https:") return false
	const suffix = origin.hostname.split(".").slice(-2).join(".")
	return target.hostname === suffix || target.hostname.endsWith(`.${suffix}`)
}

/**
 * Fetch a search results page, following the host's own geographic redirect.
 *
 * A first request from a new region is answered with a redirect to a country
 * subdomain rather than with results, so refusing every redirect makes the
 * backend unusable from most of the world while looking indistinguishable from
 * being blocked. Each hop is re-checked against the service it started at, and
 * the budget is small.
 *
 * Cookies are sent on every hop and absorbed from every hop. Absorbing on the
 * redirect matters more than on the final response: the search host mints its
 * identity cookies on the first request, which is the 302, so a jar filled only
 * from the last response would stay empty exactly when it is needed.
 */
async function fetchSearchPage(url: string, deps: SearchDeps): Promise<Response> {
	let current = url
	for (let hop = 0;; hop++) {
		const cookie = cookieHeader(deps.searchCookie)
		const res = await request(
			current,
			{
				headers: {
					...BING_BROWSER_HEADERS,
					// Omitted entirely rather than sent empty: an empty `Cookie` header is
					// not the same request as one with no cookie at all.
					...(cookie ? { cookie } : {}),
				},
				signal: deps.signal,
				redirect: "manual",
			},
			deps,
		)
		mergeSetCookie(res.headers)
		if (!REDIRECT_STATUSES.has(res.status)) return res
		await drain(res)
		const location = res.headers.get("location")
		if (!location || hop >= MAX_BING_REDIRECTS) {
			throw new SearchError("bing redirected without serving results", "server_error")
		}
		let next: string
		try {
			next = new URL(location, current).href
		} catch {
			throw new SearchError(
				"bing redirected to an address that cannot be read",
				"server_error",
			)
		}
		if (!isSameSearchService(url, next)) {
			// Off the search service entirely, which is a consent or challenge flow
			// rather than a results page. Reported as such rather than followed.
			throw new SearchError("bing redirected away from search", "server_error")
		}
		current = next
	}
}

/** Statuses that carry a `Location` rather than a body worth reading. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

export async function searchBing(query: string, deps: SearchDeps = {}): Promise<SearchResults> {
	const text = normalizeQuery(query)
	const wanted = boundedResultCount(deps.maxResults)
	throwIfAborted(deps.signal)
	const endpoint = deps.bingEndpoint ?? BING_SEARCH_URL
	const separator = endpoint.includes("?") ? "&" : "?"
	// `filters` is appended rather than merged into the endpoint constant so the
	// test seam keeps working and an unfiltered search stays the default shape.
	const recent = deps.recentOnly ? `&${BING_RECENT_FILTER}` : ""
	const url = `${endpoint}${separator}q=${encodeURIComponent(text)}&count=${wanted}${recent}`

	let res: Response
	try {
		res = await fetchSearchPage(url, deps)
	} catch (err) {
		throwSearchFailure(err, "bing", deps.signal)
	}
	if (!res.ok) {
		await drain(res)
		// Nothing here is `denied`: there is no credential to reject. A 403 from
		// Bing is a challenge page, which is the same operating condition as a 503.
		const kind: SearchErrorKind = res.status === 429 ? "rate_limited" : "server_error"
		throw new SearchError(`bing answered HTTP ${res.status}`, kind)
	}

	let bytes: Uint8Array
	try {
		bytes = await readResponseBody(res, MAX_BING_RESPONSE_BYTES, timeoutOf(deps), deps.signal)
	} catch (err) {
		throwSearchFailure(err, "bing", deps.signal)
	}
	// Charset is honoured rather than assumed UTF-8: a localised results page
	// decoded wrongly would hand the model mojibake it reasons about as content.
	const html = decodeTextResponse(bytes, res.headers.get("content-type"))
	const page = parseBingPage(html, wanted)
	if (page.unknownClasses.length > 0) {
		// A recognised block nobody reads is how a rotted selector first shows up.
		// Logged rather than surfaced: it is an operator's signal, and it names only
		// class tokens, never page content.
		log.info("bing served a block this parser does not read", {
			classes: page.unknownClasses.slice(0, 8).join(","),
		})
	}
	if (page.results.length === 0) {
		throw new SearchError("bing returned no results this scanner could read", "no_results")
	}
	// News is omitted when the page carried none, so a caller can tell "no news
	// block" from "a news block that yielded nothing".
	return {
		provider: "bing",
		results: page.results,
		...(page.news.length > 0 ? { news: page.news } : {}),
	}
}

function isTrackingRedirector(url: URL): boolean {
	const host = url.hostname.toLowerCase().replace(/\.$/, "")
	const bing = host === "bing.com" || host.endsWith(".bing.com")
	return bing && url.pathname.toLowerCase().startsWith(BING_REDIRECTOR_PATH)
}

/**
 * Recover the destination encoded in a Bing `/ck/a` tracking URL.
 *
 * Returns `null` when `href` is not a tracking redirector at all, so the caller
 * can fall through to treating it as an ordinary result URL. Returns `""` when
 * it is a redirector but the embedded target cannot be read — that row must be
 * dropped, not offered as a `bing.com` link.
 *
 * Relative `/ck/a?...` hrefs are resolved against Bing's origin only for parsing;
 * the recovered destination is whatever `u` decodes to, never a bing host.
 */
function destinationFromBingRedirector(href: string): string | null {
	let url: URL
	try {
		url = new URL(href, "https://www.bing.com/")
	} catch {
		return null
	}
	if (!isTrackingRedirector(url)) return null
	return decodeTrackingTarget(url) ?? ""
}

/**
 * Decode the `u` query parameter Bing embeds in `/ck/a` links.
 *
 * The payload is base64 (standard or URL-safe) of the destination URL. A short
 * tag such as `a1` is sometimes prefixed before the base64 of `http…`; when the
 * whole string does not decode to a URL, the slice from the first `aHR0`
 * (`http` in base64) is tried. No network hop is involved.
 */
function decodeTrackingTarget(url: URL): string | undefined {
	const raw = url.searchParams.get("u")
	if (!raw) return undefined
	const candidates = [raw]
	const httpMarker = raw.indexOf("aHR0")
	if (httpMarker > 0) candidates.push(raw.slice(httpMarker))
	for (const candidate of candidates) {
		const decoded = tryBase64Utf8(candidate)
		if (!decoded) continue
		const trimmed = decoded.trim()
		if (/^https?:\/\//i.test(trimmed)) return trimmed
	}
	return undefined
}

/** Base64 (standard or URL-safe) to UTF-8 text, or undefined on any failure. */
function tryBase64Utf8(value: string): string | undefined {
	try {
		let b64 = value.replace(/-/g, "+").replace(/_/g, "/")
		const pad = b64.length % 4
		if (pad) b64 += "=".repeat(4 - pad)
		const binary = atob(b64)
		const bytes = new Uint8Array(binary.length)
		for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
		return new TextDecoder().decode(bytes)
	} catch {
		return undefined
	}
}

/**
 * Parse Bing's results page.
 *
 * The markup selectors live in `bing-serp.ts`, which reads the page with a real
 * DOM. This function remains as the backend's entry point and holds the two
 * things that are this module's business rather than the parser's: the URL gate
 * every row must clear, and the row count.
 *
 * That selector will rot. `<li class="b_algo">` with an `<h2><a href>` inside it
 * is Bing's current markup and nothing more — not a documented interface, and
 * subject to change without notice. When it does, the failure mode is an empty
 * list rather than wrong data: every step drops a block it cannot read instead of
 * guessing. An empty list is reported to the model as "no results", which is why
 * the tool degrades to honest silence instead of confabulating from page
 * furniture.
 *
 * Never throws, for any input.
 *
 * Every row returned has already passed the same URL gate an API row passes, so
 * this is safe to call directly and not only through `searchBing`. Rows are still
 * deduplicated by `finalizeResults`, which re-runs that gate; a caller that skips
 * it gets safe URLs but not a canonical list.
 */
export function parseBingResults(html: string, maxResults: number): SearchResult[] {
	return parseBingPage(html, maxResults).results
}

/**
 * Parse Bing's results page, keeping every block it carried.
 *
 * `parseBingResults` is the narrow view of this, kept because the organic rows
 * are what most callers want and what the tests were written against.
 */
function parseBingPage(
	html: string,
	maxResults: number,
): { results: SearchResult[]; news: NewsResult[]; unknownClasses: string[] } {
	if (typeof html !== "string" || html.length === 0) {
		return { results: [], news: [], unknownClasses: [] }
	}
	const wanted = boundedResultCount(maxResults)
	const blocks = parseSerp(html, scrapedHref)
	return {
		results: finalizeResults(blocks.results, wanted),
		news: finalizeNews(blocks.news, wanted),
		unknownClasses: blocks.unknownClasses,
	}
}

/**
 * The gate handed to the parser.
 *
 * The shared gate does the general work, so a scraped row is held to exactly the
 * same scheme, credential, host-class and length rules as an API row. Sharing it
 * here rather than only at the caller is what makes `parseBingResults` safe to
 * call on its own: it is exported, and a gate that lived only in `searchBing`
 * would leave a future caller of the parser handing a model a private address
 * that its own page fetcher would then be asked for.
 *
 * A Bing `/ck/a` tracking href — absolute or relative — is unwrapped to the
 * destination encoded in `u` before the gate runs. Other relative hrefs are
 * still dropped: resolving them would put a `bing.com` link in front of the
 * model as though the page had said that was the answer.
 */
function scrapedHref(href: string | null | undefined): string | undefined {
	if (typeof href !== "string" || !href) return undefined
	const fromRedirector = destinationFromBingRedirector(href)
	if (fromRedirector !== null) {
		// Tracking link: use the decoded target, or drop the row if `u` is unusable.
		if (!fromRedirector) return undefined
		return safeResultUrl(fromRedirector)?.href
	}
	return safeResultUrl(href)?.href
}

/** Empty results are `no_results`, whichever backend produced them. */
function requireResults(results: SearchResults): SearchResults {
	if (results.results.length === 0) {
		throw new SearchError(`${results.provider} returned no usable results`, "no_results")
	}
	return results
}

/**
 * Report a fallback-only failure.
 *
 * With no key configured there is no second backend, so a scrape that failed
 * means the deployment has no working search. `no_results` is preserved rather
 * than folded in: it is an answer the model needs to hear as "nothing found",
 * and rewriting it as a configuration problem would make the model report a
 * gateway fault to a reader whose query simply matched nothing.
 */
function asNoBackend(err: unknown, signal?: AbortSignal): unknown {
	if (isCallerAbort(err, signal)) return err
	if (err instanceof SearchError && err.kind === "no_results") return err
	const kind = err instanceof SearchError ? err.kind : "network"
	return new SearchError(
		`no search backend is configured and the scraped fallback failed (${kind})`,
		"no_backend",
	)
}

/**
 * Search the web, preferring the configured backend.
 *
 * When Tavily fails in a way the fallback might survive, Bing is tried; if Bing
 * fails too, Tavily's error is the one thrown. An operator can act on "your key
 * was rejected" and can do nothing at all about "Bing served a challenge page",
 * so surfacing the scraper's failure would replace the actionable diagnosis with
 * an unactionable one.
 */
export async function searchWeb(query: string, deps: SearchDeps = {}): Promise<SearchResults> {
	const text = normalizeQuery(query)
	throwIfAborted(deps.signal)
	const key = typeof deps.tavilyApiKey === "string" ? deps.tavilyApiKey.trim() : ""

	if (!key) {
		try {
			return requireResults(await searchBing(text, deps))
		} catch (err) {
			throw asNoBackend(err, deps.signal)
		}
	}

	try {
		return requireResults(await searchTavily(text, key, deps))
	} catch (err) {
		if (!(err instanceof SearchError) || !TAVILY_FALLBACK_KINDS.has(err.kind)) throw err
		// The key is masked twice over: the message was built redacted, and the
		// exact value is masked again here. A warning about a credential failure is
		// the line most likely to be pasted into an issue.
		log.warn("web search falling back to the scraped backend", {
			kind: err.kind,
			detail: boundText(redactValues(err.message, [key]), MAX_ERROR_DETAIL_CHARS),
		})
		try {
			return requireResults(await searchBing(text, deps))
		} catch (fallbackErr) {
			if (isCallerAbort(fallbackErr, deps.signal)) throw fallbackErr
			throw err
		}
	}
}
