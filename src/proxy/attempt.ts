import type { ResolvedRoute } from "../types/channel.ts"
import type { EndpointKind } from "../types/protocol.ts"
import type { FailureInfo } from "../router/health.ts"
import type { InboundRequest } from "./request.ts"
import type { StreamFraming } from "../streaming/sse.ts"
import { ENDPOINT_PROTOCOL } from "../types/protocol.ts"
import { getConverter } from "../core/convert/index.ts"
import { chatRequestToResponses } from "../core/convert/responses.ts"
import type { OAIChatRequest } from "../core/convert/types.ts"
import { drain, FetchTimeoutError, fetchWithTimeout, readResponseBody } from "../util/http.ts"
import { NONSTREAM_RESPONSE_TIMEOUT_MS, SAME_CHANNEL_5XX_RETRIES } from "../config/constants.ts"
import type { RateLimitSnapshot } from "../types/stats.ts"
import { mapModel } from "./request.ts"
import { buildUpstreamTarget, configuredStreamFraming } from "../core/upstream-transport.ts"
import { inspectProviderRateLimit } from "./rate-limit.ts"
import type { AttemptMiddleware } from "../plugins/middleware/index.ts"
import { prepareMiddlewareRequest } from "../plugins/middleware/index.ts"
import { getChannelHttpClient } from "../core/outbound-proxy.ts"

export { parseRetryAfter } from "./rate-limit.ts"

/**
 * A single upstream attempt against one resolved route: build the upstream
 * request (URL, auth headers, converted/model-mapped body), perform the HTTP
 * exchange with same-channel 5xx retries, and CLASSIFY the result. It performs
 * no health writes itself — `forward.ts` owns those transitions — keeping this
 * module a pure request/response exchange.
 */

export type AttemptOutcome =
	| {
		kind: "success"
		response: Response
		target: EndpointKind
		stream: boolean
		framing: StreamFraming
		rateLimit?: RateLimitSnapshot
		/** Remove temporary files uploaded for a Responses request. */
		cleanup?: () => Promise<void>
	}
	/**
	 * Penalize the channel (per `failure`) and try another.
	 *
	 * `mayHaveGenerated` marks the case where the upstream plausibly started — or
	 * finished — a billable generation that we simply never saw. Failing over then
	 * risks paying twice for one client request, so the caller suppresses it for a
	 * request that carries no idempotency key.
	 */
	| { kind: "switch"; failure: FailureInfo; mayHaveGenerated?: boolean }
	/** The inbound body cannot be represented by the selected protocol. */
	| { kind: "request_error"; message: string }
	/**
	 * A non-retryable client error (4xx). Not the channel's fault; hold as fallback.
	 *
	 * `failoverSafe` marks the narrow subset where the upstream demonstrably never
	 * reached its inference logic (see `isMissingEndpointStatus`), so another
	 * channel may be tried without any risk of a duplicate billable generation.
	 * The caller still returns this response if no other candidate succeeds.
	 */
	| { kind: "client_error"; response: Response; status: number; failoverSafe?: boolean }

/**
 * Whether this request can be sent twice without risking a duplicate charge.
 *
 * GET/HEAD carry no generation. An idempotency key makes deduplication the
 * provider's responsibility, which is the only way a POST becomes replayable.
 * Shared with `forward.ts` so same-channel retry and cross-channel failover
 * cannot drift apart on what "safe to repeat" means.
 */
export function isReplaySafe(inbound: InboundRequest): boolean {
	return inbound.method === "GET" || inbound.method === "HEAD" ||
		usableIdempotencyKey(inbound) !== undefined
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	const copy = new Uint8Array(bytes.byteLength)
	copy.set(bytes)
	return copy.buffer
}

/** Which upstream endpoint we actually call for this route. */
export function upstreamEndpoint(inbound: EndpointKind, route: ResolvedRoute): EndpointKind {
	if (!route.requiresConversion) return inbound
	if (route.target) return route.target
	return route.upstreamProtocol === "openai" ? "openai.chat" : "anthropic.messages"
}

