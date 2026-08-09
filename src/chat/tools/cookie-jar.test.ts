/**
 * What these hold in place is the jar's bounds and its precedence rule.
 *
 * The jar is process-wide mutable state reached by every search, so the cases
 * worth pinning are the ones where it could grow without limit, where it could
 * emit a header the host cannot parse, and where a stale operator-pasted value
 * could win over a cookie the host just issued. The happy path is here to keep
 * those honest.
 */
import { assert, assertEquals } from "@std/assert"

import {
	cookieHeader,
	cookieJarSizeForTesting,
	mergeSetCookie,
	resetCookieJarForTesting,
} from "./cookie-jar.ts"

/** Build a Headers carrying several `Set-Cookie` lines, which legitimately repeat. */
function setCookies(...lines: string[]): Headers {
	const headers = new Headers()
	for (const line of lines) headers.append("set-cookie", line)
	return headers
}

/** Parse a rendered `Cookie` header back into a map, for order-free assertions. */
function parse(header: string | undefined): Map<string, string> {
	const out = new Map<string, string>()
	for (const part of (header ?? "").split(";")) {
		const trimmed = part.trim()
		if (!trimmed) continue
		const eq = trimmed.indexOf("=")
		out.set(trimmed.slice(0, eq), trimmed.slice(eq + 1))
	}
	return out
}

Deno.test("an empty jar and no seed send no header at all", () => {
	resetCookieJarForTesting()
	// Undefined rather than "": the caller omits the header entirely, because a
	// request with an empty `Cookie` is not the same request as one without it.
	assertEquals(cookieHeader(), undefined)
	assertEquals(cookieHeader("   "), undefined)
})

Deno.test("cookies are absorbed with their attributes stripped", () => {
	resetCookieJarForTesting()
	mergeSetCookie(setCookies(
		"MUID=abc123; Domain=.bing.com; Path=/; Expires=Wed, 09 Aug 2028 00:00:00 GMT; Secure",
		"SRCHD=AF=QBRE; Path=/; HttpOnly",
	))
	const sent = parse(cookieHeader())
	assertEquals(sent.get("MUID"), "abc123")
	assertEquals(sent.get("SRCHD"), "AF=QBRE")
	// `SRCHD=AF=QBRE` splits on the FIRST `=` only; a value containing `=` is
	// ordinary and must survive intact.
	assertEquals(sent.size, 2)
	const header = cookieHeader() ?? ""
	assert(!header.includes("Domain"), `attributes leaked into the header: ${header}`)
	assert(!header.includes("Expires"), `attributes leaked into the header: ${header}`)
	assert(!header.includes("Secure"), `attributes leaked into the header: ${header}`)
})

Deno.test("a re-set cookie replaces the old value rather than duplicating it", () => {
	resetCookieJarForTesting()
	mergeSetCookie(setCookies("SID=first"))
	mergeSetCookie(setCookies("SID=second"))
	assertEquals(cookieJarSizeForTesting(), 1)
	assertEquals(parse(cookieHeader()).get("SID"), "second")
})

Deno.test("a cookie the host clears is dropped, not sent back empty", () => {
	resetCookieJarForTesting()
	mergeSetCookie(setCookies("SID=value"))
	// This is how a host expires a cookie. Storing it would send `SID=` forever.
	mergeSetCookie(setCookies("SID=; Expires=Thu, 01 Jan 1970 00:00:00 GMT"))
	assertEquals(cookieJarSizeForTesting(), 0)
	assertEquals(cookieHeader(), undefined)
})

Deno.test("a cookie the host just issued wins over the operator's pasted seed", () => {
	resetCookieJarForTesting()
	// The seed is what an operator copied out of a browser at some point; the jar
	// value arrived moments ago. The fresher one has to win, or a seed that has since
	// expired would be resent for the life of the process.
	mergeSetCookie(setCookies("MUID=fresh-from-host"))
	const sent = parse(cookieHeader("MUID=stale-from-operator; EXTRA=kept"))
	assertEquals(sent.get("MUID"), "fresh-from-host")
	// A seed-only name the host never set still travels: that is the point of a seed.
	assertEquals(sent.get("EXTRA"), "kept")
})

Deno.test("an unusable pair in the seed is skipped without discarding the rest", () => {
	resetCookieJarForTesting()
	// Operator input arrives pasted, so a stray fragment is likely. It must not be
	// the reason a search sends no cookies at all.
	const sent = parse(cookieHeader("GOOD=1; novalue; =noname; ALSOGOOD=2"))
	assertEquals(sent.get("GOOD"), "1")
	assertEquals(sent.get("ALSOGOOD"), "2")
	assertEquals(sent.size, 2)
})

