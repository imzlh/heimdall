/**
 * Fetch a URL a model asked for and hand back its readable text.
 *
 * The URL arrives from untrusted prose — a link on a page the model just read,
 * or a string in a user message — so there is no configured trust anchor to pin
 * against and any host is a candidate. What this module guarantees:
 *
 * - HTTPS only, with verification left intact, so reaching a host requires a
 *   valid certificate for the name rather than merely answering on the wire.
 * - The hostname gate runs before every hop, including each redirect target, so
 *   a public first hop cannot bounce the gateway to loopback, a private range or
 *   the cloud metadata endpoint.
 * - Bounded work: one wall-clock deadline covers every hop and the body read, a
 *   byte ceiling covers the response, and a character ceiling covers the text.
 *   HTML extraction runs in a worker under its own enforced deadline, so unlike
 *   the rest of this module's bounds it is a limit that can actually stop the
 *   work; see `extract-host.ts`. Non-HTML bodies are reduced inline and are
 *   bounded by the size of their input, because that path does no parsing.
 * - A body that does not decode to text is refused rather than summarised, so a
 *   binary an origin mislabelled — or never labelled — cannot reach a model as
 *   mojibake it will reason about as content.
 * - Every rejection path with a response in hand cancels that response's body.
 *
 * What this does NOT do, stated plainly because callers will otherwise assume
 * it:
 *
 * - DNS rebinding is out of scope. The gate classifies the hostname *literal*,
 *   so `evil.example.com` with an A record for `10.0.0.1` passes. TLS carries
 *   what remains: the attacker must hold a valid certificate for the name, not
 *   merely control the answer. Nothing here resolves a name, for the reasons
 *   `src/util/host-gate.ts` records.
 * - It does not sanitise page content. The returned text is attacker-controlled
 *   input that will sit in a model's context, and a page can and does carry text
 *   addressed to the model rather than to a reader. Wrapping that text so the
 *   model treats it as data is the caller's job; this module cannot know how the
 *   caller frames a tool result, and stripping "suspicious" prose would corrupt
 *   legitimate pages while stopping nothing.
 * - It makes no policy decision about whether the model should have been allowed
 *   to ask. It enforces what is safe once asked.
 *
 * Failures are `PageFetchError`, whose `kind` is chosen so a model can act on it
 * — retry later, report a dead link, or stop asking. The one exception is
 * abort: a caller's signal firing means the run ended, which is not a tool
 * failure, so the original abort reason propagates untouched.
 */

import { classifyHostname, isPubliclyRoutableHostname } from "../../util/host-gate.ts"
import {
	BodyReadTimeoutError,
	BodyTooLargeError,
	drain,
	readResponseBody,
} from "../../util/http.ts"
import { type ByteSignature, matchesByteSignature } from "../../util/image-sniff.ts"
import { ExtractFailedError, extractInWorker } from "./extract-host.ts"
import { decodeTextResponse, extractPlainText } from "./html-text.ts"

/**
 * Wall-clock budget for the whole operation, hops and body read together.
 *
 * A tool call blocks the model's turn, and the reader is watching a stalled
 * response with no explanation. Fifteen seconds is long enough for a slow origin
 * on a cold cache and short enough that a black-holed connection does not hold
 * the turn open until the client gives up first, which is the failure that looks
 * like the gateway hanging rather than like one bad link.
 */
const DEFAULT_TIMEOUT_MS = 15_000

/**
 * Ceiling on bytes read from a response.
 *
 * The body is buffered whole before decoding, so this is resident memory per
 * concurrent tool call. Five megabytes covers even bloated news and
 * documentation pages, while a response with no end to it — a log tail, a
 * generated stream, a deliberately endless body — is cut instead of being
 * allowed to exhaust the process.
 */
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024

