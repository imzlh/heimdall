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
import { decodeTextResponse, extractPlainText, extractReadableText } from "./html-text.ts"

/** Tavily's search endpoint. The key travels in the body, which is what it expects. */
const TAVILY_SEARCH_URL = "https://api.tavily.com/search"

/** Bing's HTML results page, overridable only so a test can serve locally. */
const BING_SEARCH_URL = "https://www.bing.com/search"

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
 * Ceiling on the markup the scanner will look at.
 *
 * Organic results sit near the top of the document, so cutting here loses
 * nothing a caller asked for while making the scan cost independent of how large
 * a response the byte reader allowed through.
 */
const MAX_BING_SCAN_CHARS = 2 * 1024 * 1024

/**
 * Most `<li>` tags examined while looking for result blocks.
 *
 * Locating a tag's end costs up to `MAX_BING_TAG_CHARS`, so without a bound on
 * how many tags are examined a page of unterminated `<li` tags multiplies the
 * two limits together. A real results page has tens of list items.
 */
const MAX_BING_TAGS_SCANNED = 4_000

/** Most result blocks collected. Bing serves at most a few tens per page. */
const MAX_BING_RESULT_BLOCKS = 100

/**
 * Longest run of characters examined while looking for one tag's `>`.
 *
 * A tag longer than this is broken markup, and a scan that keeps going would
 * read the rest of the document looking for a delimiter that is not there.
 */
const MAX_BING_TAG_CHARS = 4 * 1024

/**
 * Longest run of a result block examined.
 *
 * A block is a heading and a snippet. This is generous enough for the wrappers
 * Bing puts around them and small enough that a hundred of them stay cheap.
 */
const MAX_BING_RESULT_BLOCK_CHARS = 8 * 1024

/** The class Bing puts on an organic result's list item. */
const BING_RESULT_CLASS = "b_algo"

/**
 * Bing's tracking redirector path. A row pointing here carries no recoverable
 * destination — the real URL is only revealed by following the redirect, which
 * this module refuses to do — so such a row is dropped rather than surfaced as a
 * `bing.com` link the model would read as the result itself.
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
 */
const BING_BROWSER_HEADERS: Readonly<Record<string, string>> = {
	"user-agent":
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) " +
		"Chrome/122.0.0.0 Safari/537.36",
	"accept-language": "en-US,en;q=0.9",
	accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
}

export interface SearchResult {
	title: string
	url: string
	/** Provider-supplied extract. May be empty for the scraped backend. */
	snippet: string
}

