import type { Context, MiddlewareHandler } from "hono"
import { getConnInfo } from "hono/deno"
import { extractBearer, isLoopbackAddress, timingSafeEqual } from "../../util/auth.ts"
import { checkRateLimit } from "../../util/ratelimit.ts"
import { adminAuthFailureKey, peerScope } from "../peer-scope.ts"
import { ADMIN_AUTH_FAILURES_PER_MIN } from "../../config/constants.ts"
import { log } from "../../util/log.ts"

/** Resolve the real transport peer address; overridable in tests. */
export type PeerAddressResolver = (c: Context) => string | undefined

function defaultPeerAddress(c: Context): string | undefined {
	try {
		return getConnInfo(c).remote.address
	} catch {
		return undefined
	}
}

/**
 * Optional control-plane auth. Bearer is convenient for API clients; Basic
 * lets a browser authenticate REST and WebSocket requests without frontend
 * token storage.
 *
 * Without a token, only requests whose **real transport peer address** is
 * loopback are accepted. The client-supplied `Host`/URL authority is never
 * trusted for this decision (it can be forged for DNS-rebinding bypasses); it
 * is only used as an additional same-origin/Host consistency check.
 */
export function adminAuth(
	token?: string,
	peerAddress: PeerAddressResolver = defaultPeerAddress,
	failuresPerMin: number = ADMIN_AUTH_FAILURES_PER_MIN,
): MiddlewareHandler {
	return async (c, next) => {
		let requestUrl: URL
		try {
			requestUrl = new URL(c.req.url)
		} catch {
			return c.json(
				{ error: { message: "invalid admin request URL", type: "auth_error" } },
				403,
			)
		}
		const hostHeader = c.req.header("host")
		if (hostHeader) {
			try {
				const hostUrl = new URL(`${requestUrl.protocol}//${hostHeader}`)
				if (
					hostUrl.username || hostUrl.password || hostUrl.pathname !== "/" ||
					hostUrl.search ||
					hostUrl.hash || hostUrl.host !== requestUrl.host
				) {
					return c.json({
						error: {
							message: "request host does not match its URL",
							type: "auth_error",
						},
					}, 403)
				}
			} catch {
				return c.json(
					{ error: { message: "invalid request host", type: "auth_error" } },
					403,
				)
			}
		}
		const origin = c.req.header("origin")
		if (origin) {
			let sameOrigin = false
			try {
				sameOrigin = new URL(origin).origin === requestUrl.origin
			} catch {
				// Invalid browser origins are always rejected.
			}
			if (!sameOrigin) {
				return c.json({
					error: { message: "cross-origin admin request rejected", type: "auth_error" },
				}, 403)
			}
		}
		if (!token) {
			const peer = peerAddress(c)
			if (!peer || !isLoopbackAddress(peer)) {
				return c.json({
					error: {
						message: "admin token is required for non-loopback requests",
						type: "auth_error",
					},
				}, 403)
			}
			await next()
			return
		}
		const authorization = c.req.header("authorization")
		let presented = extractBearer(authorization)
		if (!presented && authorization?.startsWith("Basic ")) {
			try {
				const decoded = atob(authorization.slice(6).trim())
				const separator = decoded.indexOf(":")
				presented = separator >= 0 ? decoded.slice(separator + 1) : null
			} catch {
				presented = null
			}
		}
		// Plugin config pages are loaded by an <iframe src=...>, and iframe
		// navigation cannot attach an Authorization header. For GET requests of
		// plugin assets only, accept the token as a query parameter instead. The
		// scope stays narrow because a URL credential can end up in proxy and
		// access logs in a way a header cannot.
		if (
			!presented && c.req.method === "GET" &&
			/^\/api\/admin\/plugins\/[^/]+\/assets\//.test(new URL(c.req.url).pathname)
		) {
			presented = c.req.query("token") || null
		}
		if (!presented || !timingSafeEqual(presented, token)) {
			// Meter the rejection. An unmetered 401 costs a caller nothing, so the only
			// thing between an exposed admin plane and every channel credential it
			// holds is the length of a token this gateway only WARNS about. The bucket
			// is its own, so guessing cannot deny service to an operator working from
			// the same address.
			if (!checkRateLimit(adminAuthFailureKey(peerScope(peerAddress(c))), failuresPerMin)) {
				log.warn("admin auth failure rate limit reached", {
					peer: peerScope(peerAddress(c)),
				})
				return c.json({
					error: { message: "too many failed attempts", type: "rate_limit_error" },
				}, 429)
			}
			c.header("WWW-Authenticate", 'Basic realm="Heimdall", Bearer realm="Heimdall"')
			return c.json({ error: { message: "unauthorized", type: "auth_error" } }, 401)
		}
		await next()
	}
}