function endpointPath(target: EndpointKind, inbound?: InboundRequest): string {
	switch (target) {
		case "openai.chat":
			return "chat/completions"
		case "openai.completions":
			return "completions"
		case "openai.responses":
			return "responses"
		case "openai.embeddings":
			return "embeddings"
		case "openai.images":
			// The caller's own path wins. An attachment still implies an edit,
			// because the chat orchestrator builds its request synthetically against
			// `images/generations` and attaches the source separately.
			if (inbound?.imageOperation === "edits" || inbound?.attachment) return "images/edits"
			return "images/generations"
		case "openai.models":
		case "anthropic.models":
			return "models"
		case "anthropic.messages":
			return "messages"
	}
}

function buildHeaders(
	inbound: InboundRequest,
	target: EndpointKind,
): Headers {
	const h = new Headers()
	if (!inbound.attachment && !inbound.multipart) h.set("content-type", "application/json")
	const accept = inbound.headers.get("accept")
	if (accept) h.set("accept", accept)
	else if (inbound.stream) h.set("accept", "text/event-stream")
	const idempotencyKey = usableIdempotencyKey(inbound)
	if (idempotencyKey) h.set("idempotency-key", idempotencyKey)
	if (ENDPOINT_PROTOCOL[target] === "anthropic") {
		h.set("anthropic-version", inbound.headers.get("anthropic-version") ?? "2023-06-01")
		const beta = inbound.headers.get("anthropic-beta")
		if (beta) h.set("anthropic-beta", beta)
	}
	return h
}

function usableIdempotencyKey(inbound: InboundRequest): string | undefined {
	const value = inbound.headers.get("idempotency-key")?.trim()
	return value || undefined
}

/**
 * A few OpenAI-compatible relays omit the SSE content type (or return
 * `text/plain`) while still emitting `data:` frames. When the caller asked
 * for streaming, preserve the stream for these ambiguous media types; an
 * explicit JSON response remains buffered so a provider that ignored
 * `stream=true` is not relabeled as SSE.
 */
export function shouldRelayAsStream(contentType: string, requestedStream: boolean): boolean {
	return responseStreamFraming(contentType, requestedStream) !== undefined
}

/** Pick an explicit/configured framing, then recognize common NDJSON media types. */
export function responseStreamFraming(
	contentType: string,
	requestedStream: boolean,
	configured?: StreamFraming,
): StreamFraming | undefined {
	const mediaType = contentType.split(";", 1)[0].trim().toLowerCase()
	if (requestedStream && configured) return configured
	if (mediaType === "text/event-stream") return configured ?? "sse"
	if (!requestedStream) return undefined
	if (mediaType === "application/x-ndjson" || mediaType === "application/ndjson") return "ndjson"
	if (
		mediaType === "" || mediaType === "text/plain" || mediaType === "application/octet-stream"
	) {
		return configured ?? "sse"
	}
	return undefined
}

/** Build the upstream body: convert protocol if needed, map model, force usage. */
interface PreparedBody {
	bodyFactory: () => Promise<Uint8Array | FormData | null>
	cleanup?: () => Promise<void>
}

function copyBodyBytes(bytes: Uint8Array): Uint8Array {
	const copy = new Uint8Array(bytes.byteLength)
	copy.set(bytes)
	return copy
}

const MAX_FILE_API_RESPONSE_BYTES = 64 * 1024
const SAFE_UPSTREAM_FILE_ID = /^[A-Za-z0-9._-]{1,256}$/

class UpstreamFileUploadError extends Error {
	constructor(message: string, readonly status?: number) {
		super(message)
		this.name = "UpstreamFileUploadError"
	}
}

async function deleteUpstreamFile(
	route: ResolvedRoute,
	inbound: InboundRequest,
	fileId: string,
	client?: Deno.HttpClient,
): Promise<void> {
	if (!SAFE_UPSTREAM_FILE_ID.test(fileId)) return
	try {
		const target = buildUpstreamTarget(route.channel, "openai", {
			baseUrl: route.baseUrl,
			endpointPath: `files/${fileId}`,
			requestedModel: inbound.model,
		})
		const response = await fetchWithTimeout(
			target.url,
			{ method: "DELETE", headers: target.headers },
			NONSTREAM_RESPONSE_TIMEOUT_MS,
			{ client },
		)
		await drain(response)
	} catch {
		// Cleanup is best-effort. The upstream owns its retention policy, while a
		// deletion outage must not rewrite an otherwise successful completion.
	}
}

