/**
 * Expiring signed links to stored chat assets, for handing an image to an
 * upstream by reference instead of inlining its bytes.
 *
 * Why signed at all: `GET /api/chat/assets/:id` takes only an id and the chat
 * surface has no gateway authentication by design, so a URL an upstream can fetch
 * is a URL anyone can fetch. Ids are random, but a link that has to survive being
 * handed to a third party — logged by their proxy, retained in their request
 * history — should stop working on its own rather than stay live forever.
 *
 * Why HMAC and not a stored token table: nothing has to be written, so a link
 * cannot outlive its own bookkeeping and no cleanup pass has to exist. The
 * signature is over the id and the expiry together, so neither can be edited
 * without invalidating it.
 *
 * The signing key lives only in memory and is regenerated on start. Restarting
 * invalidates outstanding links, which is correct for something whose whole
 * lifetime is measured in minutes: a run that was mid-flight is already over.
 */

import { timingSafeEqual } from "../util/auth.ts"

/**
 * How long a link stays valid.
 *
 * Long enough for an upstream to fetch the image while it assembles a completion,
 * short enough that a URL captured from a log is dead by the time anyone reads it.
 * Upstreams fetch inline with the request; they do not come back later.
 */
export const ASSET_LINK_TTL_MS = 10 * 60_000

/**
 * Process-lifetime signing key.
 *
 * Generated lazily so importing this module does nothing, and never persisted:
 * the links it signs are valid for minutes, so surviving a restart has no value
 * and a key on disk would be one more secret to protect.
 */
let signingKey: CryptoKey | undefined

async function key(): Promise<CryptoKey> {
	if (!signingKey) {
		signingKey = await crypto.subtle.generateKey(
			{ name: "HMAC", hash: "SHA-256" },
			false,
			["sign"],
		)
	}
	return signingKey
}

/** Base64url without padding, so a signature survives a URL unescaped. */
function base64Url(bytes: Uint8Array): string {
	let binary = ""
	for (const byte of bytes) binary += String.fromCharCode(byte)
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")
}

async function sign(assetId: string, expiresAt: number): Promise<string> {
	// The separator matters: without it, `("a1", 23)` and `("a", 123)` would sign
	// the same bytes, so one asset's link would verify for another.
	const payload = new TextEncoder().encode(`${assetId}\n${expiresAt}`)
	const mac = await crypto.subtle.sign("HMAC", await key(), payload)
	return base64Url(new Uint8Array(mac))
}

/**
 * Mint a signed, expiring path for one asset.
 *
 * Returns a path rather than an absolute URL: the caller owns the question of
 * which public origin to put in front of it, and this module has no business
 * knowing whether one is configured.
 */
export async function signedAssetPath(assetId: string, now = Date.now()): Promise<string> {
	const expiresAt = now + ASSET_LINK_TTL_MS
	const signature = await sign(assetId, expiresAt)
	return `/api/chat/assets/${assetId}?exp=${expiresAt}&sig=${signature}`
}

/**
 * Verify a link's expiry and signature.
 *
 * Order is deliberate: expiry is checked first because it needs no crypto, and an
 * expired link is the ordinary case rather than an attack. The comparison is
 * constant-time, so a wrong signature reveals nothing about the right one through
 * how long the check took.
 */
export async function verifyAssetLink(
	assetId: string,
	exp: string | null,
	sig: string | null,
	now = Date.now(),
): Promise<boolean> {
	if (!exp || !sig) return false
	const expiresAt = Number(exp)
	if (!Number.isSafeInteger(expiresAt) || expiresAt <= now) return false
	return timingSafeEqual(sig, await sign(assetId, expiresAt))
}

/** Drops the in-memory key so a test can prove a restart invalidates links. */
export function resetAssetLinkKeyForTesting(): void {
	signingKey = undefined
}

/**
 * Absolute, signed, expiring URL for one asset, or undefined when the operator has
 * not declared a public base URL.
 *
 * Undefined is the ordinary answer, not a failure: most deployments are reachable
 * only from the machine they run on, and a caller that gets undefined inlines the
 * bytes as it always did.
 *
 * The base is re-parsed and re-validated here rather than trusted from storage. It
 * was validated when saved, but a record can be written by an older build or edited
 * out of band, and this value is about to be handed to a third party — so a base
 * that cannot produce a safe absolute URL yields undefined and the caller falls
 * back, rather than emitting something malformed.
 */
export async function publicAssetUrl(
	assetId: string,
	publicBaseUrl: string | undefined,
	now = Date.now(),
): Promise<string | undefined> {
	const base = publicBaseUrl?.trim()
	if (!base) return undefined
	let origin: URL
	try {
		origin = new URL(base)
	} catch {
		return undefined
	}
	if (origin.protocol !== "https:" && origin.protocol !== "http:") return undefined
	if (origin.username || origin.password) return undefined
	const path = await signedAssetPath(assetId, now)
	// Joined against the origin only, deliberately discarding any path on the base:
	// the asset route is absolute on the gateway, so a base of
	// `https://host/gateway` must not produce `/gateway/api/chat/assets/...` unless
	// something actually serves that, which this cannot know.
	return new URL(path, origin.origin).toString()
}