/**
 * Ceiling on characters of extracted text returned to the caller.
 *
 * This is the bound that costs money if it is wrong. A page dropped whole into a
 * context window crowds out the conversation the reader is having — earlier
 * turns fall out of the window and the model loses the thread — and the operator
 * pays input tokens on every subsequent turn for navigation boilerplate,
 * cookie notices and link farms. Twenty thousand characters is a few thousand
 * tokens: enough of an article to answer a question about it, and small enough
 * that several fetches in one turn still leave room for the conversation.
 */
const DEFAULT_MAX_CHARS = 20_000

/**
 * Ceiling on the characters of markup handed to the extractor.
 *
 * The worker enforces its own deadline, so this is no longer the only thing
 * bounding extraction — but it is what keeps an ordinary page well inside that
 * deadline, so the kill-and-respawn path stays reserved for markup that defeats
 * the extractor's internal gates. It is deliberately independent of `maxBytes`:
 * raising the byte ceiling to admit a large response must not also raise the
 * amount of work that response can buy.
 *
 * One mebibyte is measured, not guessed. Across article markup and the shapes
 * that stress a scanner — unterminated quoted attributes, deeply nested `<div>`,
 * repeated dropped elements, entity soup — a mebibyte of input extracts in
 * roughly 200 ms, some seventy times inside `DEFAULT_TIMEOUT_MS`. It also costs
 * nothing in practice: markup outweighs the prose it carries several times over,
 * so a mebibyte of HTML yields far more than `DEFAULT_MAX_CHARS` of text and the
 * character ceiling, not this one, is what a real page meets first. Input cut
 * here is reported as truncated, so a caller is never told it received a whole
 * page when it did not.
 */
const MAX_EXTRACT_INPUT_CHARS = 1024 * 1024

/**
 * How many redirects are followed before the chain is refused.
 *
 * Every hop costs a request and a slice of the deadline, and a chain longer than
 * this is a loop or a tracking gauntlet rather than a canonical-URL fixup. Five
 * accommodates the http-to-https, apex-to-www, locale and trailing-slash hops
 * that real sites stack up, so the cap is not reached by ordinary pages.
 */
const MAX_REDIRECTS = 5

/** Statuses whose `Location` header names the next hop. */
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

/**
 * Content types this module can turn into text a model can read.
 *
 * Everything here is either markup that the extractor understands or a format
 * whose bytes already are the text. A type outside this set is refused before
 * its body is read: handing a model the UTF-8 decode of a PDF, an archive or a
 * font produces plausible-looking rubbish that it will then reason about. This
 * screens what an origin declares; a body that arrives under one of these types
 * and is not text is caught by `isProbablyText` after the read.
 */
const READABLE_CONTENT_TYPES = new Set([
	"text/html",
	"application/xhtml+xml",
	"text/plain",
	"text/markdown",
	"text/x-markdown",
	"application/json",
	"text/xml",
	"application/xml",
	"text/csv",
])

/** Types routed through the markup extractor rather than the plain-text path. */
const HTML_CONTENT_TYPES = new Set(["text/html", "application/xhtml+xml"])

/**
 * What a response with no `content-type` is treated as.
 *
 * Plenty of servers omit the header entirely, and refusing those would fail on
 * pages a browser renders. Assuming markup is safe only because the bytes are
 * checked as well: the content-type allowlist screens *declared* binaries, and
 * `isProbablyText` screens the undeclared ones that this default would otherwise
 * wave through, so the header is not the only thing standing between a binary
 * body and a model.
 */
const ASSUMED_CONTENT_TYPE = "text/html"

