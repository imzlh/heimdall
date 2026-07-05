/** Small HTTP helpers shared by the prober, model discovery, and proxy. */

/** fetch() with an abort-based timeout. Always clears its timer. */
export async function fetchWithTimeout(
	url: string,
	init: RequestInit,
	timeoutMs: number,
): Promise<Response> {
	const controller = new AbortController()
	const timer = setTimeout(() => controller.abort(), timeoutMs)
	try {
		const r = await fetch(url, { ...init, signal: controller.signal });
		return r;
	} finally {
		clearTimeout(timer)
	}
}

/** Join a base URL and a path with exactly one slash between them. */
export function joinUrl(base: string, path: string): string {
	const b = base.replace(/\/+$/, "")
	const p = path.startsWith("/") ? path : `/${path}`
	return `${b}${p}`
}

/**
 * Build an OpenAI-style `/v1/...` URL. Accepts a base with or without a
 * trailing `/v1`, so both `https://api.openai.com` and
 * `https://api.openai.com/v1` produce the same result.
 */
export function openaiUrl(base: string, sub: string): string {
	const b = base.replace(/\/+$/, "").replace(/\/v1$/, "")
	const s = sub.replace(/^\/+/, "")
	return `${b}/v1/${s}`
}

/** Cancel a response body we don't need, ignoring any error. */
export async function drain(res: Response): Promise<void> {
	try {
		await res.body?.cancel()
	} catch {
		// ignore
	}
}
