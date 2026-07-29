import { Hono } from "hono"
import {
	ChatRunConflictError,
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
	updateChatConversation,
} from "../store/chat.ts"
import { sendChatMessage } from "../chat/orchestrator.ts"
import type { ChatServerEvent } from "../types/chat.ts"
import { getPublicModels, toOpenAIModelList } from "../core/models/discovery.ts"
import {
	MAX_CHAT_ASSET_BYTES,
	MAX_CHAT_JSON_REQUEST_BYTES,
	MAX_CHAT_UPLOAD_REQUEST_BYTES,
} from "../config/constants.ts"
import { BodyTooLargeError, readRequestBody } from "../util/http.ts"
import { ChatWsSession } from "./chat-ws-session.ts"

interface ForkChatRequest {
	messageId: string
	includeMessage?: boolean
	replacementText?: string
	title?: string
}

const INLINE_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"])

class ChatRequestError extends Error {
	constructor(message: string) {
		super(message)
		this.name = "ChatRequestError"
	}
}

function jsonError(message: string, status = 400): Response {
	return new Response(JSON.stringify({ error: { message, type: "invalid_request_error" } }), {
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

async function readJson(req: Request): Promise<unknown> {
	const bytes = await readRequestBody(req, MAX_CHAT_JSON_REQUEST_BYTES)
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
	mode?: "text" | "image"
	imageModel?: string
} {
	const body = objectBody(value)
	const mode = body.mode
	if (mode !== undefined && mode !== "text" && mode !== "image") {
		throw new ChatRequestError("mode must be 'text' or 'image'")
	}
	return {
		title: optionalString(body, "title", 200),
		model: optionalString(body, "model", 512),
		systemPrompt: optionalString(body, "systemPrompt", 64 * 1024),
		mode,
		imageModel: optionalString(body, "imageModel", 512),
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

async function uploadAsset(req: Request) {
	await pruneUnlinkedChatAssets()
	const body = await readRequestBody(req, MAX_CHAT_UPLOAD_REQUEST_BYTES)
	const bounded = new Request(req.url, {
		method: req.method,
		headers: req.headers,
		body: toArrayBuffer(body),
	})
	const form = await bounded.formData()
	const file = form.get("file")
	if (!(file instanceof File)) return jsonError("file is required")
	if (file.size > MAX_CHAT_ASSET_BYTES) {
		return jsonError(`file exceeds ${MAX_CHAT_ASSET_BYTES} bytes`, 413)
	}
	const bytes = new Uint8Array(await file.arrayBuffer())
	const asset = await createChatAsset({
		bytes,
		mime: file.type || "application/octet-stream",
		name: file.name,
	})
	return Response.json({ asset })
}

export function createChatApi(): Hono {
	const app = new Hono()
	app.onError((err) => {
		if (err instanceof BodyTooLargeError) return jsonError(err.message, 413)
		if (err instanceof ChatRequestError) return jsonError(err.message)
		if (err instanceof ChatRunConflictError) {
			return new Response(
				JSON.stringify({ error: { message: err.message, type: "conflict_error" } }),
				{ status: 409, headers: { "content-type": "application/json" } },
			)
		}
		throw err
	})
	app.use("*", async (c, next) => {
		if (c.req.method !== "GET" && c.req.method !== "HEAD" && !sameOrigin(c.req.raw)) {
			return c.json({
				error: { message: "cross-origin chat request rejected", type: "auth_error" },
			}, 403)
		}
		await next()
	})

	app.get("/models", async (c) => {
		const models = await getPublicModels()
		return c.json(toOpenAIModelList(models))
	})

	app.get("/conversations", (c) =>
		c.json({
			conversations: listChatConversations({
				limit: positiveInt(c.req.query("limit")),
				offset: positiveInt(c.req.query("offset")),
			}),
		}))

	app.post("/conversations", async (c) => {
		const body = conversationBody(await readJson(c.req.raw))
		const conversation = createChatConversation(body)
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
		const body = conversationBody(await readJson(c.req.raw))
		const conversation = updateChatConversation(c.req.param("id"), body)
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

	app.post("/conversations/:id/fork", async (c) => {
		const body = forkBody(await readJson(c.req.raw))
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

	app.post("/assets", async (c) => {
		try {
			return await uploadAsset(c.req.raw)
		} catch (err) {
			if (err instanceof BodyTooLargeError) return jsonError(err.message, 413)
			return jsonError(err instanceof Error ? err.message : String(err))
		}
	})

	app.get("/assets/:id", async (c) => {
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