/**
 * Leading bytes that identify a format whose content is not text.
 *
 * A `content-type` is the origin's claim; the bytes are the fact. The claim is
 * missing exactly when it matters most — an object store serving a PDF with no
 * header at all — and it is wrong often enough that a `text/html` label over a
 * PDF is an ordinary occurrence rather than an attack.
 *
 * This is a fast, certain path for the handful of formats a link in prose
 * actually points at, not a census of binary formats: the statistical check is
 * what covers everything else, and it covers these too. Because a match here
 * refuses a page outright, an entry only earns its place if it cannot fire on
 * prose. Most begin with a byte no text document contains. The printable ones are
 * held to more: `%PDF-` carries punctuation no sentence opens with, and `RIFF` is
 * only trusted alongside the container ID four bytes later.
 *
 * A signature is deliberately absent where those two conditions cannot both be
 * met. `GIF89a` is the clear case — it is exactly what a page documenting the
 * format opens by quoting, so matching it would lose that page, while a real GIF
 * is already refused by its NUL bytes and by a replacement ratio of 0.37 or
 * above. Losing a readable page is the worse error, because the statistical check
 * is still there to catch the binary.
 *
 * That is why this table is not `util/image-sniff.ts`'s, despite overlapping it:
 * a match there admits an image and a match here *refuses* a page, so the two
 * want opposite tolerances for a signature that might fire on prose, and this one
 * carries formats — PDF, archives, ELF — that are not images at all. Only
 * {@linkcode matchesByteSignature} is shared, so the matching rules cannot drift
 * while the policies stay separate.
 */
