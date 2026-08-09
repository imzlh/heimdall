/**
 * A tiny cookie jar for the scraped search backend, and nothing else.
 *
 * ## Why this exists
 *
 * The scraped backend sends no credential, so for a long time it sent no cookies
 * either. Measured against `cn.bing.com`, a request with no cookie at all is
 * occasionally answered by a page that ignores the query outright — a search for
 * how to make coffee came back as an airline's home page. Carrying the cookies
 * the search host itself hands out removes that floor: the same query then
 * returns a results page every time.
 *
 * ## What it does NOT fix
 *
 * It does not make the scraped results good. `cn.bing.com` honours roughly the
 * first term of a query and discards the rest — `make coffee` returns pages about
 * the `make` build tool, while `coffee make` returns pages about coffee — and that
 * behaviour is identical with no cookies, with a full set copied out of a real
 * browser, and with a forged set. It is also identical through a different HTTP
 * stack entirely, and identical in Bing's own `format=rss` feed, which involves no
 * HTML parsing at all. So cookies are a floor, not a fix, and anyone reaching for
 * this module to explain a bad result is looking in the wrong place.
 *
 * ## Deliberately not a cookie implementation
 *
 * Only `name=value` is kept. `Domain`, `Path`, `Expires`, `Max-Age`, `Secure` and
 * `SameSite` are parsed off and dropped, because this jar serves exactly one host
 * family and honouring those attributes would mean owning a cookie policy — scope
 * matching, expiry sweeps, secure-channel rules — that nothing here needs and that
 * would then have to be kept correct. A jar this small is auditable in one read;
 * a partial cookie policy is a source of subtle bugs.
 *
 * The consequence is accepted rather than hidden: an expired cookie is resent
 * until the host replaces it, and a host-scoped cookie is sent to every host this
 * jar is used for. Both are fine for one search backend and would not be fine for
 * a general-purpose fetcher, which is why this module is not exported for one.
 *
 * ## Process-wide, deliberately
 *
 * The jar is module state, so every search in the process shares it. That is the
 * point: the value of a jar is that a cookie minted on one request is present on
 * the next, and a per-request jar would be permanently cold. It is bounded in both
 * directions (see {@linkcode MAX_JAR_COOKIES} and {@linkcode MAX_JAR_BYTES}) so a
 * hostile or broken response cannot grow it without limit.
 */

/**
 * Most cookies retained.
 *
 * A search host sets on the order of a dozen. Well above that, and far below the
 * point where a response could use this as a memory-growth channel: a `Set-Cookie`
 * list is attacker-influenced whenever the host is, and this is process-lifetime
 * state rather than per-request.
 */
const MAX_JAR_COOKIES = 40

/**
 * Ceiling on the rendered header, in bytes.
 *
 * Real jars for this host sit near a kilobyte. Past this the oldest entries are
 * dropped rather than the header truncated, because a cut `Cookie` header is not a
 * shorter valid header — it ends mid-value and the host reads a different value
 * than either side intended.
 */
const MAX_JAR_BYTES = 8 * 1024

/**
 * Longest single cookie value retained.
 *
 * One oversized cookie must not be able to consume the whole byte budget and evict
 * every useful one.
 */
const MAX_COOKIE_VALUE_CHARS = 4 * 1024

/**
 * The jar. Insertion-ordered, which is what makes eviction "oldest first":
 * a `Map` preserves insertion order, and a re-set deletes before inserting so a
 * refreshed cookie counts as new.
 */
const jar = new Map<string, string>()

/**
 * Whether a cookie name is one this jar will carry.
 *
 * Per RFC 6265 a name is a token: no separators, no control characters, no
 * whitespace. Rejecting rather than sanitising, because a name that needed
 * cleaning up is not the name the host set, and sending a guess at it is worse
 * than sending nothing.
 */
function isValidCookieName(name: string): boolean {
	return name.length > 0 && /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)
}

/**
 * Whether a cookie value can be sent back verbatim.
 *
 * A value carrying `;`, a control character, or a newline would either be
 * truncated by the next parser or — for CR/LF — split the request header. That is
 * a header-injection shape, so it is refused outright rather than escaped.
 *
 * Written as an explicit scan rather than a regex: the characters being excluded
 * ARE control characters, so a character-class spelling of this is exactly what
 * `no-control-regex` exists to flag, and silencing that rule here would suppress
 * it for any future edit to the same expression.
 */
function isValidCookieValue(value: string): boolean {
	if (value.length > MAX_COOKIE_VALUE_CHARS) return false
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i)
		// Everything up to and including the space, plus DEL: RFC 6265's cookie-octet
		// excludes controls and whitespace, and a space is what a naive parser splits
		// on. CR and LF fall in this range, which is the injection case.
		if (code <= 0x20 || code === 0x7f) return false
		// `;` terminates a pair, `,` separates them in some parsers, `"` requotes a
		// value, and `\` escapes within one. None can survive a round trip intact.
		if (code === 0x3b || code === 0x2c || code === 0x22 || code === 0x5c) return false
	}
	return true
}

