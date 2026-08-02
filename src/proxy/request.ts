import type { Channel } from "../types/channel.ts"
import type { EndpointKind } from "../types/protocol.ts"
import { mapRequestedModel } from "../core/compat.ts"
import { extractModel } from "./model.ts"

/**
 * Inbound request parsing. Turns a raw gateway request into a normalized
 * `InboundRequest`: which logical endpoint it targets, the requested model, and
 * whether the client asked for streaming. The upstream URL/path is derived
 * later (in `attempt.ts`) from the chosen route's target endpoint, because
 * conversion may change which upstream operation we actually call.
 */

export interface InboundRequest {
	endpoint: EndpointKind
	method: string
	/** Query string including leading "?", or "". */
	search: string
	headers: Headers
	bodyBytes: Uint8Array | null
	model?: string
	stream: boolean
}

/** Match a gateway path suffix to a logical endpoint. Order matters. */
const SUFFIX_ROUTES: ReadonlyArray<[RegExp, EndpointKind]> = [
	[/chat\/completions\/?(\?|$)/, "openai.chat"],
	[/completions\/?(\?|$)/, "openai.completions"],
	[/responses\/?(\?|$)/, "openai.responses"],
	[/embeddings\/?(\?|$)/, "openai.embeddings"],
	[/images\/generations\/?(\?|$)/, "openai.images"],
	[/messages\/?(\?|$)/, "anthropic.messages"],
	[/models(\/.*)?(\?|$)/, "openai.models"],
]

/**
 * Whether the caller speaks the Anthropic protocol.
 *
 * Both protocols publish their catalog at `GET /v1/models`, and the gateway
 * exposes a single set of paths for both, so the path cannot distinguish them.
 * `anthropic-version` is the discriminator: the Anthropic SDKs send it on every
 * request (it is required by their API), and OpenAI clients have no equivalent
 * and never send it.
 *
 * `x-api-key` is not used for this even though Anthropic clients send it too,
 * because the gateway accepts it as an alternative way to present the proxy key
 * (see the auth check in `api/proxy-routes`), so an OpenAI client may legitimately
 * authenticate with it — treating it as a protocol signal would hand those callers
 * a body their SDK cannot parse.
 */
function speaksAnthropic(headers: Headers | undefined): boolean {
	return headers?.has("anthropic-version") ?? false
}

/**
 * Resolve which endpoint a gateway path targets, or null if unrecognized.
 *
 * Headers are optional so callers that only classify a path keep working; they
 * are required to resolve a catalog request, which is protocol-ambiguous by path
 * alone and defaults to OpenAI without them.
 */
export function parseEndpoint(path: string, headers?: Headers): EndpointKind | null {
	for (const [re, kind] of SUFFIX_ROUTES) {
		if (!re.test(path)) continue
		if (kind === "openai.models" && speaksAnthropic(headers)) return "anthropic.models"
		return kind
	}
	return null
}

function detectStream(body: Record<string, unknown> | undefined): boolean {
	return body?.stream === true
}

export interface RawRequest {
	method: string
	path: string
	search?: string
	headers: Headers
	bodyBytes: Uint8Array | null
}

/** Parse a raw request; returns null when the path maps to no known endpoint. */
export function parseInbound(raw: RawRequest): InboundRequest | null {
	const endpoint = parseEndpoint(raw.path, raw.headers)
	if (!endpoint) return null

	let parsed: Record<string, unknown> | undefined
	let parseFailed = false
	if (raw.bodyBytes && raw.bodyBytes.byteLength > 0) {
		try {
			parsed = JSON.parse(new TextDecoder().decode(raw.bodyBytes)) as Record<string, unknown>
		} catch {
			parseFailed = true
			parsed = undefined
		}
	}

	// For mutating requests, an unparseable body means we cannot determine the
	// model or stream flag. Signal this to the caller so it can return a clear
	// 400 rather than proceeding with undefined behavior.
	if (parseFailed && raw.method !== "GET" && raw.method !== "HEAD" && raw.method !== "DELETE") {
		return null
	}

	return {
		endpoint,
		method: raw.method,
		search: raw.search ?? "",
		headers: raw.headers,
		bodyBytes: raw.bodyBytes,
		model: extractModel(raw.bodyBytes),
		stream: detectStream(parsed),
	}
}

/** Apply a channel's model alias map (requested id -> upstream id). */
export function mapModel(channel: Channel, model: string): string {
	return mapRequestedModel(channel, model)
}