const BINARY_SIGNATURES: ReadonlyArray<ByteSignature & { label: string }> = [
	{ label: "PDF", prefix: [0x25, 0x50, 0x44, 0x46, 0x2d] },
	{ label: "gzip", prefix: [0x1f, 0x8b] },
	{ label: "zip", prefix: [0x50, 0x4b, 0x03, 0x04] },
	{ label: "PNG", prefix: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
	{ label: "JPEG", prefix: [0xff, 0xd8, 0xff] },
	{ label: "ELF", prefix: [0x7f, 0x45, 0x4c, 0x46] },
	// RIFF carries WebP, WAV and AVI; the container ID is what makes it certain.
	{ label: "WebP", prefix: [0x52, 0x49, 0x46, 0x46], at: [8, [0x57, 0x45, 0x42, 0x50]] },
	{ label: "WAVE", prefix: [0x52, 0x49, 0x46, 0x46], at: [8, [0x57, 0x41, 0x56, 0x45]] },
	{ label: "AVI", prefix: [0x52, 0x49, 0x46, 0x46], at: [8, [0x41, 0x56, 0x49, 0x20]] },
]

/**
 * Shortest decoded body the replacement-character ratio is trusted on.
 *
 * On a handful of characters one malformed sequence swamps the proportion, and a
 * short page that mentions U+FFFD, or a truncated multi-byte character at the
 * end of a legitimate body, would read as binary. Below this the signature and
 * NUL checks still apply.
 */
const MIN_TEXT_SAMPLE_CHARS = 64

/**
 * Share of a decoded body that may be replacement characters before it is
 * refused as non-text.
 *
 * Measured rather than chosen. Arbitrary bytes decoded as UTF-8 land at
 * 0.43–0.49 — random data, PDF streams, gzip, zip and image payloads all sit in
 * that band, because most non-ASCII byte pairs are not a valid sequence. Real
 * prose in an undeclared single-byte encoding tops out around 0.27, the worst
 * case being punctuation-heavy windows-1252. This sits between the two with
 * comparable margin either side, so neither a legitimate page nor a binary lands
 * near the line by accident.
 */
const MAX_REPLACEMENT_RATIO = 0.35

/** Why a fetch was refused, in terms a model can act on. */
export type PageFetchErrorKind =
	| "blocked"
	| "not_found"
	| "denied"
	| "rate_limited"
	| "server_error"
	| "too_large"
	| "timeout"
	| "unsupported"
	| "network"

/**
 * A refusal to produce page text, carrying a machine-readable reason.
 *
 * The `kind` exists so a caller can phrase the failure for a model without
 * pattern-matching on prose: `rate_limited` invites a retry, `not_found` invites
 * reporting a dead link, and `blocked` invites not asking again.
 */
export class PageFetchError extends Error {
	constructor(message: string, readonly kind: PageFetchErrorKind) {
		super(message)
		this.name = "PageFetchError"
	}
}

/** A page reduced to bounded, readable text. */
export interface FetchedPage {
	/** The URL that actually served the content, after redirects. */
	finalUrl: string
	/** Document title, when the page carried a usable one. */
	title?: string
	/** Readable text, whitespace collapsed, bounded by `maxChars`. */
	text: string
	/** True when `text` was cut at the limit, so a caller can say so. */
	truncated: boolean
	/** Bare content type, lowercased, no parameters. */
	contentType: string
}

/** Knobs and test seams for {@linkcode fetchPage}. */
export interface FetchPageDeps {
	/** Test seam: stands in for the global `fetch`. */
	fetch?: typeof fetch
	/** The run's signal. Its abort propagates as an abort, not as a failure. */
	signal?: AbortSignal
	/** Wall-clock budget for the network work: every hop and the body read. */
	timeoutMs?: number
	/** Ceiling on bytes read from the response body. */
	maxBytes?: number
	/** Ceiling on characters of text returned. */
	maxChars?: number
	/**
	 * Test seam only: permit loopback so a test can serve from 127.0.0.1.
	 * Relaxes the address classification and nothing else — the HTTPS
	 * requirement, the credential refusal and every response-side check still
	 * apply, so a test cannot accidentally prove something weaker than what
	 * production runs.
	 */
	allowLoopbackForTesting?: boolean
}

/**
 * Is this a URL we are willing to fetch at all?
 *
 * Applied to the original URL and again to every redirect target, because a
 * first hop that passes says nothing about where it points.
 *
 * HTTPS is required and plain HTTP is refused. The honest reasoning: the
 * hostname gate classifies the *literal*, so neither scheme defends against a
 * public name that resolves to a private address — DNS rebinding is out of
 * scope for both. What TLS adds is authentication of the name. Over HTTP,
 * anything that can answer for a hostname on the wire — a resolver the operator
 * does not control, a machine on the same segment, a captive portal — becomes
 * the destination, so reaching an internal service costs an attacker nothing
 * beyond a name that points at it. Over HTTPS the endpoint must present a valid
 * certificate for that name, so the attacker has to control the real domain.
 * HTTP also opens protocol confusion against non-HTTP ports on the local
 * network, which a TLS handshake cannot survive.
 */
export function isFetchableUrl(raw: string, allowLoopback = false): boolean {
	let url: URL
	try {
		url = new URL(raw)
	} catch {
		return false
	}
	if (url.protocol !== "https:") return false
	// Credentials in the URL are refused rather than dropped. `user:pass@host` is
	// how a hostile link smuggles the part a reader skims past, and sending them
	// would replay whatever the page chose against the origin.
	if (url.username || url.password) return false
	if (isPubliclyRoutableHostname(url.hostname)) return true
	return allowLoopback && classifyHostname(url.hostname) === "loopback"
}

/** Map a non-ok status onto the vocabulary a model can act on. */
function statusKind(status: number): PageFetchErrorKind {
	if (status === 404 || status === 410) return "not_found"
	if (status === 401 || status === 403 || status === 451) return "denied"
	if (status === 429) return "rate_limited"
	// A status this module has no specific reading for still has to be one of the
	// listed kinds, and the server-versus-caller split is the useful distinction:
	// 5xx may succeed on a retry, 4xx will not.
	return status >= 500 ? "server_error" : "denied"
}

/** The bare type from a `content-type` header value, lowercased. */
function bareContentType(header: string | null): string {
	return (header ?? "").split(";", 1)[0].trim().toLowerCase()
}

/** Does the body open with the signature of a format that is not text? */
function binarySignature(bytes: Uint8Array): string | undefined {
	for (const signature of BINARY_SIGNATURES) {
		if (matchesByteSignature(bytes, signature)) return signature.label
	}
	return undefined
}

/**
 * Is this decoded body plausibly a text document?
 *
 * The decision is made on the decoded string rather than on the raw bytes, and
 * the order is what makes legitimately non-UTF-8 text safe. `decodeTextResponse`
 * has already honoured a BOM, the header's `charset`, or a `<meta charset>`, so a
 * GBK, Shift_JIS or Latin-1 page that says which encoding it is arrives here as
 * ordinary characters with no replacement characters in it at all — measured at
 * exactly zero for every declared legacy encoding tried. A strict UTF-8 decode of
 * those same raw bytes would fail, so testing the bytes would reject precisely
 * the pages the charset handling exists to rescue.
 *
 * What is left after that decode is either text or it is not, and two properties
 * separate them. A NUL appears in no text document in any encoding, while it is
 * unavoidable in a compiled object, a compressed stream or a UTF-16 body nobody
 * declared. And a body of arbitrary bytes decodes to a high proportion of U+FFFD,
 * because most non-ASCII byte pairs are not a valid UTF-8 sequence, whereas prose
 * — even prose whose encoding was never declared — stays well below that.
 *
 * The consequence of getting this wrong in the permissive direction is not a
 * crash: it is thousands of characters of plausible-looking rubbish in a model's
 * context, which it will summarise as though the page had said it, with nothing
 * in the output to tell the reader the page said something else.
 */
function isProbablyText(bytes: Uint8Array, text: string): boolean {
	if (binarySignature(bytes) !== undefined) return false
	let replacements = 0
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i)
		if (code === 0) return false
		if (code === 0xfffd) replacements++
	}
	if (text.length < MIN_TEXT_SAMPLE_CHARS) return true
	return replacements / text.length <= MAX_REPLACEMENT_RATIO
}

