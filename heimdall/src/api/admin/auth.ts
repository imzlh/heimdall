import type { MiddlewareHandler } from "jsr:@hono/hono"

/**
 * Admin auth — intentionally open.
 * Security is delegated to the reverse proxy (e.g. nginx basic-auth).
 * This middleware is a no-op passthrough kept for future optional use.
 */
export function adminAuth(_token?: string): MiddlewareHandler {
	return async (_c, next) => { await next() }
}
