import { Hono } from "hono"
import type { Context } from "hono"
import { getConnInfo } from "hono/deno"
import { isModelListing } from "../types/protocol.ts"
import { getPublicModels, toOpenAIModelList } from "../core/models/discovery.ts"
import { parseEndpoint, parseInbound } from "../proxy/request.ts"
import { forwardInference } from "../proxy/forward.ts"
import { getSettings } from "../store/settings.ts"
import { checkRateLimit } from "../util/ratelimit.ts"
import { extractClientKey, timingSafeEqual } from "../util/auth.ts"
import { forwardV1ChatMessage } from "../chat/orchestrator.ts"
import { BodyReadTimeoutError, BodyTooLargeError, readRequestBody } from "../util/http.ts"
import {
	MAX_PROXY_REQUEST_BYTES,
	PROXY_CONTROL_PLANE_TIMEOUT_MS,
	PROXY_REQUEST_BODY_TIMEOUT_MS,
} from "../config/constants.ts"
import {
	createForwardStatsHooks,
	recordInferenceGatewayFailure,
	recordInferenceStart,
} from "../proxy/stats-hooks.ts"
import { createBoundedFlight } from "../util/bounded-flight.ts"

/**
 * Public gateway routes (OpenAI- and Anthropic-shaped). This layer is thin on
 * purpose: it parses the HTTP request, applies rate limiting, serves the model
 * catalog, and otherwise hands off to `forwardInference`. All routing, health,
 * conversion, and streaming logic lives behind that call.
 *
 * Stats are recorded via shared `proxy/stats-hooks` (also used by Web Chat):
 * a `requests` increment up front, `failures` when the gateway returns >=400,
 * and `successes` + token usage via the forward hook (which fires on stream
 * completion for streaming responses).
 */

export const DEFAULT_RATE_LIMIT_PER_MIN = 120

export interface ProxyRoutesOptions {
	rateLimitPerMin?: number
	maxRequestBytes?: number
	chatMessageHandler?: (body: unknown, options?: { signal?: AbortSignal }) => Promise<Response>
	/** Test/integration hook; production callers use the KV-backed settings read. */
	loadSettings?: () => Promise<Awaited<ReturnType<typeof getSettings>>>
}

class ProxyControlPlaneTimeoutError extends Error {
	constructor(timeoutMs: number) {
		super(`proxy control-plane read timed out after ${timeoutMs}ms`)
		this.name = "ProxyControlPlaneTimeoutError"
	}
}

/** Bound settings/catalog reads before a public request reaches upstream routing. */
export async function withProxyControlPlaneDeadline<T>(
	load: () => Promise<T>,
	timeoutMs = PROXY_CONTROL_PLANE_TIMEOUT_MS,
	signal?: AbortSignal,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined
	let abort: (() => void) | undefined
	try {
		const blockers: Promise<never>[] = [
			new Promise((_, reject) => {
				timer = setTimeout(() => reject(new ProxyControlPlaneTimeoutError(timeoutMs)), timeoutMs)
			}),
		]
		if (signal?.aborted) {
			throw signal.reason ?? new DOMException("Aborted", "AbortError")
		}
		if (signal) {
			blockers.push(
				new Promise((_, reject) => {
					abort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"))
					signal.addEventListener("abort", abort, { once: true })
				}),
			)
		}
		return await Promise.race([Promise.resolve().then(load), ...blockers])
	} finally {
		if (timer) clearTimeout(timer)
		if (abort) signal?.removeEventListener("abort", abort)
	}
}

function peerAddress(c: Context): string | undefined {
	try {
		return getConnInfo(c).remote.address
	} catch {
		return undefined
	}
}

/**
 * Rate-limit bucket key.
 *
 * Deployments typically front the gateway with a single shared proxy key, so
 * keying purely on the credential would collapse every client into one global
 * bucket (one noisy client starves everyone). We therefore combine the
 * credential with the **real transport peer address** (never the spoofable
 * `X-Forwarded-For`/`X-Real-IP`), giving each distinct client its own bucket
 * while ensuring a direct client cannot rotate forwarded headers to escape the
 * limit. When no peer address is available we fall back to the credential alone
 * so the limit still applies (fail-closed).
 */
function clientKey(headers: Headers, peer: string | undefined): string {
	const credential = extractClientKey(headers)
	const scope = credential ? `k:${credential.slice(-16)}` : "anon"
	if (peer) return `${scope}|ip:${peer.trim()}`
	return scope
}

function cancelledResponse(): Response {
	return new Response(
		JSON.stringify({ error: { message: "client cancelled request", type: "cancelled" } }),
		{
			status: 499,
			headers: {
				"content-type": "application/json",
				"x-content-type-options": "nosniff",
			},
		},
	)
}

