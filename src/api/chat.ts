import { Hono } from "hono"
import type { Context } from "hono"
import {
	addChatMessageVariant,
	ChatRunConflictError,
	ChatStoreFullError,
	createChatAsset,
	createChatConversation,
	deleteChatConversation,
	deleteChatMessage,
	deleteUnlinkedChatAsset,
	forkChatConversation,
	getChatConversationDetail,
	listChatConversations,
	pruneUnlinkedChatAssets,
	readChatAsset,
	switchChatBranch,
	updateChatConversation,
} from "../store/chat.ts"
import { verifyAssetLink } from "../store/asset-links.ts"
import { sendChatMessage } from "../chat/orchestrator.ts"
import type { ChatServerEvent } from "../types/chat.ts"
import { getModelCatalog, toOpenAIModelList } from "../core/models/discovery.ts"
import {
	CHAT_RATE_LIMIT_PER_MIN,
	CHAT_REQUEST_BODY_TIMEOUT_MS,
	CHAT_UPLOAD_RATE_LIMIT_PER_MIN,
	MAX_CHAT_ASSET_BYTES,
	MAX_CHAT_JSON_REQUEST_BYTES,
	MAX_CHAT_UPLOAD_REQUEST_BYTES,
} from "../config/constants.ts"
import { BodyReadTimeoutError, BodyTooLargeError, readRequestBody } from "../util/http.ts"
import { sniffImageMime, SUPPORTED_IMAGE_MIME_TYPES } from "../util/image-sniff.ts"
import { log } from "../util/log.ts"
import { ChatWsSession } from "./chat-ws-session.ts"
import { checkRateLimit } from "../util/ratelimit.ts"
import { chatKey, chatUploadKey, peerAddress, peerScope } from "./peer-scope.ts"

interface ForkChatRequest {
	messageId: string
	includeMessage?: boolean
	replacementText?: string
	title?: string
}

/**
 * Types this route serves inline rather than as a download.
 *
 * The same four types the sniffer can vouch for, and deliberately the same set:
 * an asset's mime is only ever a sniffed one, so a type outside this set is a
 * type no upload could have produced. Everything outside it is forced to
 * `application/octet-stream` + `attachment` + `nosniff`, which is why a file
 * lying about being a PNG is never the serving exposure — the upload gate below
 * exists for what happens *downstream* of the store, not for the browser.
 */
const INLINE_IMAGE_TYPES = SUPPORTED_IMAGE_MIME_TYPES

/**
 * Client-declared spellings that mean one of the supported types. Normalizing
 * them keeps a legitimate upload from being refused for naming its format the
 * other common way; anything not listed still has to match its own signature.
 */
const MIME_ALIASES = new Map([
	["image/jpg", "image/jpeg"],
	["image/pjpeg", "image/jpeg"],
	["image/x-png", "image/png"],
])

function normalizeUploadMime(raw: string): string {
	const base = raw.split(";", 1)[0].trim().toLowerCase()
	return MIME_ALIASES.get(base) ?? base
}

/**
 * Resolve the type an upload is stored under, from its bytes.
 *
 * The upload route is the only place untrusted bytes enter the asset store, and
 * `file.type` is a string the client chose, so `sniffImageMime` decides. What
 * goes wrong downstream when the declaration is believed: the orchestrator
 * admits an attachment on the strength of its `image/` prefix alone and offers
 * it to a provider as an image, so a file that is not an image makes the
 * provider reject the entire turn — and anything at all, under any extension,
 * accumulates in the asset directory that the product then cannot serve or send.
 *
 * Non-image uploads are refused rather than kept. Nothing in the chat product
 * consumes them: the orchestrator rejects any attachment whose mime is not
 * `image/` before a turn is even started, so a stored PDF can never be attached
 * to a message. Accepting one would only mean a file the user believes is
 * usable, occupying disk until the unlinked-asset sweep reclaims it.
 *
 * The verified type also decides the stored extension, so an upload name cannot
 * choose what lands in the asset directory.
 */