async function uploadResponseImage(
	route: ResolvedRoute,
	inbound: InboundRequest,
	part: { mime: string; bytes: Uint8Array; name: string },
	signal?: AbortSignal,
	client?: Deno.HttpClient,
): Promise<string> {
	const target = buildUpstreamTarget(route.channel, "openai", {
		baseUrl: route.baseUrl,
		endpointPath: "files",
		requestedModel: inbound.model,
	})
	const form = new FormData()
	form.set("purpose", "vision")
	form.set(
		"file",
		new File([toArrayBuffer(part.bytes)], part.name, { type: part.mime }),
		part.name,
	)
	let response: Response
	try {
		response = await fetchWithTimeout(
			target.url,
			{ method: "POST", headers: target.headers, body: form, signal },
			NONSTREAM_RESPONSE_TIMEOUT_MS,
			{ client },
		)
	} catch (err) {
		if (signal?.aborted) throw err
		throw new UpstreamFileUploadError(`upstream file upload failed: ${String(err)}`)
	}
	const bytes = await readResponseBody(
		response,
		MAX_FILE_API_RESPONSE_BYTES,
		NONSTREAM_RESPONSE_TIMEOUT_MS,
		signal,
	)
	let payload: Record<string, unknown> | undefined
	try {
		payload = JSON.parse(new TextDecoder().decode(bytes)) as Record<string, unknown>
	} catch {
		// handled by the stable error below
	}
	if (!response.ok) {
		const detail = payload?.error && typeof payload.error === "object"
			? (payload.error as Record<string, unknown>).message
			: undefined
		throw new UpstreamFileUploadError(
			typeof detail === "string" && detail.trim()
				? `upstream file upload failed: ${detail}`
				: `upstream file upload failed with HTTP ${response.status}`,
			response.status,
		)
	}
	const id = payload?.id
	if (typeof id !== "string" || !SAFE_UPSTREAM_FILE_ID.test(id)) {
		throw new UpstreamFileUploadError("upstream file upload returned no valid file id")
	}
	return id
}

async function prepareBody(
	inbound: InboundRequest,
	route: ResolvedRoute,
	target: EndpointKind,
	signal?: AbortSignal,
	client?: Deno.HttpClient,
): Promise<PreparedBody> {
	if (inbound.multipart) {
		if (route.requiresConversion || target !== "openai.images") {
			throw new Error(
				"multipart image edits require a native OpenAI-compatible image endpoint",
			)
		}
		return {
			bodyFactory: () => {
				const form = new FormData()
				for (const part of inbound.multipart!.fields) {
					if (part.name === "model") continue
					form.append(part.name, part.value)
				}
				const requestedModel = inbound.model
				if (requestedModel) form.set("model", mapModel(route.channel, requestedModel))
				for (const part of inbound.multipart!.files) {
					form.append(
						part.field,
						new File([toArrayBuffer(part.bytes)], part.name, { type: part.mime }),
						part.name,
					)
				}
				return Promise.resolve(form)
			},
		}
	}
	if (!inbound.bodyBytes || inbound.bodyBytes.byteLength === 0) {
		const body = inbound.bodyBytes
		return { bodyFactory: () => Promise.resolve(body ? copyBodyBytes(body) : null) }
	}
	let obj: Record<string, unknown>
	try {
		obj = JSON.parse(new TextDecoder().decode(inbound.bodyBytes)) as Record<string, unknown>
	} catch {
		const body = copyBodyBytes(inbound.bodyBytes)
		return { bodyFactory: () => Promise.resolve(copyBodyBytes(body)) } // non-JSON: forward unchanged
	}

	const uploaded: string[] = []
	let cleaned = false
	const cleanup = async () => {
		if (cleaned) return
		cleaned = true
		await Promise.all(uploaded.map((id) => deleteUpstreamFile(route, inbound, id, client)))
	}
	let body: Record<string, unknown>
	try {
		if (inbound.endpoint === "openai.chat" && target === "openai.responses") {
			body = await chatRequestToResponses(obj as unknown as OAIChatRequest, async (part) => {
				const id = await uploadResponseImage(route, inbound, part, signal, client)
				uploaded.push(id)
				return id
			})
		} else {
			const converter = route.requiresConversion
				? getConverter(inbound.endpoint, target)
				: null
			body = (converter ? converter.convertRequest(obj) : obj) as Record<string, unknown>
		}
	} catch (err) {
		await cleanup()
		throw err
	}

	if (typeof body.model === "string") {
		const mapped = mapModel(route.channel, body.model)
		if (mapped !== body.model) body = { ...body, model: mapped }
	}

	// Ensure OpenAI streaming reports usage (so stats + relay can capture it).
	if (target === "openai.chat" && body.stream === true) {
		const so = body.stream_options && typeof body.stream_options === "object"
			? body.stream_options as Record<string, unknown>
			: {}
		if (so.include_usage !== true) {
			body = { ...body, stream_options: { ...so, include_usage: true } }
		}
	}

	if (inbound.attachment) {
		if (route.requiresConversion || target !== "openai.images") {
			throw new Error("binary image edits require a native OpenAI-compatible image endpoint")
		}
		return {
			bodyFactory: () => {
				const form = new FormData()
				for (const [key, value] of Object.entries(body)) {
					if (value === undefined || value === null) continue
					if (
						typeof value === "string" || typeof value === "number" ||
						typeof value === "boolean"
					) {
						form.set(key, String(value))
					}
				}
				const part = inbound.attachment!
				form.set(
					part.field,
					new File([toArrayBuffer(part.bytes)], part.name, { type: part.mime }),
					part.name,
				)
				return Promise.resolve(form)
			},
		}
	}

	const encoded = new TextEncoder().encode(JSON.stringify(body))
	return {
		bodyFactory: () => Promise.resolve(copyBodyBytes(encoded)),
		...(uploaded.length > 0 ? { cleanup } : {}),
	}
}

