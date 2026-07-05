/**
 * Shared bearer/token auth helpers, used by both the admin gate and the public
 * gateway so the comparison logic lives in exactly one place.
 */

/** Constant-time comparison to avoid leaking length/prefix via timing. */
export function timingSafeEqual(a: string, b: string): boolean {
	const enc = new TextEncoder()
	const ba = enc.encode(a)
	const bb = enc.encode(b)
	const len = Math.max(ba.length, bb.length)
	let diff = ba.length ^ bb.length
	for (let i = 0; i < len; i++) {
		diff |= (ba[i] ?? 0) ^ (bb[i] ?? 0)
	}
	return diff === 0
}

/** Pull the token out of an `Authorization: Bearer <token>` header. */
export function extractBearer(header: string | null | undefined): string | null {
	if (!header) return null
	const m = /^Bearer\s+(.+)$/i.exec(header.trim())
	return m ? m[1].trim() : null
}

/**
 * Resolve a client-presented credential from common locations:
 * `Authorization: Bearer ...` (OpenAI style) or `x-api-key` (Anthropic style).
 */
export function extractClientKey(headers: Headers): string | null {
	return extractBearer(headers.get("authorization")) ?? headers.get("x-api-key")
}
