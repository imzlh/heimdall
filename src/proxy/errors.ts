import type { ResolvedRoute } from "../types/channel.ts"
import type { InboundRequest } from "./request.ts"
import type { SelectionExclusion } from "../router/selector.ts"
import { ENDPOINT_PROTOCOL, type EndpointKind } from "../types/protocol.ts"
import { MAX_NONSTREAM_RESPONSE_BYTES, NONSTREAM_RESPONSE_TIMEOUT_MS } from "../config/constants.ts"
import { boundText, log, redactText } from "../util/log.ts"
import { readResponseBody } from "../util/http.ts"

/**
 * Failure envelopes for the proxy data plane, plus the untrusted-body readers
 * that feed them.
 *
 * Owns every response the gateway generates itself (protocol-correct error
 * bodies, the 429/503 aggregate with its `Retry-After`, the relayed upstream
 * 4xx) and the extraction of a provider's own reason/code out of an arbitrary
 * body for either a client envelope or an operator log. It performs no health
 * writes and reports no terminal outcome — `forward.ts` owns those transitions —
 * and it decides nothing about routing: `refusalMessage` only phrases a decision
 * `router/selector.ts` already made.
 */

function jsonResponse(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			"content-type": "application/json",
			"x-content-type-options": "nosniff",
		},
	})
}

const MAX_PROVIDER_MESSAGE_CHARS = 2_048

/**
 * Advisory backoff for a gateway-side 503 (no candidate, or the control plane
 * did not answer in time). The 429 aggregate path already forwards a provider
 * `Retry-After`; without an equivalent hint here, well-behaved clients retry
 * instantly and turn a brief control-plane blip into a self-inflicted stampede.
 * Kept small: these conditions usually clear in well under a second.
 */
export const UNAVAILABLE_RETRY_AFTER_MS = 1_000

export function safeProviderMessage(message: string, secret: string, fallback: string): string {
	const redacted = secret.length > 0 ? message.replaceAll(secret, "[REDACTED]") : message
	return redacted.trim().slice(0, MAX_PROVIDER_MESSAGE_CHARS) || fallback
}

/**
 * Classify a gateway-generated failure using the vocabulary each protocol's SDK
 * understands.
 *
 * Both SDK families branch on `error.type` to decide whether a failure is worth
 * retrying: a `rate_limit_error` or `overloaded_error` triggers their built-in
 * backoff, while an `invalid_request_error` correctly ends the attempt. Labelling
 * an exhausted pool as a generic error defeats that logic and turns a recoverable
 * blip into a surfaced failure.
 */
function gatewayErrorType(status: number, protocol: "openai" | "anthropic"): string {
	if (status === 429) return "rate_limit_error"
	if (status === 503) return protocol === "anthropic" ? "overloaded_error" : "service_unavailable"
	if (status === 408) return "timeout_error"
	// A cancelled request has no counterpart in either published vocabulary; the
	// caller has already gone away, so the value only ever reaches a log.
	if (status === 499) return "request_canceled"
	if (status >= 400 && status < 500) return "invalid_request_error"
	return protocol === "anthropic" ? "api_error" : "upstream_error"
}

/**
 * The sentence to show when routing refused every channel before contacting any.
 *
 * This is the one 503 with no upstream message behind it, so whatever this
 * returns is all the client gets. Each reason sends the reader somewhere
 * different — the probe, the model list, the base URL, the enable switch — and
 * "no available upstream" sends them nowhere.
 *
 * When channels disagree the most actionable reason wins, ordered by how close
 * that channel came to serving the request: one that serves the model and only
 * lacks the endpoint is a better lead than one that was never configured.
 * Returns undefined when there is nothing to explain (no channels at all), where
 * the generic message is the honest one.
 */
export function refusalMessage(exclusions: readonly SelectionExclusion[]): string | undefined {
	const reasons = new Set(exclusions.map((row) => row.status))
	if (reasons.has("no_endpoint")) {
		return "matching upstreams serve this model but expose no endpoint that can carry this request"
	}
	if (reasons.has("unreachable")) {
		return "matching upstreams are configured but the last capability probe could not reach them"
	}
	if (reasons.has("model_not_served")) return "no upstream serves this model"
	if (reasons.has("unconfigured")) {
		return "no upstream is configured for the protocol this request needs"
	}
	if (reasons.has("disabled")) return "every upstream that serves this model is disabled"
	return undefined
}