/**
 * Statuses that usually mean the provider, rather than the request, is
 * temporarily unable to serve work.  A surprising number of relays use
 * 408/499 instead of a 5xx when their worker pool or proxy is
 * overloaded.  Treating those as ordinary client errors makes the gateway
 * return a failure without trying a healthy sibling channel.
 *
 * 421 (Misdirected Request) and 425 (Too Early) are NOT retried: 421 usually
 * indicates a DNS/routing misconfiguration (persistent), and 425 per RFC 8470
 * means the server refuses to process a potentially replayed request, so
 * immediate retry would violate the protocol semantic.
 */
export function isRetryableUpstreamStatus(status: number): boolean {
	return status === 408 || status === 429 || status === 499 || status >= 500
}

/**
 * Statuses proving the request never reached the provider's inference logic, so
 * trying another channel CANNOT produce a second billable generation.
 *
 * These are the runtime signatures of a misconfigured or retired upstream: a
 * wrong `baseUrl`/path prefix, a relay that dropped an endpoint, or a gateway
 * that only implements part of the API surface. Such a channel answers
 * *consistently*, so without failover the gateway would keep handing a stable
 * 404 to clients while healthy siblings sit idle.
 *
 * Deliberately excluded:
 *   - 400/422 — usually a genuine client request error. Failing over would make
 *     every malformed request fan out across the whole channel pool.
 *   - 401/403 — credential problems, already handled as a `switch` with the
 *     channel's `treat401AsCooldown` semantics intact.
 *   - 402/429 — quota/rate limits, handled by their own paths.
 *   - 410 — ambiguous: often a removed *resource* rather than a missing
 *     endpoint, and a sibling would not have it either.
 *
 * 501 is not listed because `isRetryableUpstreamStatus` already covers 5xx.
 */
export function isMissingEndpointStatus(status: number): boolean {
	// 404 Not Found: wrong base URL / path, or the endpoint was withdrawn.
	// 405 Method Not Allowed: the path exists but does not accept this verb.
	return status === 404 || status === 405
}