/**
 * Reduce a decoded body to bounded text, refusing to spend unbounded time on it.
 *
 * The input is cut to `MAX_EXTRACT_INPUT_CHARS` before either extractor is
 * entered. For the HTML path that cut is no longer the only bound — the worker
 * enforces a deadline too — but it is kept because bounding the input is what
 * keeps the ordinary page on the fast path and reserves the kill-and-respawn
 * machinery for genuinely hostile markup. A cut is reported as truncation so the
 * caller never presents a partial page as a whole one.
 *
 * An extraction that fails is not fatal: the page is refused as unsupported,
 * which is a kind the caller already phrases for a model. Falling back to the
 * inline text path instead would hand the model a page of navigation furniture
 * and no signal that the article was missed.
 */
async function extractBounded(
	text: string,
	contentType: string,
	maxChars: number,
	url: string,
): Promise<{ title?: string; text: string; truncated: boolean }> {
	const overLimit = text.length > MAX_EXTRACT_INPUT_CHARS
	const source = overLimit ? text.slice(0, MAX_EXTRACT_INPUT_CHARS) : text
	if (!HTML_CONTENT_TYPES.has(contentType)) {
		// No markup to score and no tags to walk: a JSON or Markdown body means what
		// it says. This stays inline because it is a linear pass with nothing in it
		// that a deadline would need to interrupt.
		const page = extractPlainText(source, maxChars)
		return { title: page.title, text: page.text, truncated: page.truncated || overLimit }
	}
	try {
		const page = await extractInWorker(source, maxChars, url)
		return { title: page.title, text: page.text, truncated: page.truncated || overLimit }
	} catch (error) {
		if (!(error instanceof ExtractFailedError)) throw error
		throw new PageFetchError(`could not read ${url}: ${error.message}`, "unsupported")
	}
}

/**
 * Rethrow the caller's abort reason when the run has ended.
 *
 * The distinction between "the run was cancelled" and "the fetch failed" decides
 * whether a model sees a tool failure it will try to work around, and it is made
 * by asking the signal rather than by inspecting the error: a stubbed or
 * third-party fetch may reject with anything at all when aborted, and only the
 * signal knows the truth. The reason travels on untouched so the caller's own
 * cancellation plumbing recognises it.
 */
function throwIfCallerAborted(signal: AbortSignal | undefined): void {
	if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError")
}

/**
 * Issue one hop under the shared deadline.
 *
 * The per-hop controller is what lets the deadline cut a stalled connect without
 * touching the caller's signal, which belongs to the whole run and may cover
 * further work. Its listener is removed in `finally` because a run signal
 * outlives this function and would otherwise accumulate one listener per hop.
 */
