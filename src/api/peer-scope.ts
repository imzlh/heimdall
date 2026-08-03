import type { Context } from "hono"
import { getConnInfo } from "hono/deno"

/**
 * Rate-limit scoping shared by every metered surface.
 *
 * Kept in one place because the proxy and the chat API must agree on what
 * "the same caller" means. Two independent derivations would drift, and the
 * failure mode of drifting is silent: one surface keeps metering while the other
 * hands out a fresh budget for the same client.
 */

/** The real transport peer address, or undefined when it cannot be determined. */
export function peerAddress(c: Context): string | undefined {
	try {
		return getConnInfo(c).remote.address
	} catch {
		return undefined
	}
}

/**
 * Rate-limit scope for an inbound request.
 *
 * The scope is the **real transport peer address** and nothing else. It must not
 * include anything the client chooses, which rules out the presented credential:
 *
 *   - With no proxy key configured, nothing validates the credential, so it is
 *     just an attacker-supplied string. Mixing it into the key lets a caller
 *     mint a fresh budget per request by rotating `Authorization` / `x-api-key`,
 *     which removes the limit entirely rather than raising it.
 *   - With a proxy key configured, every authenticated caller presents the same
 *     value, so it is a constant and distinguishes nobody.
 *
 * `proxyApiKey` is a single shared secret (see `Settings`), so there is no set of
 * distinct valid keys to separate here. Were per-tenant credentials introduced,
 * the right scope would add the *validated* key's identity — never the presented
 * bytes — so tenants get independent budgets while an unauthenticated caller
 * still cannot manufacture scopes.
 *
 * Forwarded headers (`X-Forwarded-For`, `X-Real-IP`) are deliberately ignored:
 * they are client-settable and rotating them is the same bypass in another
 * costume. Trusting them requires knowing which hop is trustworthy, which this
 * layer cannot determine.
 *
 * Tradeoff, accepted knowingly: callers sharing one egress address (NAT, a
 * corporate proxy) share one bucket, so a busy neighbour can consume the budget.
 * The alternative is strictly worse — subdividing on a client-controlled value
 * means anyone can opt out of limiting, which leaves no protection for anyone.
 * Operators fronting many users behind one address should raise
 * `rateLimitPerMin` accordingly; genuine per-user isolation needs per-user
 * credentials, which this settings model does not yet have.
 *
 * When the peer address is unavailable the scope collapses to one shared bucket
 * rather than falling back to the credential. That is deliberately fail-closed:
 * a degraded lookup must not become the bypass.
 */
export function peerScope(peer: string | undefined): string {
	const address = peer?.trim()
	return address ? `ip:${address}` : "ip:unknown"
}

/**
 * Bucket for requests that are served (or at least authenticated).
 *
 * Kept separate from the credential-guessing bucket so a burst of rejected
 * guesses from one address cannot consume the budget a legitimate caller at the
 * same address needs.
 */
export function servedKey(scope: string): string {
	return `served|${scope}`
}

/** Bucket for rejected credentials, so guessing is metered rather than free. */
export function authFailureKey(scope: string): string {
	return `auth|${scope}`
}

/**
 * Bucket for the chat surface.
 *
 * Separate from the proxy buckets so the two products cannot starve each other:
 * a browser session loading a conversation must not consume the budget an API
 * client needs, and vice versa.
 */
export function chatKey(scope: string): string {
	return `chat|${scope}`
}

/**
 * Bucket for rejected admin credentials.
 *
 * Separate from the proxy and chat buckets because the admin plane holds every
 * channel credential the gateway has: a guessing burst against it must not be
 * able to spend a budget an operator needs, and must not be maskable as ordinary
 * traffic on a shared counter.
 */
export function adminAuthFailureKey(scope: string): string {
	return `admin-auth|${scope}`
}

/**
 * Bucket for chat asset uploads specifically, drawn in addition to `chatKey`.
 *
 * An upload is the only chat request that writes an unbounded amount to disk, so
 * it needs a tighter budget than a page load: the general chat limit is sized for
 * a browser making many small requests, and reusing it alone would let a caller
 * spend that whole allowance on 25 MiB bodies.
 */
export function chatUploadKey(scope: string): string {
	return `chat-upload|${scope}`
}
