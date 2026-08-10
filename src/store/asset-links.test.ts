import { assert, assertEquals, assertStringIncludes } from "@std/assert"
import {
	ASSET_LINK_TTL_MS,
	publicAssetUrl,
	resetAssetLinkKeyForTesting,
	signedAssetPath,
	verifyAssetLink,
} from "./asset-links.ts"

function parse(path: string): { id: string; exp: string | null; sig: string | null } {
	const url = new URL(path, "http://x")
	return {
		id: url.pathname.split("/").at(-1)!,
		exp: url.searchParams.get("exp"),
		sig: url.searchParams.get("sig"),
	}
}

Deno.test("a freshly minted link verifies", async () => {
	const { id, exp, sig } = parse(await signedAssetPath("asset_abc"))
	assertEquals(id, "asset_abc")
	assert(await verifyAssetLink("asset_abc", exp, sig))
})

Deno.test("a link stops working once it expires", async () => {
	const now = Date.now()
	const { exp, sig } = parse(await signedAssetPath("asset_abc", now))
	// One millisecond past the stated expiry is already too late: the whole point of
	// handing a third party a link is that it dies on its own.
	assert(!await verifyAssetLink("asset_abc", exp, sig, now + ASSET_LINK_TTL_MS + 1))
	assert(await verifyAssetLink("asset_abc", exp, sig, now + ASSET_LINK_TTL_MS - 1))
})

Deno.test("one asset's link does not verify for another", async () => {
	const { exp, sig } = parse(await signedAssetPath("asset_abc"))
	assert(!await verifyAssetLink("asset_xyz", exp, sig))
})

Deno.test("the id/expiry separator stops a boundary collision", async () => {
	// Without the newline in the signed payload, ("a1", 23) and ("a", 123) would
	// sign identical bytes and one asset's link would verify for the other.
	const now = 1_000_000
	const a = parse(await signedAssetPath("a1", now))
	const b = parse(await signedAssetPath("a", now))
	assert(!await verifyAssetLink("a", a.exp, a.sig, now + 1))
	assert(!await verifyAssetLink("a1", b.exp, b.sig, now + 1))
})

Deno.test("a tampered expiry invalidates the signature", async () => {
	const now = Date.now()
	const { exp, sig } = parse(await signedAssetPath("asset_abc", now))
	// Extending the deadline by editing the query string must not work, or the TTL
	// is decoration rather than a limit.
	const extended = String(Number(exp) + 60_000)
	assert(!await verifyAssetLink("asset_abc", extended, sig, now))
})

Deno.test("a missing signature or expiry is refused outright", async () => {
	const { exp, sig } = parse(await signedAssetPath("asset_abc"))
	assert(!await verifyAssetLink("asset_abc", null, sig))
	assert(!await verifyAssetLink("asset_abc", exp, null))
	assert(!await verifyAssetLink("asset_abc", null, null))
})

Deno.test("a non-numeric expiry is refused rather than coerced", async () => {
	const { sig } = parse(await signedAssetPath("asset_abc"))
	for (const bad of ["", "abc", "NaN", "Infinity", "1e999", "12.5"]) {
		assert(!await verifyAssetLink("asset_abc", bad, sig), `${bad} must not verify`)
	}
})

Deno.test("the signature survives a URL without escaping", async () => {
	// base64url, unpadded: a `+`, `/`, or `=` would be mangled or need escaping in a
	// query string, and an upstream that normalizes the URL would break the link.
	for (let i = 0; i < 20; i++) {
		const { sig } = parse(await signedAssetPath(`asset_${i}`))
		assert(sig)
		assertEquals(sig, encodeURIComponent(sig))
	}
})

Deno.test("a restart invalidates outstanding links", async () => {
	const { exp, sig } = parse(await signedAssetPath("asset_abc"))
	resetAssetLinkKeyForTesting()
	// Correct for something whose lifetime is minutes: a run that was mid-flight is
	// already over, and nothing should still be fetching its images.
	assert(!await verifyAssetLink("asset_abc", exp, sig))
})

Deno.test("the minted path points at the real asset route", async () => {
	assertStringIncludes(await signedAssetPath("asset_abc"), "/api/chat/assets/asset_abc?")
})

Deno.test("no public base URL means no public link", async () => {
	// The ordinary case: most deployments are reachable only from the machine they
	// run on, and the caller inlines bytes as it always did.
	assertEquals(await publicAssetUrl("asset_abc", undefined), undefined)
	assertEquals(await publicAssetUrl("asset_abc", ""), undefined)
	assertEquals(await publicAssetUrl("asset_abc", "   "), undefined)
})

Deno.test("a configured base URL yields an absolute signed link", async () => {
	const url = await publicAssetUrl("asset_abc", "https://gw.example.com")
	assert(url)
	const parsed = new URL(url)
	assertEquals(parsed.origin, "https://gw.example.com")
	assertEquals(parsed.pathname, "/api/chat/assets/asset_abc")
	assert(
		await verifyAssetLink(
			"asset_abc",
			parsed.searchParams.get("exp"),
			parsed.searchParams.get("sig"),
		),
		"a link built for an upstream must verify at the route that serves it",
	)
})

Deno.test("a base URL's own path is discarded rather than prefixed", async () => {
	// The asset route is absolute on the gateway. Prefixing a base path would produce
	// `/gateway/api/chat/assets/...`, which nothing serves unless a reverse proxy
	// happens to — and that is not knowable from here.
	const url = await publicAssetUrl("asset_abc", "https://gw.example.com/gateway/")
	assert(url)
	assertEquals(new URL(url).pathname, "/api/chat/assets/asset_abc")
})

Deno.test("an unusable base URL falls back rather than emitting something malformed", async () => {
	// Validated when saved, but a record can be written by an older build or edited
	// out of band — and this value is about to be handed to a third party.
	for (const bad of ["not a url", "ftp://h/x", "file:///etc/passwd", "//h/x", "/relative"]) {
		assertEquals(
			await publicAssetUrl("asset_abc", bad),
			undefined,
			`${bad} must not produce a link`,
		)
	}
})

Deno.test("credentials in a base URL are refused", async () => {
	// A link handed to an upstream is logged by their proxy and kept in their request
	// history; embedded credentials would go with it.
	assertEquals(await publicAssetUrl("asset_abc", "https://user:pw@gw.example.com"), undefined)
})

Deno.test("http is allowed, for a gateway behind a terminating proxy", async () => {
	// Not every deployment terminates TLS at the gateway itself, and refusing http
	// would make the feature unusable in exactly those setups.
	const url = await publicAssetUrl("asset_abc", "http://10.0.0.5:8088")
	assert(url?.startsWith("http://10.0.0.5:8088/api/chat/assets/"))
})