/**
 * Build the protocol-correct error envelope for a failure the gateway itself
 * generated (no upstream body to relay).
 *
 * Every OpenAI SDK reads `err.error.message` and every Anthropic SDK expects a
 * top-level `{"type":"error"}` wrapper. A bare `{"error":"…"}` string parses as
 * neither, so clients surface `undefined` instead of the reason their request
 * failed — the diagnostic text is present on the wire but unreachable through
 * the library every caller actually uses.
 *
 * `extra` carries operator-facing diagnostics (which model, which channels were
 * tried) as siblings of `error`, where SDKs ignore them but a human reading the
 * raw body still sees them.
 */
export function gatewayErrorBody(
	inbound: Pick<InboundRequest, "endpoint">,
	status: number,
	message: string,
	extra?: Record<string, unknown>,
): Record<string, unknown> {
	const protocol = ENDPOINT_PROTOCOL[inbound.endpoint] === "anthropic" ? "anthropic" : "openai"
	const error = { message, type: gatewayErrorType(status, protocol) }
	return protocol === "anthropic" ? { type: "error", error, ...extra } : { error, ...extra }
}

/** Gateway-generated failure as a complete JSON response. */
export function gatewayErrorResponse(
	inbound: Pick<InboundRequest, "endpoint">,
	status: number,
	message: string,
	extra?: Record<string, unknown>,
): Response {
	return jsonResponse(status, gatewayErrorBody(inbound, status, message, extra))
}

export function providerEnvelopeResponse(
	inbound: InboundRequest,
	status: number,
	message: string,
): Response {
	return gatewayErrorResponse(inbound, status, message)
}

export function unavailableResponse(
	status: 429 | 503,
	body: unknown,
	retryAfterMs: number | undefined,
): Response {
	const headers = new Headers({
		"content-type": "application/json",
		"x-content-type-options": "nosniff",
	})
	if (retryAfterMs !== undefined) {
		headers.set("retry-after", String(Math.max(1, Math.ceil(retryAfterMs / 1000))))
	}
	return new Response(JSON.stringify(body), { status, headers })
}

export function sseHeaders(): HeadersInit {
	return {
		"content-type": "text/event-stream; charset=utf-8",
		"cache-control": "no-cache",
		"connection": "keep-alive",
	}
}

export function safeJson(text: string): unknown {
	try {
		return JSON.parse(text)
	} catch {
		return undefined
	}
}

export function isJsonObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Vendor keys that carry a failure explanation outside the standard envelope.
 *
 * OpenAI and Anthropic define `error.message` (and friends), but relays and
 * self-hosted gateways routinely answer with their own framework's shape
 * instead — one returned `{"code":0,"msg":"该接口未接入公益站独立网关…"}`.
 *
 * These are read for the operator log ONLY. A client-visible message stays
 * confined to the standard keys: those are contractually an API error message,
 * whereas an arbitrary vendor field is unbounded upstream prose that the gateway
 * would then be presenting as its own answer.
 */
const VENDOR_MESSAGE_KEYS = ["msg", "error_msg", "reason", "description"] as const

/** Bounds for untrusted upstream text copied into a log line. */
export const MAX_LOGGED_UPSTREAM_CHARS = 200
const MAX_LOGGED_UPSTREAM_CODE_CHARS = 64

/**
 * Pull a provider's own explanation out of a failure body.
 *
 * `scope` selects the audience, and is the whole reason this is one function:
 * the client envelope and the operator log previously had separate extractors
 * reading overlapping-but-different key sets, so when one learned about `msg`
 * the other did not. A provider answering 400 with
 * `{"msg":"invalid api key","code":40001}` then lost that reason completely —
 * generic envelope for the client, nothing in the log, and a 4xx records no
 * health failure either, so the one detail that identified the failure existed
 * nowhere. Both audiences now walk the same list; only its extent differs.
 */
export function providerMessageFromPayload(
	value: unknown,
	scope: "client" | "operator" = "client",
): string | undefined {
	if (typeof value === "string" && value.trim()) return value
	if (!isJsonObject(value)) return undefined

	const error = isJsonObject(value.error) ? value.error : undefined
	const detail = isJsonObject(value.detail) ? value.detail : undefined
	const response = isJsonObject(value.response) ? value.response : undefined
	const responseError = isJsonObject(response?.error) ? response.error : undefined
	const candidates: unknown[] = [
		error?.message,
		typeof value.error === "string" ? value.error : undefined,
		value.message,
		detail?.message,
		typeof value.detail === "string" ? value.detail : undefined,
		value.error_description,
		responseError?.message,
		typeof response?.error === "string" ? response.error : undefined,
	]
	if (scope === "operator") {
		for (const key of VENDOR_MESSAGE_KEYS) candidates.push(value[key])
	}
	for (const candidate of candidates) {
		if (typeof candidate === "string" && candidate.trim()) return candidate
	}
	return undefined
}