async function fetchHop(
	fetchImpl: typeof fetch,
	url: string,
	remainingMs: number,
	signal: AbortSignal | undefined,
): Promise<Response> {
	const hop = new AbortController()
	const onAbort = () => hop.abort(signal?.reason)
	if (signal) {
		if (signal.aborted) onAbort()
		else signal.addEventListener("abort", onAbort, { once: true })
	}
	const expiry = new PageFetchError(`fetching ${url} timed out`, "timeout")
	const timer = setTimeout(() => hop.abort(expiry), remainingMs)
	try {
		// A caller that has already stopped must not produce a request at all.
		// Relying on the callee to honour an aborted signal would let a stubbed or
		// third-party fetch spend a real request for a run the reader cancelled.
		if (hop.signal.aborted) throw hop.signal.reason
		return await fetchImpl(url, { redirect: "manual", signal: hop.signal })
	} catch (error) {
		// The caller's abort outranks everything: the run ending is not a failure of
		// this tool, so the original reason travels on untouched.
		throwIfCallerAborted(signal)
		if (hop.signal.aborted && hop.signal.reason === expiry) throw expiry
		if (error instanceof PageFetchError) throw error
		throw new PageFetchError(
			`could not reach ${url}: ${error instanceof Error ? error.message : String(error)}`,
			"network",
		)
	} finally {
		clearTimeout(timer)
		signal?.removeEventListener("abort", onAbort)
	}
}

/**
 * Resolve a redirect target against the hop that issued it.
 *
 * A refused target is an error rather than a quiet stop at the previous hop,
 * and the message names the URL: that is the one thing a model can usefully
 * report to the reader, who may recognise why a link they trusted points where
 * it does. Returning the previous hop's body instead would silently answer a
 * question about a different page.
 */
function resolveRedirect(location: string, from: string, allowLoopback: boolean): string {
	let next: URL
	try {
		next = new URL(location, from)
	} catch {
		throw new PageFetchError(`redirect from ${from} names an invalid location`, "blocked")
	}
	if (!isFetchableUrl(next.href, allowLoopback)) {
		throw new PageFetchError(`refused to follow redirect to ${next.href}`, "blocked")
	}
	return next.href
}

/**
 * Fetch a URL and return its readable text.
 *
 * Redirects are followed manually so the gate sees every hop before its request
 * is issued: `redirect: "follow"` would let a public first hop bounce the
 * gateway to `http://`, to loopback or to the metadata endpoint with nothing in
 * the path to notice.
 *
 * `timeoutMs` bounds the network work — every hop and the body read. It does not
 * cover extraction, which has its own enforced deadline in the worker that runs
 * it; see `extract-host.ts`.
 *
 * Throws only {@linkcode PageFetchError}, or the caller's abort reason when
 * `deps.signal` fires.
 */
