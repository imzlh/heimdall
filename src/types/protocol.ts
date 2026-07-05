/**
 * Wire protocols and the endpoint taxonomy used throughout the gateway.
 *
 * A "wire protocol" is the request/response *shape* that a client or an
 * upstream speaks. We support two families: OpenAI-style and Anthropic-style.
 *
 * Crucially, protocol is decoupled from the *model*. A channel may speak the
 * OpenAI protocol while serving Claude models, or speak Anthropic while serving
 * arbitrary models. See `Channel.compat` for how this is declared.
 */

export type WireProtocol = "openai" | "anthropic"

export const WIRE_PROTOCOLS: readonly WireProtocol[] = ["openai", "anthropic"]

/**
 * How compatible a channel's upstream is with a given wire protocol.
 *
 * - `full`:    Upstream natively speaks this protocol AND exposes model
 *              discovery (OpenAI: a working `GET /v1/models`). Models are
 *              discovered and trusted. For OpenAI-`full`, codex-essential
 *              endpoints (models, completions, responses, images, embeddings)
 *              are guaranteed; the `chat/completions` endpoint is NOT
 *              guaranteed to exist (e.g. a pure codex/responses upstream).
 * - `partial`: Upstream speaks only a subset. Served models must be declared
 *              manually, OR inherited from the other protocol on the same
 *              channel (e.g. an Anthropic-partial channel that is also
 *              OpenAI-full inherits the OpenAI-discovered model list).
 *              A `partial` channel may also indicate it only understands a
 *              single endpoint (commonly chat), requiring us to convert other
 *              shapes into it.
 * - `none`:    Upstream does not speak this protocol; never route here for it.
 */
export type CompatLevel = "full" | "partial" | "none"

/**
 * Logical endpoint kinds we can receive from clients and/or forward upstream.
 * The string encodes `<protocol>.<operation>` so it is self-describing in logs.
 */
export type EndpointKind =
	| "openai.chat"
	| "openai.completions"
	| "openai.responses"
	| "openai.embeddings"
	| "openai.images"
	| "openai.models"
	| "anthropic.messages"
	| "anthropic.models"

export const ENDPOINT_PROTOCOL: Record<EndpointKind, WireProtocol> = {
	"openai.chat": "openai",
	"openai.completions": "openai",
	"openai.responses": "openai",
	"openai.embeddings": "openai",
	"openai.images": "openai",
	"openai.models": "openai",
	"anthropic.messages": "anthropic",
	"anthropic.models": "anthropic",
}

/** Endpoints that produce a model listing rather than an inference result. */
export const MODEL_LISTING_ENDPOINTS: readonly EndpointKind[] = [
	"openai.models",
	"anthropic.models",
]

/** Whether an endpoint kind is a model-listing (discovery) endpoint. */
export function isModelListing(kind: EndpointKind): boolean {
	return MODEL_LISTING_ENDPOINTS.includes(kind)
}