function verifiedUploadMime(bytes: Uint8Array, declared: string): string {
	if (bytes.byteLength === 0) throw new ChatRequestError("file is empty")
	const actual = sniffImageMime(bytes)
	const claimed = normalizeUploadMime(declared)
	if (!actual) {
		// Phrased around the bytes on purpose: the declared type may well be one of
		// the supported ones, and saying it is unsupported would send the caller
		// looking in the wrong place.
		throw new ChatRequestError(
			`file is not a supported image${claimed ? ` (declared ${claimed})` : ""}; ` +
				`attachments must be one of ${[...INLINE_IMAGE_TYPES].sort().join(", ")}`,
		)
	}
	// An explicit claim that disagrees with the bytes is refused rather than
	// silently corrected: the two disagreeing is not something an honest client
	// does, and guessing which one the user meant is not the route's business.
	if (claimed && claimed !== actual) {
		throw new ChatRequestError(
			`file contents do not match the declared type ${claimed} (detected ${actual})`,
		)
	}
	return actual
}

class ChatRequestError extends Error {
	constructor(message: string) {
		super(message)
		this.name = "ChatRequestError"
	}
}

function jsonError(message: string, status = 400, type = "invalid_request_error"): Response {
	return new Response(JSON.stringify({ error: { message, type } }), {
		status,
		headers: { "content-type": "application/json" },
	})
}

function safeSend(socket: WebSocket, event: ChatServerEvent): void {
	if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(event))
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
	const copy = new Uint8Array(bytes.byteLength)
	copy.set(bytes)
	return copy.buffer
}

function positiveInt(value: string | undefined): number | undefined {
	if (!value) return undefined
	const n = Number(value)
	if (!Number.isFinite(n)) return undefined
	return Math.max(0, Math.floor(n))
}

async function readJson(req: Request, timeoutMs: number): Promise<unknown> {
	const bytes = await readRequestBody(req, MAX_CHAT_JSON_REQUEST_BYTES, {
		timeoutMs,
		signal: req.signal,
	})
	if (bytes.byteLength === 0) return {}
	try {
		return JSON.parse(new TextDecoder().decode(bytes))
	} catch {
		throw new ChatRequestError("invalid JSON request body")
	}
}

function objectBody(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new ChatRequestError("request body must be a JSON object")
	}
	return value as Record<string, unknown>
}

function optionalString(
	value: Record<string, unknown>,
	key: string,
	maxLength: number,
): string | undefined {
	const field = value[key]
	if (field === undefined) return undefined
	if (typeof field !== "string") throw new ChatRequestError(`${key} must be a string`)
	if (field.length > maxLength) throw new ChatRequestError(`${key} is too long`)
	return field
}

function conversationBody(value: unknown): {
	title?: string
	model?: string
	systemPrompt?: string
	reasoningEffort?: "low" | "medium" | "high"
} {
	const body = objectBody(value)
	const reasoningEffort = optionalString(body, "reasoningEffort", 16)
	if (reasoningEffort !== undefined && !["low", "medium", "high"].includes(reasoningEffort)) {
		throw new ChatRequestError("reasoningEffort must be low, medium, or high")
	}
	return {
		title: optionalString(body, "title", 200),
		model: optionalString(body, "model", 512),
		systemPrompt: optionalString(body, "systemPrompt", 64 * 1024),
		reasoningEffort: reasoningEffort as "low" | "medium" | "high" | undefined,
		// Legacy mode/imageModel fields are intentionally ignored. Conversation
		// turns are always text-model turns; image generation is a server tool.
	}
}

function forkBody(value: unknown): ForkChatRequest {
	const body = objectBody(value)
	const messageId = optionalString(body, "messageId", 512)?.trim()
	if (!messageId) throw new ChatRequestError("messageId is required")
	if (body.includeMessage !== undefined && typeof body.includeMessage !== "boolean") {
		throw new ChatRequestError("includeMessage must be a boolean")
	}
	return {
		messageId,
		includeMessage: body.includeMessage as boolean | undefined,
		replacementText: optionalString(body, "replacementText", MAX_CHAT_JSON_REQUEST_BYTES),
		title: optionalString(body, "title", 200),
	}
}

function sameOrigin(req: Request): boolean {
	const origin = req.headers.get("origin")
	if (!origin) return true
	try {
		return new URL(origin).host === new URL(req.url).host
	} catch {
		return false
	}
}

