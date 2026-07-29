import type { ResolvedRoute } from "../types/channel.ts"
import type { EndpointKind } from "../types/protocol.ts"
import type { FailureInfo } from "../router/health.ts"
import type { InboundRequest } from "./request.ts"
import { ENDPOINT_PROTOCOL } from "../types/protocol.ts"
import { getConverter } from "../core/convert/index.ts"
import { drain, fetchWithTimeout, joinUrl, openaiUrl } from "../util/http.ts"
import { NONSTREAM_RESPONSE_TIMEOUT_MS, SAME_CHANNEL_5XX_RETRIES } from "../config/constants.ts"
import { mapModel } from "./request.ts"

/**
 * A single upstream attempt against one resolved route: build the upstream
 * request (URL, auth headers, converted/model-mapped body), perform the HTTP
 * exchange with same-channel 5xx retries, and CLASSIFY the result. It performs
 * no health writes itself — `forward.ts` owns those transitions — keeping this
 * module a pure request/response exchange.
 */

export type AttemptOutcome =
	| { kind: "success"; response: Response; target: EndpointKind; stream: boolean }
	/** Penalize the channel (per `failure`) and try another. */
	| { kind: "switch"; failure: FailureInfo }
	/** A non-retryable client error (4xx). Not the channel's fault; hold as fallback. */
	| { kind: "client_error"; response: Response; status: number }

/** Which upstream endpoint we actually call for this route. */
export function upstreamEndpoint(inbound: EndpointKind, route: ResolvedRoute): EndpointKind {
	if (!route.requiresConversion) return inbound
	return route.upstreamProtocol === "openai" ? "openai.chat" : "anthropic.messages"
}

function endpointPath(target: EndpointKind): string {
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
			return "images/generations"
		case "openai.models":
		case "anthropic.models":
			return "models"
		case "anthropic.messages":
			return "messages"
	}
}

function buildUrl(route: ResolvedRoute, target: EndpointKind, search: string): string {
	const base = ENDPOINT_PROTOCOL[target] === "openai"
		? openaiUrl(route.baseUrl, endpointPath(target))
		: joinUrl(route.baseUrl, `/v1/${endpointPath(target)}`)
	return `${base}${search}`
}

function buildHeaders(inbound: InboundRequest, route: ResolvedRoute, target: EndpointKind): Headers {
	const h = new Headers()
	h.set("content-type", "application/json")
	const accept = inbound.headers.get("accept")
	if (accept) h.set("accept", accept)
	if (ENDPOINT_PROTOCOL[target] === "anthropic") {
		h.set("x-api-key", route.channel.apiKey)
		h.set("anthropic-version", inbound.headers.get("anthropic-version") ?? "2023-06-01")
	} else {
		h.set("Authorization", `Bearer ${route.channel.apiKey}`)
	}
	return h
}

/** Build the upstream body: convert protocol if needed, map model, force usage. */
function prepareBody(
	inbound: InboundRequest,
	route: ResolvedRoute,
	target: EndpointKind,
): Uint8Array | null {
	if (!inbound.bodyBytes || inbound.bodyBytes.byteLength === 0) return inbound.bodyBytes
	let obj: Record<string, unknown>
	try {
		obj = JSON.parse(new TextDecoder().decode(inbound.bodyBytes)) as Record<string, unknown>
	} catch {
		return inbound.bodyBytes // non-JSON: forward unchanged
	}

	const converter = route.requiresConversion ? getConverter(inbound.endpoint, target) : null
	let body = (converter ? converter.convertRequest(obj) : obj) as Record<string, unknown>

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

	return new TextEncoder().encode(JSON.stringify(body))
}

export function parseRetryAfter(value: string | null): number | undefined {
	if (!value) return undefined
	const secs = Number(value)
	if (!Number.isNaN(secs) && secs > 0) return secs * 1000
	const ts = Date.parse(value)
	if (!Number.isNaN(ts)) return Math.max(0, ts - Date.now())
	return undefined
}

export async function runAttempt(
	inbound: InboundRequest,
	route: ResolvedRoute,
): Promise<AttemptOutcome> {
	const target = upstreamEndpoint(inbound.endpoint, route)
	const url = buildUrl(route, target, inbound.search)
	const headers = buildHeaders(inbound, route, target)
	const body = prepareBody(inbound, route, target)

	for (let i = 0; i <= SAME_CHANNEL_5XX_RETRIES; i++) {
		let res: Response
		try {
			res = await fetchWithTimeout(
				url,
				{ method: inbound.method, headers, body },
				NONSTREAM_RESPONSE_TIMEOUT_MS,
			)
		} catch (err) {
			return { kind: "switch", failure: { error: String(err) } }
		}

		if (res.status === 429) {
			await drain(res)
			return {
				kind: "switch",
				failure: { status: 429, retryAfterMs: parseRetryAfter(res.headers.get("retry-after")) },
			}
		}
		if (res.status >= 500) {
			await drain(res)
			if (i < SAME_CHANNEL_5XX_RETRIES) continue
			return { kind: "switch", failure: { status: res.status } }
		}
		if (res.status === 401 || res.status === 403) {
			await drain(res)
			return { kind: "switch", failure: { status: res.status } }
		}
		if (res.status >= 400) {
			return { kind: "client_error", response: res, status: res.status }
		}
		const ct = res.headers.get("content-type") ?? ""
		return { kind: "success", response: res, target, stream: ct.includes("text/event-stream") }
	}
	// Unreachable (loop always returns), but satisfies the type checker.
	return { kind: "switch", failure: { error: "exhausted same-channel retries" } }
}