Deno.test("a value that could not be sent back verbatim is refused", () => {
	resetCookieJarForTesting()
	// `Headers` itself rejects CR/LF, so a real response cannot carry them here; the
	// guard in the jar covers the seed path and any non-`Headers` caller. What a
	// response CAN carry is a value with interior whitespace or a `;`, both of which
	// would be re-parsed differently by the host than either side intended.
	mergeSetCookie(setCookies("SPACED=has space"))
	mergeSetCookie(setCookies('QUOTED=has"quote'))
	mergeSetCookie(setCookies("FINE=ok"))
	const sent = parse(cookieHeader())
	assertEquals(sent.get("FINE"), "ok")
	assertEquals(sent.has("SPACED"), false)
	assertEquals(sent.has("QUOTED"), false)
})

Deno.test("a seed value carrying CR/LF cannot inject a header", () => {
	resetCookieJarForTesting()
	// The seed is pasted by an operator and never passes through `Headers`, so this
	// is the path where injection is actually reachable.
	const sent = parse(cookieHeader("EVIL=a\r\nX-Injected: yes; GOOD=1"))
	assertEquals(sent.get("GOOD"), "1")
	assertEquals(sent.has("EVIL"), false)
	const header = cookieHeader("EVIL=a\r\nX-Injected: yes; GOOD=1") ?? ""
	assertEquals(header.includes("\r"), false)
	assertEquals(header.includes("\n"), false)
})

Deno.test("a cookie name that is not a token is refused", () => {
	resetCookieJarForTesting()
	mergeSetCookie(setCookies("bad name=1", "bad;name=2", "good_name=3"))
	const sent = parse(cookieHeader())
	assertEquals(sent.get("good_name"), "3")
	assertEquals(sent.size, 1)
})

Deno.test("the jar evicts oldest first rather than growing without limit", () => {
	resetCookieJarForTesting()
	// A `Set-Cookie` list is attacker-influenced whenever the host is, and this is
	// process-lifetime state: without a bound it is a memory-growth channel.
	for (let i = 0; i < 200; i++) mergeSetCookie(setCookies(`C${i}=v${i}`))
	assert(
		cookieJarSizeForTesting() <= 40,
		`jar grew past its cap: ${cookieJarSizeForTesting()}`,
	)
	const sent = parse(cookieHeader())
	// The newest survive, the earliest are gone.
	assertEquals(sent.get("C199"), "v199")
	assertEquals(sent.has("C0"), false)
})

Deno.test("one oversized cookie cannot consume the whole budget", () => {
	resetCookieJarForTesting()
	mergeSetCookie(setCookies(`HUGE=${"x".repeat(5_000)}`))
	mergeSetCookie(setCookies("SMALL=kept"))
	const sent = parse(cookieHeader())
	// The oversized one is refused outright, so the useful one is unaffected.
	assertEquals(sent.has("HUGE"), false)
	assertEquals(sent.get("SMALL"), "kept")
})

Deno.test("the rendered header stays inside its byte ceiling", () => {
	resetCookieJarForTesting()
	// Each is individually acceptable; together they would exceed the header bound.
	for (let i = 0; i < 30; i++) mergeSetCookie(setCookies(`C${i}=${"y".repeat(900)}`))
	const header = cookieHeader() ?? ""
	assert(header.length <= 8 * 1024, `header exceeded its ceiling: ${header.length}`)
	// Truncation must never be how the bound is met: every pair rendered is whole.
	for (const part of header.split(";")) {
		const trimmed = part.trim()
		if (!trimmed) continue
		assert(/^[^=]+=y*$/.test(trimmed), `a cookie was cut mid-value: ${trimmed.slice(0, 40)}`)
	}
})

Deno.test("an oversized seed is bounded when rendered", () => {
	resetCookieJarForTesting()
	// A caller could hold a value stored before the settings length check existed.
	const seed = Array.from({ length: 40 }, (_, i) => `S${i}=${"z".repeat(900)}`).join("; ")
	const header = cookieHeader(seed) ?? ""
	assert(header.length <= 8 * 1024, `seed was not bounded: ${header.length}`)
})

Deno.test("reset empties the jar so one test cannot inherit another's cookies", () => {
	resetCookieJarForTesting()
	mergeSetCookie(setCookies("SID=value"))
	assertEquals(cookieJarSizeForTesting(), 1)
	resetCookieJarForTesting()
	assertEquals(cookieJarSizeForTesting(), 0)
	assertEquals(cookieHeader(), undefined)
})