async function uploadAsset(req: Request, timeoutMs: number) {
	await pruneUnlinkedChatAssets()
	// `readRequestBody` resolves to a freshly allocated, exactly-sized buffer, so
	// it becomes the bounded request's body as-is. Copying it into a separate
	// ArrayBuffer first duplicated the whole upload (25 MB at the configured
	// ceiling) for no benefit. The annotation only restates what that helper
	// already returns: `Uint8Array` is generic over its backing buffer while
	// `BodyInit` admits only `ArrayBuffer`-backed views.
	const body = await readRequestBody(req, MAX_CHAT_UPLOAD_REQUEST_BYTES, {
		timeoutMs,
		signal: req.signal,
	}) as Uint8Array<ArrayBuffer>
	const bounded = new Request(req.url, {
		method: req.method,
		headers: req.headers,
		body,
	})
	let form: FormData
	try {
		form = await bounded.formData()
	} catch {
		throw new ChatRequestError("invalid multipart upload")
	}
	const file = form.get("file")
	if (!(file instanceof File)) return jsonError("file is required")
	if (file.size > MAX_CHAT_ASSET_BYTES) {
		return jsonError(`file exceeds ${MAX_CHAT_ASSET_BYTES} bytes`, 413)
	}
	const bytes = new Uint8Array(await file.arrayBuffer())
	const asset = await createChatAsset({
		bytes,
		// Derived from the bytes, never from `file.type`: this value is what the
		// orchestrator later trusts when deciding to inline an attachment, and what
		// the stored extension is taken from.
		mime: verifiedUploadMime(bytes, file.type),
		name: file.name,
	})
	return Response.json({ asset })
}

/** 429 in the same envelope shape every other chat error uses. */
function rateLimited(c: Context): Response {
	return c.json({ error: { message: "rate limit exceeded", type: "rate_limit_error" } }, 429)
}

export interface ChatApiOptions {
	/** Test/integration override; production uses the shared public-body deadline. */
	requestBodyTimeoutMs?: number
}