/**
 * The upstream's own reason, ready for a log line: redacted and length-capped.
 *
 * Both failure paths log through this, so an operator sees the same field with
 * the same bounds whether the provider rejected the request outright or wrapped
 * its refusal in an HTTP 200. The body is untrusted, so it is masked before it
 * is cut — never cut into a half-exposed credential.
 */
export function loggableUpstreamReason(payload: unknown): string | undefined {
	const message = providerMessageFromPayload(payload, "operator")
	if (message === undefined) return undefined
	return boundText(redactText(message), MAX_LOGGED_UPSTREAM_CHARS)
}

/**
 * The provider's own failure code, when it sends one.
 *
 * Worth its own field: a vendor code such as `40001` identifies the failure as
 * precisely as the message text, and survives translation or truncation of the
 * prose. Always rendered as a string so the field has one type across providers
 * that send `40001` and providers that send `"40001"`, and an operator's search
 * matches either.
 */
export function loggableUpstreamCode(payload: unknown): string | undefined {
	if (!isJsonObject(payload)) return undefined
	const error = isJsonObject(payload.error) ? payload.error : undefined
	for (const candidate of [payload.code, payload.error_code, error?.code]) {
		if (typeof candidate === "number" && Number.isFinite(candidate)) return String(candidate)
		if (typeof candidate === "string" && candidate.trim()) {
			return boundText(redactText(candidate), MAX_LOGGED_UPSTREAM_CODE_CHARS)
		}
	}
	return undefined
}

function isFailureCode(value: unknown): boolean {
	if (typeof value === "number") return Number.isInteger(value) && value >= 400 && value < 600
	return typeof value === "string" && /^[45]\d\d$/.test(value.trim())
}

export function isNegativeProviderWrapper(data: Record<string, unknown>): boolean {
	if (data.success === false || data.ok === false || isFailureCode(data.code)) return true
	return typeof data.status === "string" &&
		["failed", "error", "cancelled", "canceled"].includes(data.status.trim().toLowerCase())
}

const RETRYABLE_PROVIDER_ERROR_TOKENS = new Set([
	"rate_limit_error",
	"rate_limit_exceeded",
	"rate_limited",
	"too_many_requests",
	"overloaded",
	"overloaded_error",
	"insufficient_quota",
])

/**
 * Recover the status an HTTP-200 error wrapper says was hidden by that 200,
 * when it explicitly describes a retryable admission rejection.
 *
 * This deliberately accepts only machine-readable status/type/code fields.
 * Error prose is neither stable nor proof that no generation ran, so matching
 * words such as "quota" in a message could duplicate a billed request.
 */
export function retryableProviderErrorStatus(
	data: Record<string, unknown>,
): 429 | 503 | undefined {
	const error = isJsonObject(data.error) ? data.error : undefined
	const response = isJsonObject(data.response) ? data.response : undefined
	const responseError = isJsonObject(response?.error) ? response.error : undefined
	const candidates = [
		data.status,
		data.status_code,
		data.code,
		data.type,
		error?.status,
		error?.status_code,
		error?.code,
		error?.type,
		responseError?.status,
		responseError?.status_code,
		responseError?.code,
		responseError?.type,
	]
	for (const candidate of candidates) {
		if (candidate === 429 || candidate === 503) return candidate
		if (typeof candidate !== "string") continue
		const normalized = candidate.trim().toLowerCase().replaceAll("-", "_")
		if (normalized === "429") return 429
		if (normalized === "503") return 503
		if (normalized === "overloaded" || normalized === "overloaded_error") return 503
		if (RETRYABLE_PROVIDER_ERROR_TOKENS.has(normalized)) return 429
	}
	return undefined
}

export function expectedArrayField(endpoint: EndpointKind): string | undefined {
	switch (endpoint) {
		case "openai.chat":
		case "openai.completions":
			return "choices"
		case "openai.responses":
			return "output"
		case "openai.embeddings":
		case "openai.images":
			return "data"
		case "anthropic.messages":
			return "content"
		case "openai.models":
		case "anthropic.models":
			return undefined
	}
}

/**
 * Minimum evidence that one endpoint-specific result item is real output.
 *
 * Requiring only a JSON object lets placeholders such as `choices: [{}]` pass
 * as successful completions. That is especially harmful on converted routes:
 * the tolerant converters can turn the placeholder into a syntactically valid
 * but empty response. Keep this deliberately structural rather than exhaustive
 * so provider extensions continue to pass while each public protocol's one
 * indispensable result field is present.
 */