export function createProxyApp(options: ProxyRoutesOptions = {}): Hono {
	const fixedLimit = options.rateLimitPerMin
	const maxRequestBytes = options.maxRequestBytes ?? MAX_PROXY_REQUEST_BYTES
	const chatMessageHandler = options.chatMessageHandler ?? forwardV1ChatMessage
	// A public request deadline cannot cancel Deno KV. Share the underlying read
	// and cap poisoned generations so a stalled store cannot consume one Promise
	// per request.
	const readSettings = createBoundedFlight(
		options.loadSettings ?? getSettings,
		PROXY_CONTROL_PLANE_TIMEOUT_MS,
	)
	const app = new Hono()

	app.all("/v1/*", async (c) => {
		const started = Date.now()
		const req = c.req.raw
		const url = new URL(req.url)

		// Gateway auth: when a proxy key is configured, every /v1 call must present
		// it (OpenAI `Authorization: Bearer` or Anthropic `x-api-key`).
		let settings: Awaited<ReturnType<typeof getSettings>>
		try {
			settings = await withProxyControlPlaneDeadline(
				readSettings,
				PROXY_CONTROL_PLANE_TIMEOUT_MS,
				req.signal,
			)
		} catch {
			if (req.signal.aborted) {
				return cancelledResponse()
			}
			return c.json(
				{ error: { message: "gateway settings unavailable", type: "service_unavailable" } },
				503,
			)
		}
		const proxyKey = settings.proxyApiKey
		const limit = fixedLimit ?? settings.rateLimitPerMin ?? DEFAULT_RATE_LIMIT_PER_MIN
		if (proxyKey) {
			const presented = extractClientKey(req.headers)
			if (!presented || !timingSafeEqual(presented, proxyKey)) {
				return c.json({ error: { message: "invalid api key", type: "auth_error" } }, 401)
			}
		}

		const rateLimitKey = clientKey(req.headers, peerAddress(c))

		if (url.pathname.replace(/\/+$/, "") === "/v1/chat/message") {
			if (!checkRateLimit(rateLimitKey, limit)) {
				return c.json({ error: { message: "rate limit exceeded", type: "rate_limit_error" } }, 429)
			}
			let body: unknown = null
			try {
				const bytes = await readRequestBody(req, maxRequestBytes, {
					timeoutMs: PROXY_REQUEST_BODY_TIMEOUT_MS,
					signal: req.signal,
				})
				body = JSON.parse(new TextDecoder().decode(bytes))
			} catch (err) {
				if (err instanceof BodyTooLargeError) {
					return c.json({ error: { message: err.message, type: "request_too_large" } }, 413)
				}
				if (req.signal.aborted) {
					return cancelledResponse()
				}
				if (err instanceof BodyReadTimeoutError) {
					return c.json({ error: { message: err.message, type: "request_timeout" } }, 408)
				}
			}
			// Stats (requests/successes/tokens) are recorded inside the chat handler
			// / forwardV1ChatMessage so this path is not a black hole and not double-counted.
			return await chatMessageHandler(body, { signal: req.signal })
		}

		const endpoint = parseEndpoint(url.pathname)
		if (!endpoint) {
			return c.json({ error: { message: "unknown endpoint", type: "invalid_request_error" } }, 404)
		}

		// Model catalog: served from the cached discovery layer, no upstream call.
		if (isModelListing(endpoint)) {
			try {
				const models = await withProxyControlPlaneDeadline(
					getPublicModels,
					PROXY_CONTROL_PLANE_TIMEOUT_MS,
					req.signal,
				)
				return c.json(toOpenAIModelList(models))
			} catch {
				if (req.signal.aborted) {
					return cancelledResponse()
				}
				return c.json(
					{ error: { message: "model catalog unavailable", type: "service_unavailable" } },
					503,
				)
			}
		}

		if (!checkRateLimit(rateLimitKey, limit)) {
			return c.json({ error: { message: "rate limit exceeded", type: "rate_limit_error" } }, 429)
		}

		let bodyBytes: Uint8Array | null = null
		if (req.method !== "GET" && req.method !== "HEAD") {
			try {
				bodyBytes = await readRequestBody(req, maxRequestBytes, {
					timeoutMs: PROXY_REQUEST_BODY_TIMEOUT_MS,
					signal: req.signal,
				})
			} catch (err) {
				if (err instanceof BodyTooLargeError) {
					return c.json({ error: { message: err.message, type: "request_too_large" } }, 413)
				}
				if (req.signal.aborted) {
					return cancelledResponse()
				}
				if (err instanceof BodyReadTimeoutError) {
					return c.json({ error: { message: err.message, type: "request_timeout" } }, 408)
				}
				throw err
			}
		}

		const inbound = parseInbound({
			method: req.method,
			path: url.pathname,
			search: url.search,
			headers: req.headers,
			bodyBytes,
		})
		if (!inbound) {
			return c.json(
				{ error: { message: "unsupported endpoint", type: "invalid_request_error" } },
				404,
			)
		}

		const model = inbound.model ?? ""
		// Single owner for terminal stats: onResult via createForwardStatsHooks.
		// Gateway failure only fills gaps when onResult never ran.
		const resultRecorded = { value: false }
		const hooks = createForwardStatsHooks({
			started,
			method: req.method,
			path: url.pathname,
			requestedModel: model,
			resultRecorded,
		})

		void recordInferenceStart(model).catch(() => {})
		const res = await forwardInference(inbound, hooks, { signal: req.signal })
		if (res.status >= 400) {
			void recordInferenceGatewayFailure(model, {
				started,
				method: req.method,
				path: url.pathname,
				status: res.status,
				skip: resultRecorded.value,
			})
		}
		return res
	})

	return app
}