export function createChatApi(options: ChatApiOptions = {}): Hono {
	const requestBodyTimeoutMs = options.requestBodyTimeoutMs ?? CHAT_REQUEST_BODY_TIMEOUT_MS
	if (!Number.isFinite(requestBodyTimeoutMs) || requestBodyTimeoutMs <= 0) {
		throw new RangeError("chat request-body timeout must be positive")
	}
	const app = new Hono()
	app.onError((err) => {
		if (err instanceof BodyTooLargeError) return jsonError(err.message, 413)
		if (err instanceof BodyReadTimeoutError) return jsonError(err.message, 408, "request_timeout")
		if (err instanceof ChatRequestError) return jsonError(err.message)
		if (err instanceof ChatStoreFullError) {
			// 507 rather than 413: the request is not too large, the server has nowhere
			// to put it. That distinction is what tells the operator to free space or
			// raise the ceiling instead of shrinking the image and trying again.
			return new Response(
				JSON.stringify({ error: { message: err.message, type: "insufficient_storage" } }),
				{ status: 507, headers: { "content-type": "application/json" } },
			)
		}
		if (err instanceof ChatRunConflictError) {
			return new Response(
				JSON.stringify({ error: { message: err.message, type: "conflict_error" } }),
				{ status: 409, headers: { "content-type": "application/json" } },
			)
		}
		// Storage and other server failures must never be presented as a bad
		// client upload. Log the internal reason, but keep paths and database
		// details out of the public response.
		log.error("chat API request failed", { error: String(err) })
		return jsonError("internal server error", 500, "server_error")
	})
	app.use("*", async (c, next) => {
		if (c.req.method !== "GET" && c.req.method !== "HEAD" && !sameOrigin(c.req.raw)) {
			return c.json({
				error: { message: "cross-origin chat request rejected", type: "auth_error" },
			}, 403)
		}
		// Meter once, here, ahead of every route below including the WebSocket
		// upgrade. This surface has no gateway-level authentication by design — its
		// access control is a deployment concern — so metering is the only thing
		// bounding a caller that gets past that boundary, whether hostile or merely
		// a runaway script. An upload draws from a second, much tighter bucket
		// because it is the one request that writes to disk without an upper bound
		// on how often.
		const scope = peerScope(peerAddress(c))
		if (!checkRateLimit(chatKey(scope), CHAT_RATE_LIMIT_PER_MIN)) return rateLimited(c)
		if (c.req.method === "POST" && c.req.path.replace(/\/+$/, "").endsWith("/assets")) {
			if (!checkRateLimit(chatUploadKey(scope), CHAT_UPLOAD_RATE_LIMIT_PER_MIN)) {
				return rateLimited(c)
			}
		}
		await next()
	})

	app.get("/models", async (c) => {
		const { chat } = await getModelCatalog()
		// `data` carries the models this page can hold a conversation with, which is
		// a narrower question than `/v1/models` answers: a dedicated image generator
		// is addressable by an API client but cannot be chatted with, and offering
		// it here is an offer that cannot be taken. Image execution is configured
		// globally in the admin settings and is never exposed as a chat selection.
		return c.json(toOpenAIModelList(chat))
	})

	app.get("/conversations", (c) =>
		c.json({
			conversations: listChatConversations({
				limit: positiveInt(c.req.query("limit")),
				offset: positiveInt(c.req.query("offset")),
			}),
		}))

	app.post("/conversations", async (c) => {
		const body = conversationBody(await readJson(c.req.raw, requestBodyTimeoutMs))
		const conversation = createChatConversation({ ...body, mode: "text", imageModel: "" })
		return c.json({ conversation: getChatConversationDetail(conversation.id) }, 201)
	})

	app.get("/conversations/:id", (c) => {
		const conversation = getChatConversationDetail(c.req.param("id"), {
			limit: positiveInt(c.req.query("messageLimit")),
			offset: positiveInt(c.req.query("messageOffset")),
		})
		if (!conversation) {
			return c.json({ error: { message: "conversation not found", type: "not_found" } }, 404)
		}
		return c.json({ conversation })
	})

	app.put("/conversations/:id", async (c) => {
		const body = conversationBody(await readJson(c.req.raw, requestBodyTimeoutMs))
		const conversation = updateChatConversation(c.req.param("id"), {
			...body,
			mode: "text",
			imageModel: "",
		})
		if (!conversation) {
			return c.json({ error: { message: "conversation not found", type: "not_found" } }, 404)
		}
		return c.json({ conversation: getChatConversationDetail(conversation.id) })
	})

	app.delete("/conversations/:id", async (c) => {
		const ok = await deleteChatConversation(c.req.param("id"))
		if (!ok) return c.json({ error: { message: "conversation not found", type: "not_found" } }, 404)
		return c.json({ ok: true })
	})

	app.delete("/conversations/:id/messages/:messageId", async (c) => {
		const conversation = await deleteChatMessage(c.req.param("messageId"), c.req.param("id"))
		if (!conversation) {
			return c.json({ error: { message: "message not found", type: "not_found" } }, 404)
		}
		return c.json({ conversation })
	})

	// Move the conversation onto the previous or next variant of one message. This
	// is what the `< 1/3 >` control calls: it rewrites a single pointer, so no
	// message is copied, nothing is deleted, and paging back returns to the branch
	// untouched.
	app.post("/conversations/:id/messages/:messageId/branch", async (c) => {
		const body = objectBody(await readJson(c.req.raw, requestBodyTimeoutMs))
		const direction = optionalString(body, "direction", 8)
		if (direction !== "prev" && direction !== "next") {
			throw new ChatRequestError("direction must be prev or next")
		}
		const result = switchChatBranch(c.req.param("id"), c.req.param("messageId"), direction)
		if (result === null) {
			return c.json({ error: { message: "message not found", type: "not_found" } }, 404)
		}
		// The message is real but has no neighbour that way. A 404 would suggest the
		// message itself was gone and send the client resyncing for nothing.
		if (result === "no_sibling") {
			return c.json({ error: { message: "no branch in that direction", type: "conflict" } }, 409)
		}
		return c.json({ conversation: result })
	})

	// Record an edited wording as another variant of a message, with no generation.
	// Editing an assistant turn takes this path; editing a user turn goes over the
	// socket instead, because it has to be answered.
	app.post("/conversations/:id/messages/:messageId/variant", async (c) => {
		const body = objectBody(await readJson(c.req.raw, requestBodyTimeoutMs))
		const text = optionalString(body, "text", MAX_CHAT_JSON_REQUEST_BYTES)?.trim()
		if (!text) throw new ChatRequestError("text is required")
		const conversation = addChatMessageVariant({
			conversationId: c.req.param("id"),
			messageId: c.req.param("messageId"),
			text,
		})
		if (!conversation) {
			return c.json({ error: { message: "message not found", type: "not_found" } }, 404)
		}
		return c.json({ conversation }, 201)
	})

	app.post("/conversations/:id/fork", async (c) => {
		const body = forkBody(await readJson(c.req.raw, requestBodyTimeoutMs))
		const conversation = forkChatConversation({
			sourceConversationId: c.req.param("id"),
			throughMessageId: body.messageId,
			includeThroughMessage: body.includeMessage !== false,
			replacementText: body.replacementText,
			title: body.title,
		})
		if (!conversation) {
			return c.json({ error: { message: "message not found", type: "not_found" } }, 404)
		}
		return c.json({ conversation }, 201)
	})

	app.post("/assets", (c) => uploadAsset(c.req.raw, requestBodyTimeoutMs))

	app.get("/assets/:id", async (c) => {
		// A signature, when present, is the whole authorization: it is how an upstream
		// fetching this image off-origin proves the gateway minted the link. An invalid
		// or expired one is refused rather than falling through to the unsigned path —
		// otherwise the expiry would be decoration, since anyone could drop the query
		// string and get the bytes anyway.
		//
		// A request with no signature keeps the behaviour this route always had, which
		// is what the page itself relies on: `asset.url` is a plain relative path and
		// the browser has no signature to send. So this adds a way to be authorized
		// from off-origin; it does not add authentication where there was none. Access
		// control for this surface remains a deployment concern.
		const exp = c.req.query("exp")
		const sig = c.req.query("sig")
		if (exp !== undefined || sig !== undefined) {
			if (!await verifyAssetLink(c.req.param("id"), exp ?? null, sig ?? null)) {
				return c.json({
					error: { message: "asset link is invalid or expired", type: "auth_error" },
				}, 403)
			}
		}
		const data = await readChatAsset(c.req.param("id"))
		if (!data) return c.json({ error: { message: "asset not found", type: "not_found" } }, 404)
		const inline = INLINE_IMAGE_TYPES.has(data.asset.mime.toLowerCase())
		return new Response(toArrayBuffer(data.bytes), {
			headers: {
				"content-type": inline ? data.asset.mime : "application/octet-stream",
				"content-disposition": inline
					? "inline"
					: `attachment; filename*=UTF-8''${encodeURIComponent(data.asset.name)}`,
				"x-content-type-options": "nosniff",
				"cache-control": "private, max-age=3600",
				"content-length": String(data.asset.size),
			},
		})
	})

	app.delete("/assets/:id", async (c) => {
		const result = await deleteUnlinkedChatAsset(c.req.param("id"))
		if (result === "not_found") {
			return c.json({ error: { message: "asset not found", type: "not_found" } }, 404)
		}
		if (result === "in_use") {
			return c.json({
				error: { message: "asset is attached to a message", type: "conflict_error" },
			}, 409)
		}
		return c.json({ ok: true })
	})

	app.get("/message", (c) => {
		if (c.req.header("upgrade")?.toLowerCase() !== "websocket") {
			return c.json({
				error: { message: "websocket upgrade required", type: "invalid_request_error" },
			}, 426)
		}
		if (!sameOrigin(c.req.raw)) {
			return c.json({ error: { message: "websocket origin rejected", type: "auth_error" } }, 403)
		}
		const { socket, response } = Deno.upgradeWebSocket(c.req.raw)
		// Per-socket session serializes send/stop so frames cannot interleave.
		const session = new ChatWsSession(
			(input, emit, options) => sendChatMessage(input, emit, options),
			(out) => safeSend(socket, out),
		)
		socket.onmessage = (event) => {
			void session.handleFrame(event.data).catch((err) => {
				safeSend(socket, {
					type: "error",
					message: err instanceof Error ? err.message : String(err),
				})
			})
		}
		socket.onclose = () => session.close()
		return response
	})

	return app
}
