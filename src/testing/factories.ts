/**
 * Fixture builders for the shapes tests keep rebuilding by hand.
 *
 * Each one fills in only the required fields a test does not care about, so what
 * a test writes down is what the test is about. The real types are imported
 * rather than restated: a factory with its own copy of `Channel` keeps compiling
 * after a field is added to the interface, and every test built on it then
 * asserts against a shape production no longer produces.
 *
 * Library code only: no `Deno.test` lives here, because `deno task test` runs
 * over `src`.
 */
import type { Channel } from "../types/channel.ts"
import type { ChannelCapabilities, ProbedProtocol } from "../types/capability.ts"
import type { ChannelHealth } from "../types/stats.ts"
import type { EndpointKind } from "../types/protocol.ts"
import { type InboundRequest, parseInbound } from "../proxy/request.ts"

const encoder = new TextEncoder()

/**
 * A channel with a valid identity and nothing configured.
 *
 * `compat` is left empty rather than pointed at a default upstream: which
 * protocols a channel speaks is the thing most of these tests vary, and a
 * pre-filled `openai` block would silently satisfy routing checks that the test
 * meant to see refused.
 */
export function channel(partial: Partial<Channel> = {}): Channel {
	return {
		id: "c1",
		name: "test",
		enabled: true,
		priority: 0,
		apiKey: "sk-test",
		compat: {},
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		...partial,
	}
}

/**
 * A channel serving `models` over OpenAI at its own origin.
 *
 * The failover shape: one per-channel origin so a `fetch` stub can name which
 * candidate was dialed, and `onlyEndpoint` so routing needs no probed
 * capabilities to accept the channel.
 */
export function openaiChannel(
	id: string,
	models: string[],
	partial: Partial<Channel> = {},
): Channel {
	return channel({
		id,
		name: id,
		apiKey: `key-${id}`,
		compat: {
			openai: { baseUrl: `https://${id}.example.com`, models, onlyEndpoint: "chat" },
		},
		...partial,
	})
}

/** Health as a channel that has just served a request: available, no failures. */
export function health(partial: Partial<ChannelHealth> = {}): ChannelHealth {
	return { channelId: "c1", status: "available", consecutiveFailures: 0, ...partial }
}

/**
 * A capability snapshot with a fixed `probedAt`.
 *
 * Zero rather than `Date.now()` so a snapshot is comparable by value: a test that
 * round-trips one through the store asserts equality on the whole record.
 */
export function caps(partial: Partial<ChannelCapabilities> = {}): ChannelCapabilities {
	return { probedAt: 0, ...partial }
}

/**
 * One protocol's probe result, reachable with no endpoints.
 *
 * `endpoints: {}` is not the same as absent, and the distinction is load-bearing:
 * an absent snapshot means "never probed" and stays optimistically routable,
 * while an empty endpoint map is a probe that found nothing. Tests asserting a
 * refusal need the latter.
 */
export function probed(partial: Partial<ProbedProtocol> = {}): ProbedProtocol {
	return { reachable: true, endpoints: {}, ...partial }
}

/** Gateway path each inference endpoint is published at. */
const ENDPOINT_PATHS: Record<EndpointKind, string> = {
	"openai.chat": "/v1/chat/completions",
	"openai.completions": "/v1/completions",
	"openai.responses": "/v1/responses",
	"openai.embeddings": "/v1/embeddings",
	"openai.images": "/v1/images/generations",
	"openai.models": "/v1/models",
	"anthropic.messages": "/v1/messages",
	"anthropic.models": "/v1/models",
}

export interface InboundOptions {
	stream?: boolean
	/** Extra request headers, e.g. `idempotency-key` or `anthropic-version`. */
	headers?: Record<string, string>
	/** Replaces the generated body entirely, for shapes a chat body cannot express. */
	body?: Record<string, unknown>
	/** Merged over the generated body, for `max_tokens` and similar additions. */
	bodyExtra?: Record<string, unknown>
	/** Image operation, which decides the path `/images/edits` vs `/generations`. */
	imageOperation?: "generations" | "edits"
	/** Overrides the method, which defaults to POST (GET for a model listing). */
	method?: string
}

/**
 * A parsed inbound request for `endpoint`, asking for `model`.
 *
 * Built by running the real `parseInbound` over encoded bytes rather than
 * constructing an `InboundRequest` literal, because the endpoint, the stream flag,
 * and the image operation are all *derived* — from the path, the body, and the
 * headers respectively. A hand-written literal can hold a combination the parser
 * would never produce, and a test built on one proves nothing about a real
 * request.
 *
 * Throws rather than returning null: an unparseable fixture is a bug in the test,
 * not a case under test, and `parseInbound` returning null for it would otherwise
 * surface much later as an unrelated type error.
 */
export function inbound(
	endpoint: EndpointKind,
	model: string,
	opts: InboundOptions = {},
): InboundRequest {
	const headers = new Headers({ "content-type": "application/json", ...opts.headers })
	// The catalogue endpoints share one path, so `anthropic-version` is the only
	// thing that tells them apart — `parseInbound` reads the protocol off this
	// header, and without it an Anthropic listing fixture parses as an OpenAI one.
	if (endpoint === "anthropic.messages" || endpoint === "anthropic.models") {
		if (!headers.has("anthropic-version")) headers.set("anthropic-version", "2023-06-01")
	}
	const path = endpoint === "openai.images" && opts.imageOperation === "edits"
		? "/v1/images/edits"
		: ENDPOINT_PATHS[endpoint]
	const listing = endpoint === "openai.models" || endpoint === "anthropic.models"
	const body = opts.body ?? {
		model,
		messages: [{ role: "user", content: "hello" }],
		...(opts.stream ? { stream: true } : {}),
		...opts.bodyExtra,
	}
	const method = opts.method ?? (listing ? "GET" : "POST")
	const parsed = parseInbound({
		method,
		path,
		headers,
		// A catalogue request carries no body, and one attached to a GET would be
		// discarded by the HTTP layer long before routing sees it.
		bodyBytes: listing && !opts.body ? null : encoder.encode(JSON.stringify(body)),
	})
	if (!parsed) throw new Error(`inbound(): parseInbound rejected a ${endpoint} fixture at ${path}`)
	return parsed
}