export async function runAttempt(
	inbound: InboundRequest,
	route: ResolvedRoute,
	options: { signal?: AbortSignal; middleware?: readonly AttemptMiddleware[] } = {},
): Promise<AttemptOutcome> {
	const target = upstreamEndpoint(inbound.endpoint, route)
	let url: string
	let headers: Headers
	try {
		const built = buildUpstreamTarget(route.channel, ENDPOINT_PROTOCOL[target], {
			baseUrl: route.baseUrl,
			endpointPath: endpointPath(target, inbound),
			search: inbound.search,
			requestedModel: inbound.model,
			headers: buildHeaders(inbound, target),
		})
		url = built.url
		headers = built.headers
	} catch (err) {
		return { kind: "switch", failure: { error: `invalid upstream transport: ${String(err)}` } }
	}
	let client: Deno.HttpClient | undefined
	try {
		client = await getChannelHttpClient(route.channel)
	} catch (err) {
		return { kind: "switch", failure: { error: `outbound proxy unavailable: ${String(err)}` } }
	}
	let prepared: PreparedBody
	try {
		prepared = await prepareBody(inbound, route, target, options.signal, client)
	} catch (err) {
		if (options.signal?.aborted) throw err
		if (err instanceof UpstreamFileUploadError) {
			return {
				kind: "switch",
				failure: { status: err.status, error: err.message },
			}
		}
		return {
			kind: "request_error",
			message: `request body is incompatible with the selected protocol: ${String(err)}`,
		}
	}
	const { bodyFactory, cleanup } = prepared
	const billableImageRequest = inbound.endpoint === "openai.images"
	// OpenAI-compatible image relays do not uniformly implement idempotency keys.
	// Never replay a paid image operation even on the same channel.
	const retries = !billableImageRequest && isReplaySafe(inbound) ? SAME_CHANNEL_5XX_RETRIES : 0

	for (let i = 0; i <= retries; i++) {
		let res: Response
		try {
			const body = await bodyFactory()
			const request = await prepareMiddlewareRequest(
				{ inbound, route, signal: options.signal },
				{
					url: new URL(url),
					method: inbound.method,
					headers: new Headers(headers),
					body,
				},
				options.middleware ?? [],
			)
			if (request.url.origin !== new URL(url).origin) {
				throw new Error("middleware cannot change the upstream origin")
			}
			const bodyInit = request.body instanceof Uint8Array
				? toArrayBuffer(request.body)
				: request.body
			res = await fetchWithTimeout(
				request.url.href,
				{
					method: request.method,
					headers: request.headers,
					body: bodyInit,
					signal: options.signal,
				},
				NONSTREAM_RESPONSE_TIMEOUT_MS,
				{ client },
			)
		} catch (err) {
			if (cleanup) await cleanup()
			if (options.signal?.aborted) throw err
			// A timeout is the one network failure where the upstream is probably
			// still working: it accepted the request and simply has not answered
			// inside our budget. Failing over would bill a second generation for the
			// same client request, and would make the client wait the whole budget
			// again on top of what it already spent.
			return {
				kind: "switch",
				failure: { error: String(err) },
				// A generic socket/TLS failure can happen after the request body reached
				// the image worker. Treat every image transport failure as ambiguous; a
				// second paid source must not be charged merely because the response was
				// lost. Other inference keeps the narrower timeout-only behavior.
				mayHaveGenerated: billableImageRequest || err instanceof FetchTimeoutError,
			}
		}

		if (isRetryableUpstreamStatus(res.status)) {
			const { rateLimit, retryAfterMs } = inspectProviderRateLimit(
				res.headers,
				ENDPOINT_PROTOCOL[target],
				Date.now(),
				{ deriveRetryFromReset: res.status === 429 },
			)
			await drain(res)
			// An explicit Retry-After is a provider instruction. Retrying the same
			// channel immediately would amplify an outage, so switch and let health
			// cooldown honor that delay. Without it, replay-safe requests may use the
			// existing small same-channel retry budget.
			if (i < retries && retryAfterMs === undefined) continue
			// 408 means the provider received the request and gave up waiting on
			// itself, so a generation may already be underway and billable. 429 and
			// 5xx are rejections issued before any work started.
			if (cleanup) await cleanup()
			return {
				kind: "switch",
				failure: { status: res.status, retryAfterMs, rateLimit },
				// 429 is an explicit admission rejection. A 408/499/5xx from an image
				// provider is not proof that its worker did no billable work.
				mayHaveGenerated: res.status === 408 ||
					(billableImageRequest && res.status !== 429),
			}
		}
		if (res.status === 401 || res.status === 403) {
			// Some gateways report an exhausted quota as 403 rather than 429, and say
			// so in the body: `error.type: "rate_limit_error"` with a `Retry-After`
			// naming the reset. Draining without looking would classify a shared pool
			// that refills in an hour as a permanently bad credential, benching a
			// working channel over a transient condition and discarding the provider's
			// own instruction about when to come back.
			const { rateLimit, retryAfterMs } = inspectProviderRateLimit(
				res.headers,
				ENDPOINT_PROTOCOL[target],
				Date.now(),
			)
			const body = await readResponseBody(
				res,
				MAX_AUTH_ERROR_BODY_BYTES,
				NONSTREAM_RESPONSE_TIMEOUT_MS,
				options.signal,
			).catch(() => undefined)
			if (cleanup) await cleanup()
			return {
				kind: "switch",
				failure: {
					status: res.status,
					retryAfterMs,
					rateLimit,
					quotaExhausted: body !== undefined && declaresRateLimit(body),
				},
			}
		}
		// Fetch rejects ordinary redirects, but still exposes non-redirect 3xx
		// statuses such as 300/305/306. None is a completed inference response.
		if (res.status < 200 || (res.status >= 300 && res.status < 400)) {
			await drain(res)
			if (cleanup) await cleanup()
			return {
				kind: "switch",
				failure: { status: res.status, error: "upstream returned a non-success response" },
				mayHaveGenerated: billableImageRequest,
			}
		}
		// Inference endpoints must return a body. Treat bodyless success statuses
		// as an upstream defect so the caller can fail over instead of constructing
		// an invalid Response (204/205 cannot carry a body).
		if (res.status === 204 || res.status === 205) {
			await drain(res)
			if (cleanup) await cleanup()
			return {
				kind: "switch",
				failure: {
					status: res.status,
					error: "upstream returned an empty success response",
				},
				mayHaveGenerated: billableImageRequest,
			}
		}
		if (res.status >= 400) {
			if (cleanup) await cleanup()
			return {
				kind: "client_error",
				response: res,
				status: res.status,
				failoverSafe: isMissingEndpointStatus(res.status),
			}
		}
		const ct = res.headers.get("content-type") ?? ""
		const rateLimit = inspectProviderRateLimit(res.headers, ENDPOINT_PROTOCOL[target]).rateLimit
		const framing = responseStreamFraming(
			ct,
			inbound.stream,
			configuredStreamFraming(route.channel, route.upstreamProtocol),
		)
		return {
			kind: "success",
			response: res,
			target,
			stream: framing !== undefined,
			framing: framing ?? "sse",
			rateLimit,
			cleanup,
		}
	}
	// Unreachable (loop always returns), but satisfies the type checker.
	return { kind: "switch", failure: { error: "exhausted same-channel retries" } }
}

/** Cap on the 401/403 body read: enough for an error envelope, never a payload. */
const MAX_AUTH_ERROR_BODY_BYTES = 8 * 1024

/**
 * Whether an auth-shaped rejection actually declares a quota problem.
 *
 * Only an explicit, machine-readable claim counts — `error.type` of
 * `rate_limit_error`, or a code naming a quota. Matching on prose would guess at
 * an upstream's wording and could silently downgrade a genuinely revoked key to
 * a temporary cooldown, which is the failure this must not cause.
 */
function declaresRateLimit(body: Uint8Array): boolean {
	let payload: unknown
	try {
		payload = JSON.parse(new TextDecoder().decode(body))
	} catch {
		return false
	}
	if (!payload || typeof payload !== "object") return false
	const error = (payload as Record<string, unknown>).error
	const record = error && typeof error === "object" ? error as Record<string, unknown> : undefined
	const type = record?.type ?? (payload as Record<string, unknown>).type
	if (typeof type === "string" && /rate[_-]?limit|quota/i.test(type)) return true
	const code = record?.code ?? (payload as Record<string, unknown>).code
	return typeof code === "string" && /rate[_-]?limit|quota|exhaust/i.test(code)
}
