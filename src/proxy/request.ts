import type { Channel } from "../types/channel.ts"
import type { EndpointKind } from "../types/protocol.ts"
import { mapRequestedModel } from "../core/compat.ts"
import { extractModel } from "./model.ts"
import { normalizeModelId } from "../core/models/normalize.ts"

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
	/**
	 * Which image operation the caller asked for.
	 *
	 * `/images/edits` and `/images/generations` share one `EndpointKind` because
	 * they share capability, routing and stats. That left the upstream path to be
	 * inferred from the server-set `attachment`, which an external client never
	 * has — so a client's edit request was rebuilt as a generation, and it got an
	 * unrelated new picture with no error instead of an edit.
	 */
	imageOperation?: "generations" | "edits"
	/** Server-owned binary part, kept outside JSON and used for image editing. */
	attachment?: { field: string; name: string; mime: string; bytes: Uint8Array }
	/** Client-supplied multipart fields/files for the public OpenAI image-edit API. */
	multipart?: MultipartBody
}

export interface MultipartBody {
	fields: Array<{ name: string; value: string }>
	files: Array<{ field: string; name: string; mime: string; bytes: Uint8Array }>
}

/**
 * Decode a bounded multipart request after the HTTP layer has buffered it.
 *
 * The public `/images/edits` API follows OpenAI's multipart contract. Keeping
 * parsed parts rather than the caller's encoded body lets every candidate get a
 * fresh boundary and lets model aliases be applied without ever rewriting binary
 * bytes. The HTTP layer already enforces the total request-byte ceiling.
 */
export async function decodeMultipartBody(
	bodyBytes: Uint8Array,
	contentType: string,
): Promise<MultipartBody> {
	const copied = new Uint8Array(bodyBytes.byteLength)
	copied.set(bodyBytes)
	const form = await new Response(copied.buffer, { headers: { "content-type": contentType } })
		.formData()
	const fields: MultipartBody["fields"] = []
	const files: MultipartBody["files"] = []
	let parts = 0
	for (const [name, value] of form.entries()) {
		if (++parts > 256) throw new Error("multipart request has too many parts")
		if (typeof value === "string") {
			fields.push({ name, value })
			continue
		}
		files.push({
			field: name,
			name: value.name || "image",
			mime: value.type || "application/octet-stream",
			bytes: new Uint8Array(await value.arrayBuffer()),
		})
	}
	return { fields, files }
}

/** Match a gateway path suffix to a logical endpoint. Order matters. */
const SUFFIX_ROUTES: ReadonlyArray<[RegExp, EndpointKind]> = [
	[/chat\/completions\/?(\?|$)/, "openai.chat"],
	[/completions\/?(\?|$)/, "openai.completions"],
	[/responses\/?(\?|$)/, "openai.responses"],
	[/embeddings\/?(\?|$)/, "openai.embeddings"],
	[/images\/edits\/?(\?|$)/, "openai.images"],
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
	multipart?: MultipartBody
}

/** Parse a raw request; returns null for an unknown path or an invalid mutating body. */
export function parseInbound(raw: RawRequest): InboundRequest | null {
	const endpoint = parseEndpoint(raw.path, raw.headers)
	if (!endpoint) return null

	let parsed: Record<string, unknown> | undefined
	let parseFailed = false
	if (!raw.multipart && raw.bodyBytes && raw.bodyBytes.byteLength > 0) {
		try {
			const value: unknown = JSON.parse(new TextDecoder().decode(raw.bodyBytes))
			if (value === null || typeof value !== "object" || Array.isArray(value)) {
				parseFailed = true
			} else {
				parsed = value as Record<string, unknown>
			}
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
		model: raw.multipart
			? normalizeModelId(raw.multipart.fields.find((part) => part.name === "model")?.value)
			: extractModel(raw.bodyBytes),
		stream: detectStream(parsed),
		...(raw.multipart ? { multipart: raw.multipart } : {}),
		...(endpoint === "openai.images"
			? {
				imageOperation: /images\/edits\/?(\?|$)/.test(raw.path)
					? "edits" as const
					: "generations" as const,
			}
			: {}),
	}
}

/** Apply a channel's model alias map (requested id -> upstream id). */
export function mapModel(channel: Channel, model: string): string {
	return mapRequestedModel(channel, model)
}
