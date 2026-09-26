import { assert, assertEquals, assertStringIncludes, assertThrows } from "@std/assert"
import {
	chathubAuthCapability,
	decodeJwtClaims,
	extractAuthorizationCode,
	refreshAccessToken,
} from "./auth.ts"

Deno.test("extractAuthorizationCode accepts the callback shapes operators paste", () => {
	const nativeclient = "https://login.microsoftonline.com/common/oauth2/nativeclient"
	assertEquals(
		extractAuthorizationCode(`${nativeclient}?code=ABC-1&state=S1`),
		"ABC-1",
	)
	assertEquals(extractAuthorizationCode(`${nativeclient}?code=ABC-2`), "ABC-2")
	// Operators often copy only the query string or just the code value.
	assertEquals(extractAuthorizationCode("?code=ABC-3&state=S3"), "ABC-3")
	assertEquals(extractAuthorizationCode("code=ABC-4"), "ABC-4")
	assertEquals(extractAuthorizationCode("bare-auth-code"), "bare-auth-code")
	// Quoted pastes and fragment-style callbacks still resolve.
	assertEquals(extractAuthorizationCode(`"${nativeclient}?code=ABC-5"`), "ABC-5")
	assertEquals(extractAuthorizationCode(`${nativeclient}#code=ABC-6`), "ABC-6")
})

Deno.test("extractAuthorizationCode rejects callbacks without a code with readable errors", () => {
	assertThrows(
		() => extractAuthorizationCode("   "),
		Error,
		"回调内容为空",
	)
	assertThrows(
		() =>
			extractAuthorizationCode(
				"https://login.microsoftonline.com/common/oauth2/nativeclient?foo=bar",
			),
		Error,
		"code=",
	)
	const thrown = assertThrows(
		() =>
			extractAuthorizationCode(
				"https://login.microsoftonline.com/common/oauth2/nativeclient?error=access_denied&error_description=User%20cancelled",
			),
		Error,
	)
	assert(String(thrown.message).includes("access_denied"))
})

function base64Url(value: unknown): string {
	const json = JSON.stringify(value)
	const bytes = new TextEncoder().encode(json)
	let binary = ""
	for (const byte of bytes) binary += String.fromCharCode(byte)
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

Deno.test("decodeJwtClaims reads string and numeric claims without verification", () => {
	const token = `h.${
		base64Url({
			oid: "oid-1",
			tid: "tid-1",
			exp: 1900000000,
			name: "测试用户",
		})
	}.sig`
	assertEquals(decodeJwtClaims(token), {
		oid: "oid-1",
		tid: "tid-1",
		exp: "1900000000",
		name: "测试用户",
	})
	assertEquals(decodeJwtClaims("not-a-jwt"), {})
	assertEquals(decodeJwtClaims(`h.${base64Url("nope")}.sig`), {})
})

Deno.test("chathub.auth capability: start builds a PKCE authorize URL and tracks the session", async () => {
	const result = await chathubAuthCapability.invoke(
		{ action: "start" },
		{ deadline: Date.now() + 1000 },
	)
	if (!("state" in result)) throw new Error("start must return a session state")
	assertStringIncludes(result.authUrl, "client_id=c0ab8ce9-e9a0-42e7-b064-33d422df41f1")
	assertStringIncludes(result.authUrl, "code_challenge_method=S256")
	assertStringIncludes(
		result.authUrl,
		"redirect_uri=https%3A%2F%2Flogin.microsoftonline.com%2Fcommon%2Foauth2%2Fnativeclient",
	)
	assertStringIncludes(result.authUrl, `state=${encodeURIComponent(result.state)}`)

	// Exchanging with the wrong session never reaches the network.
	const wrongSession = await chathubAuthCapability.invoke(
		{ action: "exchange", state: "bogus", callback: "https://x/?code=1" },
		{ deadline: Date.now() + 1000 },
	)
	assertEquals(wrongSession.ok, false)
	if (!wrongSession.ok) {
		assert(String(wrongSession.error).includes("重新点击"))
	}

	// A well-formed session with a bad paste fails softly and stays offline.
	const badPaste = await chathubAuthCapability.invoke(
		{ action: "exchange", state: result.state, callback: "https://x/?foo=bar" },
		{ deadline: Date.now() + 1000 },
	)
	assertEquals(badPaste.ok, false)

	// Sessions are single-use: the same state cannot be replayed.
	const replay = await chathubAuthCapability.invoke(
		{ action: "exchange", state: result.state, callback: "bare-code" },
		{ deadline: Date.now() + 1000 },
	)
	assertEquals(replay.ok, false)
	if (!replay.ok) assert(String(replay.error).includes("重新点击"))
})

Deno.test("chathub.auth capability rejects unknown actions and missing input", async () => {
	const unknown = await chathubAuthCapability.invoke(
		{ action: "nope" },
		{ deadline: Date.now() + 1000 },
	)
	assertEquals(unknown.ok, false)

	const missingCallback = await chathubAuthCapability.invoke(
		{ action: "exchange", state: "s" },
		{ deadline: Date.now() + 1000 },
	)
	assertEquals(missingCallback.ok, false)
	if (!missingCallback.ok) assert(String(missingCallback.error).includes("回调"))

	const missingRefresh = await chathubAuthCapability.invoke(
		{ action: "refresh" },
		{ deadline: Date.now() + 1000 },
	)
	assertEquals(missingRefresh.ok, false)
})

Deno.test("refresh action resolves the stored token when the config page sends the mask", async () => {
	const { upsertChannel } = await import("../../src/store/channels.ts")
	const { setKvForTesting } = await import("../../src/store/kv.ts")
	const kv = await Deno.openKv(":memory:")
	setKvForTesting(kv)
	const originalFetch = globalThis.fetch
	const exp = Math.floor(Date.now() / 1000) + 3600
	let sentToken: string | null = null
	globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) => {
		sentToken = new URLSearchParams(String(init?.body ?? "")).get("refresh_token")
		return Promise.resolve(Response.json({
			access_token: `h.${base64Url({ oid: "o", tid: "t", exp })}.s`,
			refresh_token: "rotated-rt",
			expires_in: 3600,
		}))
	}) as typeof fetch
	try {
		await upsertChannel({
			id: "ch-renew",
			name: "c",
			enabled: true,
			priority: 0,
			apiKey: "",
			compat: { openai: { baseUrl: "https://substrate.office.com", level: "partial" } },
			pluginId: "chathub",
			pluginExtra: { oid: "o", tid: "t", accessToken: "a", refreshToken: "real-stored-rt" },
			createdAt: new Date(0).toISOString(),
			updatedAt: new Date(0).toISOString(),
		})
		// The config page sends the bullet mask (a display artifact), plus the id.
		const result = await chathubAuthCapability.invoke(
			{ action: "refresh", refreshToken: "••••••••", channelId: "ch-renew" },
			{ deadline: Date.now() + 1000 },
		)
		assert(result.ok)
		// The real stored token went to AAD, never the mask.
		assertEquals(sentToken, "real-stored-rt")
	} finally {
		globalThis.fetch = originalFetch
		kv.close()
	}
})

