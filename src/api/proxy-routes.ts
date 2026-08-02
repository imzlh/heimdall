import { Hono } from "hono"
import type { Context } from "hono"
import { getConnInfo } from "hono/deno"
import { ENDPOINT_PROTOCOL, isModelListing } from "../types/protocol.ts"
import {
	getPublicModels,
	toAnthropicModelList,
	toOpenAIModelList,
} from "../core/models/discovery.ts"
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
 * Every route here is public, so every route is metered — including the model
 * catalog and rejected credentials. Metering happens once, before dispatch, so
 * an early return cannot accidentally create an unmetered path; adding a route
 * that returns before that point silently exempts it.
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
function peerScope(peer: string | undefined): string {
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
function servedKey(scope: string): string {
	return `served|${scope}`
}

/** Bucket for rejected credentials, so guessing is metered rather than free. */
function authFailureKey(scope: string): string {
	return `auth|${scope}`
}

/**
 * Requests per minute when the configured value is unusable.
 *
 * The limiter treats any non-finite limit as "no limit", so a malformed stored
 * setting (`NaN` from a bad write or a hand-edited store) would disable metering
 * on every public route while still looking configured. An explicit `0` remains
 * a real operator choice and stays disabled; anything that is not a finite,
 * non-negative number falls back to the documented default instead.
 */
function effectiveLimit(configured: number | undefined): number {
	if (configured === undefined) return DEFAULT_RATE_LIMIT_PER_MIN
	if (!Number.isFinite(configured) || configured < 0) return DEFAULT_RATE_LIMIT_PER_MIN
	return Math.floor(configured)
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
		const limit = fixedLimit ?? effectiveLimit(settings.rateLimitPerMin)
		const scope = peerScope(peerAddress(c))
		const rateLimited = () =>
			c.json({ error: { message: "rate limit exceeded", type: "rate_limit_error" } }, 429)

		if (proxyKey) {
			const presented = extractClientKey(req.headers)
			if (!presented || !timingSafeEqual(presented, proxyKey)) {
				// Meter the rejection. A 401 that costs nothing lets a caller test
				// candidate keys at the server's full request rate, so the only thing
				// standing between an exposed gateway and its credential is the
				// keyspace. Guessing draws from a bucket of its own, so it cannot be
				// used to deny service to a valid caller sharing the address.
				if (!checkRateLimit(authFailureKey(scope), limit)) return rateLimited()
				return c.json({ error: { message: "invalid api key", type: "auth_error" } }, 401)
			}
		}

		// Meter once, here, for every public route below. Anything that returns
		// before this point is unmetered and therefore free to call in a loop —
		// which is how the model catalog (a cached-but-not-free read) and the
		// unknown-endpoint 404 (a free endpoint scan) escaped the limit.
		if (!checkRateLimit(servedKey(scope), limit)) return rateLimited()

		if (url.pathname.replace(/\/+$/, "") === "/v1/chat/message") {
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

		const endpoint = parseEndpoint(url.pathname, req.headers)
		if (!endpoint) {
			return c.json({ error: { message: "unknown endpoint", type: "invalid_request_error" } }, 404)
		}

		// Model catalog: served from the cached discovery layer, no upstream call.
		// The body is shaped for the protocol the client speaks, because an SDK
		// parses this response strictly — an Anthropic client handed the OpenAI
		// shape sees no `display_name` and no pagination fields, and an OpenAI
		// client handed the Anthropic shape finds no `object: "list"`.
		if (isModelListing(endpoint)) {
			try {
				const models = await withProxyControlPlaneDeadline(
					getPublicModels,
					PROXY_CONTROL_PLANE_TIMEOUT_MS,
					req.signal,
				)
				return c.json(
					ENDPOINT_PROTOCOL[endpoint] === "anthropic"
						? toAnthropicModelList(models)
						: toOpenAIModelList(models),
				)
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