export interface SearchResults {
	/** Which backend answered, for the caller's logging and diagnostics. */
	provider: "tavily" | "bing"
	results: SearchResult[]
	/** Tavily's direct answer when it supplied one. */
	answer?: string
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
 * The production path is `fetchWithTimeout` with an explicit `redirect: "error"`,
 * matching every other credentialed outbound call in the repo. A redirect is a
 * failure for both backends: Tavily bouncing a request carrying the key to an
 * upstream-chosen host would replay the credential there, and Bing redirecting
 * means a consent or challenge page rather than results.
 *
 * `deps.fetch` exists only so tests can answer without a network. It bypasses
 * `fetchWithTimeout` because that helper deliberately has no injection point, so
 * the seam reproduces the two properties that change behaviour here — the
 * timeout, aborting with the same `FetchTimeoutError` so classification is
 * shared, and the redirect policy — and nothing else.
 */
async function request(url: string, init: RequestInit, deps: SearchDeps): Promise<Response> {
	const timeoutMs = timeoutOf(deps)
	throwIfAborted(deps.signal)
	const injected = deps.fetch
	if (!injected) return await fetchWithTimeout(url, init, timeoutMs, { redirect: "error" })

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
			injected(url, { ...init, redirect: "error", signal: controller.signal }),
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

/** Gate, deduplicate and bound a backend's rows. Applied by every backend. */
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
		out.push({ title: row.title, url: url.href, snippet: row.snippet })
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

/** Collapse an extracted fragment to a single bounded line. */
function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim()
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
export async function searchBing(query: string, deps: SearchDeps = {}): Promise<SearchResults> {
	const text = normalizeQuery(query)
	const wanted = boundedResultCount(deps.maxResults)
	throwIfAborted(deps.signal)
	const endpoint = deps.bingEndpoint ?? BING_SEARCH_URL
	const separator = endpoint.includes("?") ? "&" : "?"
	const url = `${endpoint}${separator}q=${encodeURIComponent(text)}&count=${wanted}`

	let res: Response
	try {
		res = await request(url, { headers: { ...BING_BROWSER_HEADERS }, signal: deps.signal }, deps)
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
	const results = finalizeResults(parseBingResults(html, wanted), wanted)
	if (results.length === 0) {
		throw new SearchError("bing returned no results this scanner could read", "no_results")
	}
	return { provider: "bing", results }
}

/** Is this code point outside an HTML name, so a class token ends here? */
function isNameBoundary(code: number): boolean {
	// `charCodeAt` past the end yields NaN, which is a boundary: a token at the
	// very end of the input is still a whole token.
	if (Number.isNaN(code)) return true
	const letter = (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)
	const digit = code >= 0x30 && code <= 0x39
	return !letter && !digit && code !== 0x5f && code !== 0x2d
}

/** Does `name` occupy exactly the run of name characters at `at`, case-insensitively? */
function matchesName(source: string, at: number, name: string): boolean {
	for (let k = 0; k < name.length; k++) {
		const code = source.charCodeAt(at + k)
		const lower = code >= 0x41 && code <= 0x5a ? code + 0x20 : code
		if (lower !== name.charCodeAt(k)) return false
	}
	return isNameBoundary(source.charCodeAt(at + name.length))
}

/**
 * Index of the next opening `<name` tag, or -1.
 *
 * The boundary check is what keeps `<a>` from being found inside `<article>` and
 * `<li>` from being found inside `<link>`.
 */
function findTagOpen(source: string, name: string, from: number, limit: number): number {
	let i = Math.max(0, from)
	while (i < limit) {
		const lt = source.indexOf("<", i)
		if (lt < 0 || lt >= limit) return -1
		if (matchesName(source, lt + 1, name)) return lt
		i = lt + 1
	}
	return -1
}

/** Index of the next `</name`, or -1. */
function findTagClose(source: string, name: string, from: number): number {
	let i = Math.max(0, from)
	while (i < source.length) {
		const lt = source.indexOf("</", i)
		if (lt < 0) return -1
		if (matchesName(source, lt + 2, name)) return lt
		i = lt + 2
	}
	return -1
}

/**
 * Index one past a tag's `>`, or -1 when it does not close within `limit`.
 *
 * A quote only opens an attribute value when it follows `=`. Treating every quote
 * as a delimiter means `<a title=Bob's shop>` starts a string that runs to the
 * next apostrophe on the page, which moves the block boundary and silently loses
 * the results in between.
 */
function scanTagEnd(source: string, from: number, limit: number): number {
	let quote = 0
	let afterEquals = false
	for (let i = from; i < limit; i++) {
		const code = source.charCodeAt(i)
		if (quote !== 0) {
			if (code === quote) quote = 0
			continue
		}
		if (code === 0x3e) return i + 1
		if (code === 0x3d) {
			afterEquals = true
			continue
		}
		if (code === 0x22 || code === 0x27) {
			if (afterEquals) {
				quote = code
				afterEquals = false
			}
			continue
		}
		// Whitespace between `=` and the quote is legal, so it must not clear the flag.
		if (code !== 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d && code !== 0x0c) {
			afterEquals = false
		}
	}
	return -1
}

/**
 * Does a tag's text carry `token` as a whole class name?
 *
 * Substring matching would accept `b_algoheader`, which is a real class on a
 * `<div>` *inside* every result, so every result would be found twice — once as
 * itself and once as a block starting halfway through its own heading.
 */
function hasClassToken(tagText: string, token: string): boolean {
	let at = tagText.indexOf(token)
	while (at >= 0) {
		const before = at === 0 ? Number.NaN : tagText.charCodeAt(at - 1)
		if (isNameBoundary(before) && isNameBoundary(tagText.charCodeAt(at + token.length))) {
			return true
		}
		at = tagText.indexOf(token, at + 1)
	}
	return false
}

/** Where one organic result's markup begins. */
interface ResultBlock {
	/** Index of the `<li`, used as the previous block's end. */
	tagStart: number
	/** Index one past the `<li ...>`, where the block's content begins. */
	contentStart: number
}

function findResultBlocks(source: string): ResultBlock[] {
	const blocks: ResultBlock[] = []
	let examined = 0
	let i = 0
	while (i < source.length && blocks.length < MAX_BING_RESULT_BLOCKS) {
		if (examined >= MAX_BING_TAGS_SCANNED) break
		const lt = findTagOpen(source, "li", i, source.length)
		if (lt < 0) break
		examined++
		const tagLimit = Math.min(source.length, lt + MAX_BING_TAG_CHARS)
		const tagEnd = scanTagEnd(source, lt + 3, tagLimit)
		if (tagEnd < 0) {
			i = lt + 1
			continue
		}
		if (hasClassToken(source.slice(lt, tagEnd), BING_RESULT_CLASS)) {
			blocks.push({ tagStart: lt, contentStart: tagEnd })
		}
		i = tagEnd
	}
	return blocks
}

/** Read one attribute value out of a tag's text, in either quoting style. */
const HREF_ATTRIBUTE = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i

function readHref(tagText: string): string {
	const match = HREF_ATTRIBUTE.exec(tagText)
	if (!match) return ""
	return (match[1] ?? match[2] ?? match[3] ?? "").trim()
}

function isTrackingRedirector(url: URL): boolean {
	const host = url.hostname.toLowerCase().replace(/\.$/, "")
	const bing = host === "bing.com" || host.endsWith(".bing.com")
	return bing && url.pathname.toLowerCase().startsWith(BING_REDIRECTOR_PATH)
}

/**
 * Turn a scraped `href` into a usable absolute URL, or nothing.
 *
 * The shared gate does the general work, so a scraped row is held to exactly the
 * same scheme, credential, host-class and length rules as an API row. Sharing it
 * here rather than only at the caller is what makes `parseBingResults` safe to
 * call on its own: it is exported, and a gate that lived only in `searchBing`
 * would leave a future caller of the parser handing a model a private address
 * that its own page fetcher would then be asked for.
 *
 * A relative href is dropped rather than resolved. The only relative hrefs Bing
 * emits in this position are its own redirectors and in-page anchors, neither of
 * which is a search result, and resolving them would put a `bing.com` link in
 * front of the model as though the page had said that was the answer.
 */
function scrapedResultUrl(href: string): URL | undefined {
	if (!href) return undefined
	const url = safeResultUrl(href)
	if (!url) return undefined
	return isTrackingRedirector(url) ? undefined : url
}

function readSnippet(block: string, from: number): string {
	const open = findTagOpen(block, "p", from, block.length)
	if (open < 0) return ""
	const tagEnd = scanTagEnd(block, open + 2, Math.min(block.length, open + MAX_BING_TAG_CHARS))
	if (tagEnd < 0) return ""
	const close = findTagClose(block, "p", tagEnd)
	const fragment = block.slice(tagEnd, close < 0 ? block.length : close)
	return oneLine(extractReadableText(fragment, MAX_RESULT_SNIPPET_CHARS).text)
}

/**
 * Read one result out of a block.
 *
 * The heading is located first and the link taken from inside it. A result block
 * also contains a breadcrumb link to the same site above the heading, and taking
 * the first `<a>` in the block picks that one instead — a URL that is real but is
 * not the result, paired with a title that is the site's name.
 */
function parseResultBlock(block: string): SearchResult | undefined {
	const heading = findTagOpen(block, "h2", 0, block.length)
	const anchor = findTagOpen(block, "a", heading >= 0 ? heading : 0, block.length)
	if (anchor < 0) return undefined
	const anchorLimit = Math.min(block.length, anchor + MAX_BING_TAG_CHARS)
	const anchorTagEnd = scanTagEnd(block, anchor + 2, anchorLimit)
	if (anchorTagEnd < 0) return undefined
	const target = scrapedResultUrl(readHref(block.slice(anchor, anchorTagEnd)))
	if (!target) return undefined
	const close = findTagClose(block, "a", anchorTagEnd)
	const titleFragment = block.slice(anchorTagEnd, close < 0 ? block.length : close)
	const title = oneLine(extractReadableText(titleFragment, MAX_RESULT_TITLE_CHARS).text)
	// A row with no readable label is noise. The scraped backend has no other
	// field that identifies the page to a reader.
	if (!title) return undefined
	return { title, url: target.href, snippet: readSnippet(block, close < 0 ? anchorTagEnd : close) }
}

/**
 * Scan Bing's results page for organic results.
 *
 * This selector will rot. `<li class="b_algo">` with an `<h2><a href>` inside it
 * is Bing's current markup and nothing more — it is not a documented interface,
 * and it will change without notice. When it does, the failure mode is an empty
 * list rather than wrong data: every step drops a block it cannot read instead of
 * guessing, so a page this scanner does not understand yields nothing. An empty
 * list is reported to the model as "no results", which is why the tool degrades
 * to honest silence instead of confabulating from fragments of page furniture.
 *
 * Never throws, for any input. All work is bounded: the input is cut at
 * `MAX_BING_SCAN_CHARS`, tag scanning at `MAX_BING_TAGS_SCANNED` and
 * `MAX_BING_TAG_CHARS`, and block work at `MAX_BING_RESULT_BLOCKS` and
 * `MAX_BING_RESULT_BLOCK_CHARS`, so a hostile multi-megabyte page cannot turn one
 * tool call into unbounded CPU.
 *
 * Every row returned has already passed the same URL gate an API row passes, so
 * this is safe to call directly and not only through `searchBing`. The rows are
 * still deduplicated and counted down to `maxResults` by `finalizeResults`, which
 * re-runs that gate; a caller that skips it gets safe URLs but not a canonical
 * list.
 */
export function parseBingResults(html: string, maxResults: number): SearchResult[] {
	if (typeof html !== "string" || html.length === 0) return []
	const wanted = boundedResultCount(maxResults)
	try {
		const source = html.length > MAX_BING_SCAN_CHARS ? html.slice(0, MAX_BING_SCAN_CHARS) : html
		const blocks = findResultBlocks(source)
		const out: SearchResult[] = []
		for (let i = 0; i < blocks.length && out.length < wanted; i++) {
			const { contentStart } = blocks[i]
			const boundary = i + 1 < blocks.length ? blocks[i + 1].tagStart : source.length
			const end = Math.min(boundary, contentStart + MAX_BING_RESULT_BLOCK_CHARS)
			const parsed = parseResultBlock(source.slice(contentStart, end))
			if (parsed) out.push(parsed)
		}
		return out
	} catch {
		// Nothing above is expected to throw. If it ever does, an empty list is the
		// same degradation as unfamiliar markup, and it keeps the reply alive.
		return []
	}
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
