import type { Channel } from "../types/channel.ts"
import type { EndpointKind } from "../types/protocol.ts"
import { mapRequestedModel } from "../core/compat.ts"
import { extractModel } from "./model.ts"
import { normalizeModelId } from "../core/models/normalize.ts"
import { parseProtocolEndpoint } from "../plugins/protocol/index.ts"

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
	/**
	 * Stable conversation id the caller supplied (`conversation_id`, or
	 * `previous_response_id`). Lets routing keep a multi-turn conversation on the
	 * channel that served its earlier turns — essential for an upstream that holds
	 * server-side conversation state (ChatHub), and harmless for stateless ones.
	 */
	conversationId?: string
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

/**
 * Resolve which endpoint a gateway path targets, or null if unrecognized.
 *
 * Headers are optional so callers that only classify a path keep working; they
 * are required to resolve a catalog request, which is protocol-ambiguous by path
 * alone and defaults to OpenAI without them.
 */
export function parseEndpoint(path: string, headers?: Headers): EndpointKind | null {
	return parseProtocolEndpoint(path, headers)
}

function detectStream(body: Record<string, unknown> | undefined): boolean {
	return body?.stream === true
}

/**
 * The caller's stable conversation id, if any. `conversation_id` is the
 * gateway's own field (the built-in chat sends it); `previous_response_id` is
 * the OpenAI Responses-style spelling an external client may use. Either lets
 * routing pin the conversation to one channel.
 */
function conversationIdOf(body: Record<string, unknown> | undefined): string | undefined {
	const raw = body?.conversation_id ?? body?.previous_response_id
	return typeof raw === "string" && raw.trim() ? raw.trim() : undefined
}

export interface RawRequest {
	method: string
	path: string
	search?: string
	headers: Headers
	bodyBytes: Uint8Array | null
	multipart?: MultipartBody
}

/** Parse a raw request; returns null when the path maps to no known endpoint. */
export function parseInbound(raw: RawRequest): InboundRequest | null {
	const endpoint = parseEndpoint(raw.path, raw.headers)
	if (!endpoint) return null

	let parsed: Record<string, unknown> | undefined
	let parseFailed = false
	if (!raw.multipart && raw.bodyBytes && raw.bodyBytes.byteLength > 0) {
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
		model: raw.multipart
			? normalizeModelId(raw.multipart.fields.find((part) => part.name === "model")?.value)
			: extractModel(raw.bodyBytes),
		stream: detectStream(parsed),
		...(conversationIdOf(parsed) ? { conversationId: conversationIdOf(parsed) } : {}),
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