export function hasValidResultItemShape(
	endpoint: EndpointKind,
	item: Record<string, unknown>,
): boolean {
	switch (endpoint) {
		case "openai.chat": {
			if (!isJsonObject(item.message)) return false
			const message = item.message
			// `content: null` is valid for tool/reasoning turns, so presence matters
			// more than truthiness. At least one assistant payload must still exist.
			return Object.hasOwn(message, "content") ||
				(Array.isArray(message.tool_calls) && message.tool_calls.length > 0) ||
				isJsonObject(message.function_call) ||
				typeof message.reasoning_content === "string" ||
				typeof message.reasoning === "string" ||
				typeof message.refusal === "string"
		}
		case "openai.completions":
			return typeof item.text === "string"
		case "openai.responses": {
			// Responses output is an evolving tagged union (message, reasoning,
			// function_call, hosted tools, ...). The stable contract across all
			// variants is the discriminator. Validate the indispensable payload of
			// stable types while allowing newer hosted-tool extensions through.
			if (typeof item.type !== "string" || !item.type.trim()) return false
			if (item.type === "message") return Array.isArray(item.content)
			if (item.type === "function_call") {
				return typeof item.name === "string" && item.name.trim().length > 0 &&
					typeof item.arguments === "string"
			}
			if (item.type === "reasoning") return Array.isArray(item.summary)
			return true
		}
		case "openai.embeddings": {
			const embedding = item.embedding
			return typeof embedding === "string"
				? embedding.trim().length > 0
				: Array.isArray(embedding) && embedding.length > 0 &&
					embedding.every((value) => typeof value === "number" && Number.isFinite(value))
		}
		case "openai.images":
			return (typeof item.url === "string" && item.url.trim().length > 0) ||
				(typeof item.b64_json === "string" && item.b64_json.trim().length > 0)
		case "anthropic.messages": {
			// Content blocks are likewise extensible; every published block carries
			// a discriminator. Known blocks must also carry their actual payload;
			// unknown future extension blocks remain forward-compatible.
			if (typeof item.type !== "string" || !item.type.trim()) return false
			if (item.type === "text") return typeof item.text === "string"
			if (item.type === "thinking") return typeof item.thinking === "string"
			if (item.type === "redacted_thinking") return typeof item.data === "string"
			if (item.type === "tool_use") {
				return typeof item.id === "string" && item.id.trim().length > 0 &&
					typeof item.name === "string" && item.name.trim().length > 0 &&
					isJsonObject(item.input)
			}
			return true
		}
		case "openai.models":
		case "anthropic.models":
			return true
	}
}

export async function clientErrorResponse(
	inbound: InboundRequest,
	route: ResolvedRoute,
	res: Response,
	signal?: AbortSignal,
): Promise<Response> {
	try {
		const body = await readResponseBody(
			res,
			MAX_NONSTREAM_RESPONSE_BYTES,
			NONSTREAM_RESPONSE_TIMEOUT_MS,
			signal,
		)
		const payload = safeJson(new TextDecoder().decode(body))
		// A 4xx is the client's fault, so it records no health failure and returns a
		// deliberately generic envelope — which leaves the provider's own reason with
		// nowhere to go. Log it: when a provider starts rejecting a whole channel
		// with `{"msg":"invalid api key","code":40001}`, that message and code are
		// the only things that identify the failure, and an operator debugging it
		// from a generic "upstream rejected the request (HTTP 400)" has nothing to
		// act on. Bounded and redacted, because this is an untrusted body.
		log.warn("upstream returned a client error", {
			channel: route.channel.id,
			endpoint: inbound.endpoint,
			status: res.status,
			upstreamMessage: loggableUpstreamReason(payload),
			upstreamCode: loggableUpstreamCode(payload),
		})
		const message = safeProviderMessage(
			providerMessageFromPayload(payload) ?? "",
			route.channel.apiKey,
			`upstream rejected the request (HTTP ${res.status})`,
		)
		return providerEnvelopeResponse(inbound, res.status, message)
	} catch (err) {
		// A caller disappearing while we are copying an upstream 4xx is still a
		// client cancellation. The caller reports the terminal outcome only after
		// this copy completes, so response status and accounting stay aligned.
		if (signal?.aborted) return gatewayErrorResponse(inbound, 499, "client cancelled request")
		log.warn("failed to read upstream client-error response", { error: String(err) })
		return providerEnvelopeResponse(inbound, 502, "invalid upstream error response")
	}
}