export async function fetchPage(rawUrl: string, deps: FetchPageDeps = {}): Promise<FetchedPage> {
	const fetchImpl = deps.fetch ?? globalThis.fetch
	const maxBytes = deps.maxBytes ?? DEFAULT_MAX_BYTES
	const maxChars = deps.maxChars ?? DEFAULT_MAX_CHARS
	const allowLoopback = deps.allowLoopbackForTesting === true
	// One deadline for all of the network work, captured before the first gate
	// check. Per-hop timeouts would multiply: five slow hops each inside their own
	// budget hold the model's turn for five times as long as the caller allowed.
	// Extraction sits outside it, under its own deadline in the worker.
	const deadline = Date.now() + (deps.timeoutMs ?? DEFAULT_TIMEOUT_MS)
	let current = rawUrl
	// Every URL already requested. A chain that returns to one of them cannot
	// terminate anywhere new, so continuing spends the rest of the hop budget —
	// six requests against an origin — to reach the same refusal the first repeat
	// already proves. The hop cap still stands behind this for a chain that never
	// repeats a URL but never arrives either.
	const visited = new Set<string>()

	for (let redirects = 0;; redirects++) {
		throwIfCallerAborted(deps.signal)
		if (!isFetchableUrl(current, allowLoopback)) {
			throw new PageFetchError(`refused to fetch ${current}`, "blocked")
		}
		visited.add(current)
		const remaining = deadline - Date.now()
		if (remaining <= 0) throw new PageFetchError(`fetching ${current} timed out`, "timeout")
		const res = await fetchHop(fetchImpl, current, remaining, deps.signal)

		if (REDIRECT_STATUSES.has(res.status)) {
			// Drained before anything else can throw. A redirect body is usually a
			// courtesy paragraph nobody reads, and leaving it unread holds the
			// connection open on exactly the path a redirect loop repeats.
			await drain(res)
			const location = res.headers.get("location")
			if (!location) {
				throw new PageFetchError(
					`${current} returned HTTP ${res.status} with no location`,
					"server_error",
				)
			}
			if (redirects >= MAX_REDIRECTS) {
				throw new PageFetchError(`${rawUrl} redirected more than ${MAX_REDIRECTS} times`, "blocked")
			}
			const next = resolveRedirect(location, current, allowLoopback)
			if (visited.has(next)) {
				// The URL is named because it is the one thing a reader may recognise:
				// a link that loops is usually a site's own misconfiguration.
				throw new PageFetchError(`redirect from ${current} loops back to ${next}`, "blocked")
			}
			current = next
			continue
		}

		if (!res.ok) {
			await drain(res)
			throw new PageFetchError(`${current} returned HTTP ${res.status}`, statusKind(res.status))
		}

		const header = res.headers.get("content-type")
		const declared = bareContentType(header)
		const contentType = declared || ASSUMED_CONTENT_TYPE
		if (!READABLE_CONTENT_TYPES.has(contentType)) {
			// Refused before the body is read, so a link to a video or an installer
			// costs one set of headers rather than the whole download.
			await drain(res)
			throw new PageFetchError(
				`${current} is ${contentType}, which cannot be read as text`,
				"unsupported",
			)
		}

		const bodyRemaining = deadline - Date.now()
		if (bodyRemaining <= 0) {
			await drain(res)
			throw new PageFetchError(`fetching ${current} timed out`, "timeout")
		}
		let bytes: Uint8Array
		try {
			bytes = await readResponseBody(res, maxBytes, bodyRemaining, deps.signal)
		} catch (error) {
			throwIfCallerAborted(deps.signal)
			if (error instanceof BodyTooLargeError) {
				throw new PageFetchError(`${current} is larger than ${maxBytes} bytes`, "too_large")
			}
			if (error instanceof BodyReadTimeoutError) {
				throw new PageFetchError(`reading ${current} timed out`, "timeout")
			}
			throw new PageFetchError(
				`could not read ${current}: ${error instanceof Error ? error.message : String(error)}`,
				"network",
			)
		}

		// The raw header goes to the decoder, not the bare type: its `charset`
		// parameter is what keeps a GBK or Shift_JIS page from arriving as mojibake
		// the model would summarise as though it were content.
		const text = decodeTextResponse(bytes, header)
		// Checked before extraction, so a binary costs neither the extractor's time
		// nor a place in the model's context. The allowlist above screened what the
		// origin declared; this screens what it actually sent.
		if (!isProbablyText(bytes, text)) {
			throw new PageFetchError(
				`${current} did not carry a text body and cannot be read`,
				"unsupported",
			)
		}
		const page = await extractBounded(text, contentType, maxChars, current)
		if (page.text.trim().length === 0) {
			// A model handed an empty string does not report an empty page; it fills
			// the gap with what the URL suggested the page said. Failing here makes
			// the absence of content visible to the caller instead.
			throw new PageFetchError(`${current} carried no readable text`, "unsupported")
		}
		return {
			finalUrl: current,
			title: page.title,
			text: page.text,
			truncated: page.truncated,
			contentType,
		}
	}
}
