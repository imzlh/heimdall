import { Hono } from "hono"
import { ENDPOINT_PROTOCOL, isModelListing } from "../types/protocol.ts"
import {
	getPublicModels,
	toAnthropicModelList,
	toOpenAIModelList,
} from "../core/models/discovery.ts"
import { decodeMultipartBody, parseEndpoint, parseInbound } from "../proxy/request.ts"
import { forwardInference } from "../proxy/forward.ts"
import { getSettings } from "../store/settings.ts"
import { checkRateLimit } from "../util/ratelimit.ts"
import { authFailureKey, peerAddress, peerScope, servedKey } from "./peer-scope.ts"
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
import { invokeBusinessCapability } from "../plugins/business/index.ts"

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
				timer = setTimeout(
					() => reject(new ProxyControlPlaneTimeoutError(timeoutMs)),
					timeoutMs,
				)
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
		const capabilityContext = {
			signal: req.signal,
			deadline: Date.now() + PROXY_CONTROL_PLANE_TIMEOUT_MS,
		}
		const rateLimited = () =>
			c.json({ error: { message: "rate limit exceeded", type: "rate_limit_error" } }, 429)

		if (proxyKey) {
			const presented = extractClientKey(req.headers)
			const authenticated = await invokeBusinessCapability(
				"authentication.proxy",
				{ presented, expected: proxyKey },
				capabilityContext,
				({ presented, expected }) =>
					typeof presented === "string" && timingSafeEqual(presented, expected),
			)
			if (!authenticated) {
				// Meter the rejection. A 401 that costs nothing lets a caller test
				// candidate keys at the server's full request rate, so the only thing
				// standing between an exposed gateway and its credential is the
				// keyspace. Guessing draws from a bucket of its own, so it cannot be
				// used to deny service to a valid caller sharing the address.
				const allowed = await invokeBusinessCapability(
					"rate-limit.proxy",
					{ key: authFailureKey(scope), limit, category: "authentication" as const },
					capabilityContext,
					({ key, limit }) => checkRateLimit(key, limit),
				)
				if (!allowed) return rateLimited()
				return c.json({ error: { message: "invalid api key", type: "auth_error" } }, 401)
			}
		}

		// Meter once, here, for every public route below. Anything that returns
		// before this point is unmetered and therefore free to call in a loop —
		// which is how the model catalog (a cached-but-not-free read) and the
		// unknown-endpoint 404 (a free endpoint scan) escaped the limit.
		const allowed = await invokeBusinessCapability(
			"rate-limit.proxy",
			{ key: servedKey(scope), limit, category: "request" as const },
			capabilityContext,
			({ key, limit }) => checkRateLimit(key, limit),
		)
		if (!allowed) return rateLimited()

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
					return c.json(
						{ error: { message: err.message, type: "request_too_large" } },
						413,
					)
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
			return c.json(
				{ error: { message: "unknown endpoint", type: "invalid_request_error" } },
				404,
			)
		}

		// Model catalog: served from the cached discovery layer, no upstream call.
		// The body is shaped for the protocol the client speaks, because an SDK
		// parses this response strictly — an Anthropic client handed the OpenAI
		// shape sees no `display_name` and no pagination fields, and an OpenAI
		// client handed the Anthropic shape finds no `object: "list"`.
		if (isModelListing(endpoint)) {
			try {
				const models = await withProxyControlPlaneDeadline(
					() =>
						invokeBusinessCapability(
							"catalog.public",
							{ endpoint },
							capabilityContext,
							() => getPublicModels(),
						),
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
					{
						error: {
							message: "model catalog unavailable",
							type: "service_unavailable",
						},
					},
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
					return c.json(
						{ error: { message: err.message, type: "request_too_large" } },
						413,
					)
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

		let multipart
		const contentType = req.headers.get("content-type") ?? ""
		const publicImageEdit = endpoint === "openai.images" &&
			/images\/edits\/?$/.test(url.pathname)
		if (publicImageEdit && !/^multipart\/form-data(?:;|$)/i.test(contentType)) {
			// The OpenAI edit contract is multipart. Forwarding JSON or an untyped
			// body cannot carry a real image file, but it can still reach a paid
			// provider before being rejected there. Fail locally so a malformed
			// public request never spends an edit attempt.
			return c.json(
				{
					error: {
						message: "image edits require multipart/form-data",
						type: "invalid_request_error",
					},
				},
				400,
			)
		}
		if (publicImageEdit) {
			try {
				multipart = await decodeMultipartBody(bodyBytes ?? new Uint8Array(), contentType)
			} catch {
				return c.json(
					{
						error: {
							message: "invalid multipart image edit request",
							type: "invalid_request_error",
						},
					},
					400,
				)
			}
			const prompt = multipart.fields.find((part) => part.name === "prompt")?.value.trim()
			const image = multipart.files.find((part) =>
				(part.field === "image" || part.field === "image[]") && part.bytes.byteLength > 0
			)
			if (!prompt || !image) {
				return c.json(
					{
						error: {
							message:
								"multipart image edit requires a non-empty prompt and image file",
							type: "invalid_request_error",
						},
					},
					400,
				)
			}
		}

		const inbound = parseInbound({
			method: req.method,
			path: url.pathname,
			search: url.search,
			headers: req.headers,
			bodyBytes,
			multipart,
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
		const operationId = inbound.endpoint === "openai.images"
			? (/\/images\/edits\/?$/.test(url.pathname)
				? "operation.image.edit"
				: "operation.image.generate")
			: inbound.endpoint === "openai.embeddings"
			? "operation.embedding"
			: "operation.inference"
		const res = await invokeBusinessCapability(
			operationId,
			{ inbound, hooks, options: { signal: req.signal } },
			{
				signal: req.signal,
				deadline: Date.now() + PROXY_CONTROL_PLANE_TIMEOUT_MS,
			},
			({ inbound, hooks, options }) => forwardInference(inbound, hooks, options),
		)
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