Deno.test("refresh action refuses the mask when no channel can supply the real token", async () => {
	const result = await chathubAuthCapability.invoke(
		{ action: "refresh", refreshToken: "••••••••" },
		{ deadline: Date.now() + 1000 },
	)
	assertEquals(result.ok, false)
	if (!result.ok) assertStringIncludes(String(result.error), "重新执行一键登录")
})

Deno.test("refreshAccessToken renews tokens and decodes the account claims", async () => {
	const originalFetch = globalThis.fetch
	const exp = Math.floor(Date.now() / 1000) + 3600
	globalThis.fetch = (() =>
		Promise.resolve(Response.json({
			access_token: `h.${
				base64Url({ oid: "oid-9", tid: "tid-9", exp, unique_name: "a@b.c" })
			}.s`,
			refresh_token: "rotated-rt",
			expires_in: 3600,
		}))) as typeof fetch
	try {
		const result = await refreshAccessToken("stored-rt")
		assert(result.ok)
		if (!result.ok) return
		assertEquals(result.oid, "oid-9")
		assertEquals(result.tid, "tid-9")
		assertEquals(result.email, "a@b.c")
		assertEquals(result.refreshToken, "rotated-rt")
		assertEquals(Number.isFinite(Date.parse(result.expiresAt)), true)
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("refreshAccessToken trims whitespace off the stored token before the grant", async () => {
	const originalFetch = globalThis.fetch
	const exp = Math.floor(Date.now() / 1000) + 3600
	let sentToken: string | null = null
	globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) => {
		const body = new URLSearchParams(String(init?.body ?? ""))
		sentToken = body.get("refresh_token")
		return Promise.resolve(Response.json({
			access_token: `h.${base64Url({ oid: "o", tid: "t", exp })}.s`,
			refresh_token: "rotated-rt",
			expires_in: 3600,
		}))
	}) as typeof fetch
	try {
		// A token pasted into .env with a trailing newline and surrounding spaces.
		const result = await refreshAccessToken("  stored-rt\n")
		assert(result.ok)
		// The value on the wire carries no whitespace, so AAD cannot reject it as
		// malformed (AADSTS9002313).
		assertEquals(sentToken, "stored-rt")
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("refreshAccessToken surfaces AAD and network failures as soft errors", async () => {
	const originalFetch = globalThis.fetch
	globalThis.fetch = (() =>
		Promise.resolve(
			Response.json({
				error: "invalid_grant",
				error_description: "refresh token has expired",
			}),
		)) as typeof fetch
	try {
		const rejected = await refreshAccessToken("dead-rt")
		assertEquals(rejected.ok, false)
		if (!rejected.ok) assert(String(rejected.error).includes("invalid_grant"))
	} finally {
		globalThis.fetch = originalFetch
	}

	globalThis.fetch = (() => Promise.reject(new TypeError("connection refused"))) as typeof fetch
	try {
		const offline = await refreshAccessToken("stored-rt")
		assertEquals(offline.ok, false)
		if (!offline.ok) assert(String(offline.error).includes("无法连接"))
	} finally {
		globalThis.fetch = originalFetch
	}
})