/** Split one `Set-Cookie` line into a validated `name=value`, or nothing. */
function parseSetCookie(line: string): { name: string; value: string } | undefined {
	// Everything after the first `;` is attributes, which this jar drops on
	// purpose — see the module comment.
	const pair = line.split(";", 1)[0] ?? ""
	const eq = pair.indexOf("=")
	if (eq <= 0) return undefined
	const name = pair.slice(0, eq).trim()
	// Quotes around a value are a legal wrapper rather than part of it; a host that
	// sets `a="b"` expects `a="b"` back, so the value is kept exactly as sent and
	// only checked for characters that would break the header.
	const value = pair.slice(eq + 1).trim()
	if (!isValidCookieName(name) || !isValidCookieValue(value)) return undefined
	return { name, value }
}

/** Drop oldest entries until both bounds hold. */
function enforceBounds(): void {
	while (jar.size > MAX_JAR_COOKIES) {
		const oldest = jar.keys().next()
		if (oldest.done) break
		jar.delete(oldest.value)
	}
	// Measured on the rendered header, because that is the thing with the limit.
	while (jar.size > 1 && renderedBytes() > MAX_JAR_BYTES) {
		const oldest = jar.keys().next()
		if (oldest.done) break
		jar.delete(oldest.value)
	}
}

function renderedBytes(): number {
	let bytes = 0
	for (const [name, value] of jar) {
		// `name=value; ` — the two-character separator is counted for every entry but
		// the first, and counting it for all of them only makes the bound stricter.
		bytes += name.length + value.length + 3
	}
	return bytes
}

/**
 * Absorb every `Set-Cookie` on a response.
 *
 * Called for redirect hops as well as the final response: a search host issues its
 * identity cookies on the very first hop, which is a 302, so a jar that only read
 * the last response would stay empty exactly when it matters.
 *
 * A re-set cookie is deleted before being inserted so it counts as the newest
 * entry for eviction, matching the intuition that a value the host just refreshed
 * is the one worth keeping.
 */
export function mergeSetCookie(headers: Headers): void {
	// `getSetCookie` is the only correct reader here: `Set-Cookie` is the one header
	// that legitimately repeats, and `headers.get` would join them with a comma into
	// a single unparseable string.
	for (const line of headers.getSetCookie()) {
		const parsed = parseSetCookie(line)
		if (!parsed) continue
		// A host clearing a cookie sends an empty value; honour that as a removal
		// rather than storing an empty one and sending it back.
		if (parsed.value === "") {
			jar.delete(parsed.name)
			continue
		}
		jar.delete(parsed.name)
		jar.set(parsed.name, parsed.value)
	}
	enforceBounds()
}

/**
 * Render the `Cookie` header, or undefined when there is nothing to send.
 *
 * `seed` is the operator-supplied starting value. It is the base, and anything the
 * jar holds under the same name wins: a cookie the host set moments ago is fresher
 * than a string pasted out of a browser some time ago, and the pasted one is the
 * likelier of the two to have expired.
 *
 * Undefined rather than an empty string for "nothing", so a caller sends no header
 * at all instead of an empty one.
 */
export function cookieHeader(seed?: string): string | undefined {
	const merged = new Map<string, string>()
	if (typeof seed === "string" && seed.trim() !== "") {
		for (const part of seed.split(";")) {
			const parsed = parseSetCookie(part)
			// A seed is operator input, so an unusable pair is skipped rather than
			// failing the search: a stray fragment in a pasted line must not be the
			// reason a query returns nothing.
			if (parsed && parsed.value !== "") merged.set(parsed.name, parsed.value)
		}
	}
	for (const [name, value] of jar) merged.set(name, value)
	if (merged.size === 0) return undefined

	// The seed is bounded here rather than trusted: a caller could hold a value that
	// predates the store's own length check, and an oversized header would be
	// rejected by the host rather than by us.
	const parts: string[] = []
	let bytes = 0
	for (const [name, value] of merged) {
		const size = name.length + value.length + 3
		if (bytes + size > MAX_JAR_BYTES) break
		parts.push(`${name}=${value}`)
		bytes += size
	}
	return parts.length > 0 ? parts.join("; ") : undefined
}

/** Empty the jar. For tests, which must not inherit another test's cookies. */
export function resetCookieJarForTesting(): void {
	jar.clear()
}

/** Current jar size. For tests asserting eviction, and for nothing else. */
export function cookieJarSizeForTesting(): number {
	return jar.size
}
