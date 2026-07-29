import type { ChatContentPart, ChatMessage, ChatServerEvent } from "../types/chat.ts"
import {
	assetDataUrl,
	createChatAsset,
	createChatConversation,
	finishChatRun,
	getChatAsset,
	getChatConversationDetail,
	getChatMessage,
	recordChatEvent,
	startChatTurn,
	updateChatConversation,
	updateChatMessage,
} from "../store/chat.ts"
import { forwardInference } from "../proxy/forward.ts"
import { parseInbound } from "../proxy/request.ts"
import type { InboundRequest } from "../proxy/request.ts"
import type { ForwardHooks, ForwardOptions } from "../proxy/forward.ts"
import {
	createForwardStatsHooks,
	recordInferenceGatewayFailure,
	recordInferenceStart,
} from "../proxy/stats-hooks.ts"
import { fetchWithTimeout, readResponseBody } from "../util/http.ts"
import {
	GENERATED_IMAGE_DOWNLOAD_TIMEOUT_MS,
	MAX_CHAT_ASSET_BYTES,
	MAX_CHAT_ASSETS_PER_MESSAGE,
	MAX_CHAT_TOTAL_ASSET_BYTES,
} from "../config/constants.ts"
import {
	providerErrorFromSseEvent,
	providerProtocolErrorFromSseEvent,
	type SseEvent,
	SseParser,
} from "../streaming/sse.ts"
import { cancelReader } from "../streaming/pump.ts"
import { normalizeModelId } from "../core/models/normalize.ts"

export interface SendChatInput {
	conversationId?: string
	model: string
	systemPrompt?: string
	text?: string
	assetIds?: string[]
	mode?: "text" | "image"
	imageModel?: string
}

export type EmitChatEvent = (event: ChatServerEvent) => void | Promise<void>

export interface ChatRunOptions {
	signal?: AbortSignal
}

export type ChatForwarder = (
	inbound: InboundRequest,
	hooks?: ForwardHooks,
	options?: ForwardOptions,
) => Promise<Response>

interface OAIMessage {
	role: "system" | "user" | "assistant"
	content:
		| string
		| Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }>
}

function textOf(parts: ChatContentPart[]): string {
	return parts
		.filter((p): p is Extract<ChatContentPart, { type: "text" }> => p.type === "text")
		.map((p) => p.text)
		.join("")
}

function titleFrom(text: string): string {
	const trimmed = text.trim().replace(/\s+/g, " ")
	return trimmed ? trimmed.slice(0, 32) : "新对话"
}

async function partsFromInput(text: string, assetIds: string[] = []): Promise<ChatContentPart[]> {
	if (assetIds.length > MAX_CHAT_ASSETS_PER_MESSAGE) {
		throw new Error(`at most ${MAX_CHAT_ASSETS_PER_MESSAGE} attachments are allowed`)
	}
	if (new Set(assetIds).size !== assetIds.length) throw new Error("duplicate attachment ids")
	const parts: ChatContentPart[] = []
	if (text.trim()) parts.push({ type: "text", text: text.trim() })
	let totalBytes = 0
	for (const assetId of assetIds) {
		const asset = getChatAsset(assetId)
		if (!asset) throw new Error(`asset not found: ${assetId}`)
		if (!asset.mime.toLowerCase().startsWith("image/")) {
			throw new Error(`unsupported attachment type: ${asset.mime}`)
		}
		totalBytes += asset.size
		if (totalBytes > MAX_CHAT_TOTAL_ASSET_BYTES) {
			throw new Error(`attachments exceed ${MAX_CHAT_TOTAL_ASSET_BYTES} bytes in total`)
		}
		parts.push({
			type: "asset",
			assetId: asset.id,
			kind: asset.kind,
			mime: asset.mime,
			name: asset.name,
			url: asset.url,
		})
	}
	return parts
}

async function toOpenAIContent(parts: ChatContentPart[]): Promise<OAIMessage["content"]> {
	const out: Array<
		{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }
	> = []
	for (const part of parts) {
		if (part.type === "text") {
			if (part.text) out.push({ type: "text", text: part.text })
		} else if (part.type === "asset" && part.mime.startsWith("image/")) {
			out.push({ type: "image_url", image_url: { url: await assetDataUrl(part.assetId) } })
		}
	}
	if (out.length === 1 && out[0].type === "text") return out[0].text
	return out.length > 0 ? out : ""
}

/** Stand-in text for asset-only assistant turns (providers often reject assistant image_url). */
function assistantAssetPlaceholder(parts: ChatContentPart[]): string {
	const labels: string[] = []
	for (const part of parts) {
		if (part.type !== "asset") continue
		labels.push(part.kind === "generated_image" ? "[生成图片]" : `[${part.mime}]`)
	}
	return labels.join(" ") || "[attachment]"
}

async function buildOpenAIMessages(conversationId: string): Promise<OAIMessage[]> {
	// getChatConversationDetail finalizes stale streaming rows first.
	const detail = getChatConversationDetail(conversationId)
	if (!detail) throw new Error("conversation not found")
	const messages: OAIMessage[] = []
	if (detail.systemPrompt.trim()) {
		messages.push({ role: "system", content: detail.systemPrompt.trim() })
	}
	for (const msg of detail.messages) {
		// After finalize-on-read, streaming should be rare; still skip true open streams
		// (e.g. the in-flight assistant created after this snapshot) and hard errors.
		if (msg.status === "streaming" || msg.status === "error") continue
		if (msg.role === "system") continue
		if (msg.role === "assistant" && msg.content.some((p) => p.type === "asset")) {
			const text = textOf(msg.content)
			messages.push({
				role: "assistant",
				content: text || assistantAssetPlaceholder(msg.content),
			})
			continue
		}
		const content = await toOpenAIContent(msg.content)
		if (content === "") continue
		messages.push({ role: msg.role === "user" ? "user" : "assistant", content })
	}
	return messages
}

function syntheticInbound(path: string, body: unknown) {
	const encoded = new TextEncoder().encode(JSON.stringify(body))
	const inbound = parseInbound({
		method: "POST",
		path,
		search: "",
		headers: new Headers({ "content-type": "application/json" }),
		bodyBytes: encoded,
	})
	if (!inbound) throw new Error(`unsupported synthetic endpoint: ${path}`)
	return inbound
}

/**
 * Parse an OpenAI chat SSE body. Accumulates assistant text once in `full` and
 * invokes `onDelta(delta, fullSoFar)` for each content delta. The returned
 * string is the sole source of truth for the final completion text.
 */
async function parseOpenAIStream(
	res: Response,
	onDelta: (delta: string, fullSoFar: string) => void | Promise<void>,
	signal?: AbortSignal,
): Promise<string> {
	if (!res.body) throw new Error("upstream returned empty stream")
	const reader = res.body.getReader()
	const abort = () => void reader.cancel().catch(() => {})
	if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
	signal?.addEventListener("abort", abort, { once: true })
	const decoder = new TextDecoder()
	const parser = new SseParser()
	let full = ""
	let terminal = false
	let readerDone = false
	const consume = async (event: SseEvent): Promise<void> => {
		const data = event.data.trim()
		if (!data) return
		if (data === "[DONE]") {
			terminal = true
			return
		}
		const providerError = providerErrorFromSseEvent(event)
		if (providerError) throw providerError
		const protocolError = providerProtocolErrorFromSseEvent(event)
		if (protocolError) throw protocolError
		try {
			const chunk = JSON.parse(data)
			const delta = chunk.choices?.[0]?.delta?.content
			if (typeof delta === "string" && delta.length > 0) {
				full += delta
				await onDelta(delta, full)
			}
		} catch (err) {
			// JSON validity was checked above; only unexpected payload access errors
			// reach here and must fail the run rather than persist a false success.
			throw err
		}
	}
	try {
		while (true) {
			if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
			const { done, value } = await reader.read()
			// Cancel-while-blocked resolves read with done:true; still an abort.
			if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
			if (done) {
				readerDone = true
				break
			}
			for (const event of parser.push(decoder.decode(value, { stream: true }))) {
				await consume(event)
				if (terminal) break
			}
			if (terminal) {
				await cancelReader(reader, new Error("provider stream reached [DONE]"))
				readerDone = true
				break
			}
		}
		if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
		const tail = decoder.decode()
		if (tail) { for (const event of parser.push(tail)) await consume(event) }
		const residual = parser.flush()
		if (residual) await consume(residual)
		if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
		return full
	} finally {
		signal?.removeEventListener("abort", abort)
		if (!readerDone) await cancelReader(reader)
	}
}

function extractTextCompletion(data: unknown): string {
	const obj = data as { choices?: Array<{ message?: { content?: unknown } }> } | null
	const content = obj?.choices?.[0]?.message?.content
	if (typeof content === "string") return content
	if (Array.isArray(content)) {
		return content
			.map((part) => typeof part === "string" ? part : (part as { text?: unknown })?.text)
			.filter((part): part is string => typeof part === "string")
			.join("")
	}
	return ""
}

function isAbortError(err: unknown): boolean {
	return err instanceof DOMException && err.name === "AbortError"
}

function chatStatsHooks(
	model: string,
	path: string,
	started: number,
	resultRecorded?: { value: boolean },
): ForwardHooks {
	return createForwardStatsHooks({
		started,
		method: "POST",
		path,
		requestedModel: model,
		consoleLog: false,
		resultRecorded,
	})
}

async function runTextCompletion(
	conversationId: string,
	assistant: ChatMessage,
	model: string,
	emit: EmitChatEvent,
	options: ChatRunOptions,
	forwarder: ChatForwarder,
): Promise<ChatMessage> {
	const messages = await buildOpenAIMessages(conversationId)
	const path = "/api/chat/message"
	const started = Date.now()
	const resultRecorded = { value: false }
	// Stats are advisory; never let a stalled KV write delay upstream selection.
	void recordInferenceStart(model).catch(() => {})
	const res = await forwarder(
		syntheticInbound("/v1/chat/completions", {
			model,
			messages,
			stream: true,
		}),
		chatStatsHooks(model, path, started, resultRecorded),
		{ signal: options.signal },
	)
	if (!res.ok) {
		void recordInferenceGatewayFailure(model, {
			started,
			method: "POST",
			path,
			status: res.status,
			consoleLog: false,
			skip: resultRecorded.value,
		}).catch(() => {})
		throw new Error(await res.text().catch(() => `HTTP ${res.status}`))
	}
	const contentType = res.headers.get("content-type") ?? ""
	let text = ""
	if (contentType.includes("text/event-stream")) {
		// parseOpenAIStream is the only place that concatenates deltas.
		text = await parseOpenAIStream(res, async (delta, fullSoFar) => {
			updateChatMessage(assistant.id, {
				status: "streaming",
				content: [{ type: "text", text: fullSoFar }],
				model,
			})
			await emit({ type: "delta", messageId: assistant.id, text: delta })
		}, options.signal)
	} else {
		const data = await res.json().catch(() => null)
		text = extractTextCompletion(data)
		if (text) await emit({ type: "delta", messageId: assistant.id, text })
	}
	if (!text.trim()) throw new Error("empty completion response")
	return updateChatMessage(assistant.id, {
		status: "complete",
		content: [{ type: "text", text }],
		model,
	})!
}

async function downloadGeneratedImage(
	item: unknown,
	signal?: AbortSignal,
): Promise<{ bytes: Uint8Array; mime: string; name: string }> {
	const obj = item as { b64_json?: unknown; url?: unknown; revised_prompt?: unknown }
	if (typeof obj.b64_json === "string") {
		const padding = obj.b64_json.endsWith("==") ? 2 : obj.b64_json.endsWith("=") ? 1 : 0
		const estimatedBytes = Math.floor(obj.b64_json.length * 3 / 4) - padding
		if (estimatedBytes > MAX_CHAT_ASSET_BYTES) {
			throw new Error(`generated image exceeds ${MAX_CHAT_ASSET_BYTES} bytes`)
		}
		const bin = atob(obj.b64_json)
		const bytes = new Uint8Array(bin.length)
		for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
		return { bytes, mime: "image/png", name: "generated.png" }
	}
	if (typeof obj.url === "string") {
		return downloadGeneratedImageUrl(obj.url, signal)
	}
	throw new Error("image generation response did not contain an image")
}

const SAFE_GENERATED_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"])
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])
const MAX_GENERATED_IMAGE_REDIRECTS = 3

function ipv4Bytes(raw: string): number[] | null {
	const parts = raw.split(".")
	if (parts.length !== 4) return null
	const bytes = parts.map(Number)
	return bytes.every((part) => Number.isInteger(part) && part >= 0 && part <= 255) ? bytes : null
}

function ipv6Words(raw: string): number[] | null {
	const host = raw.toLowerCase().replace(/^\[|\]$/g, "").split("%")[0]
	const halves = host.split("::")
	if (halves.length > 2) return null
	const parseHalf = (half: string): number[] | null => {
		if (!half) return []
		const out: number[] = []
		for (const token of half.split(":")) {
			if (token.includes(".")) {
				const bytes = ipv4Bytes(token)
				if (!bytes) return null
				out.push((bytes[0] << 8) | bytes[1], (bytes[2] << 8) | bytes[3])
			} else {
				if (!/^[0-9a-f]{1,4}$/.test(token)) return null
				out.push(Number.parseInt(token, 16))
			}
		}
		return out
	}
	const left = parseHalf(halves[0])
	const right = parseHalf(halves[1] ?? "")
	if (!left || !right) return null
	if (halves.length === 1) return left.length === 8 ? left : null
	const missing = 8 - left.length - right.length
	if (missing < 1) return null
	return [...left, ...Array(missing).fill(0), ...right]
}

export function isForbiddenGeneratedImageAddress(raw: string): boolean {
	const v4 = ipv4Bytes(raw)
	if (v4) {
		const [a, b, c] = v4
		return a === 0 || a === 10 || a === 127 || a >= 224 ||
			(a === 100 && b >= 64 && b <= 127) ||
			(a === 169 && b === 254) ||
			(a === 172 && b >= 16 && b <= 31) ||
			(a === 192 && b === 0 && c === 0) ||
			(a === 192 && b === 0 && c === 2) ||
			(a === 192 && b === 88 && c === 99) ||
			(a === 192 && b === 168) ||
			(a === 198 && (b === 18 || b === 19)) ||
			(a === 198 && b === 51 && c === 100) ||
			(a === 203 && b === 0 && c === 113)
	}
	const words = ipv6Words(raw)
	if (!words) return true
	const mapped = words.slice(0, 5).every((word) => word === 0) &&
		(words[5] === 0 || words[5] === 0xffff)
	if (mapped) {
		return isForbiddenGeneratedImageAddress(
			`${words[6] >> 8}.${words[6] & 0xff}.${words[7] >> 8}.${words[7] & 0xff}`,
		)
	}
	// Only globally-routable unicast addresses are eligible. Explicitly reject
	// documentation and IPv4-tunneling ranges inside 2000::/3 as well.
	if ((words[0] & 0xe000) !== 0x2000) return true
	if (words[0] === 0x2002) return true // 6to4 can tunnel to private IPv4
	if (words[0] === 0x2001 && (words[1] === 0 || words[1] === 0x0db8)) return true
	return false
}

export function isSafeGeneratedImageUrl(raw: string): boolean {
	let url: URL
	try {
		url = new URL(raw)
	} catch {
		return false
	}
	if (url.protocol !== "https:" || url.username || url.password) return false
	const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "")
	if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return false
	if (ipv4Bytes(host) || host.includes(":")) return !isForbiddenGeneratedImageAddress(host)
	return true
}

export type GeneratedImageDnsResolver = (
	hostname: string,
	type: "A" | "AAAA",
) => Promise<string[]>

export async function validateGeneratedImageUrl(
	raw: string,
	resolveDns: GeneratedImageDnsResolver = (hostname, type) => Deno.resolveDns(hostname, type),
): Promise<URL> {
	if (!isSafeGeneratedImageUrl(raw)) throw new Error("generated image URL is not allowed")
	const url = new URL(raw)
	const host = url.hostname.replace(/^\[|\]$/g, "")
	if (ipv4Bytes(host) || host.includes(":")) return url
	const lookups = await Promise.allSettled([
		resolveDns(host, "A"),
		resolveDns(host, "AAAA"),
	])
	const addresses = lookups.flatMap((result) => result.status === "fulfilled" ? result.value : [])
	if (addresses.length === 0) throw new Error("generated image host did not resolve")
	if (addresses.some(isForbiddenGeneratedImageAddress)) {
		throw new Error("generated image host resolved to a disallowed address")
	}
	return url
}

async function downloadGeneratedImageUrl(
	raw: string,
	signal?: AbortSignal,
): Promise<{ bytes: Uint8Array; mime: string; name: string }> {
	const started = Date.now()
	let url = await validateGeneratedImageUrl(raw)
	for (let redirects = 0;; redirects++) {
		const remaining = GENERATED_IMAGE_DOWNLOAD_TIMEOUT_MS - (Date.now() - started)
		if (remaining <= 0) throw new Error("generated image download timed out")
		const res = await fetchWithTimeout(url.href, { signal, redirect: "manual" }, remaining)
		if (REDIRECT_STATUSES.has(res.status)) {
			await res.body?.cancel().catch(() => {})
			const location = res.headers.get("location")
			if (!location) throw new Error("generated image redirect is missing a location")
			if (redirects >= MAX_GENERATED_IMAGE_REDIRECTS) {
				throw new Error("generated image URL redirected too many times")
			}
			url = await validateGeneratedImageUrl(new URL(location, url).href)
			continue
		}
		if (!res.ok) throw new Error(`failed to download generated image: HTTP ${res.status}`)
		const mime = (res.headers.get("content-type") ?? "image/png").split(";", 1)[0]
			.trim().toLowerCase()
		if (!SAFE_GENERATED_IMAGE_TYPES.has(mime)) {
			await res.body?.cancel().catch(() => {})
			throw new Error(`generated image has unsupported content type: ${mime}`)
		}
		const bodyRemaining = GENERATED_IMAGE_DOWNLOAD_TIMEOUT_MS - (Date.now() - started)
		if (bodyRemaining <= 0) throw new Error("generated image download timed out")
		return {
			bytes: await readResponseBody(res, MAX_CHAT_ASSET_BYTES, bodyRemaining, signal),
			mime,
			name: mime === "image/jpeg" ? "generated.jpg" : `generated.${mime.slice(6)}`,
		}
	}
}

async function runImageGeneration(
	prompt: string,
	assistant: ChatMessage,
	model: string,
	emit: EmitChatEvent,
	options: ChatRunOptions,
	forwarder: ChatForwarder,
): Promise<ChatMessage> {
	const path = "/api/chat/message"
	const started = Date.now()
	const resultRecorded = { value: false }
	// Stats are advisory; never let a stalled KV write delay upstream selection.
	void recordInferenceStart(model).catch(() => {})
	const res = await forwarder(
		syntheticInbound("/v1/images/generations", {
			model,
			prompt,
			n: 1,
			size: "1024x1024",
			response_format: "b64_json",
		}),
		chatStatsHooks(model, path, started, resultRecorded),
		{ signal: options.signal },
	)
	if (!res.ok) {
		void recordInferenceGatewayFailure(model, {
			started,
			method: "POST",
			path,
			status: res.status,
			consoleLog: false,
			skip: resultRecorded.value,
		}).catch(() => {})
		throw new Error(await res.text().catch(() => `HTTP ${res.status}`))
	}
	const data = await res.json().catch(() => null) as { data?: unknown[] } | null
	const first = data?.data?.[0]
	if (!first) throw new Error("empty image generation response")
	const img = await downloadGeneratedImage(first, options.signal)
	const asset = await createChatAsset({ ...img, kind: "generated_image" })
	await emit({ type: "asset", asset, messageId: assistant.id })
	return updateChatMessage(assistant.id, {
		status: "complete",
		model,
		content: [
			{ type: "text", text: prompt },
			{
				type: "asset",
				assetId: asset.id,
				kind: asset.kind,
				mime: asset.mime,
				name: asset.name,
				url: asset.url,
			},
		],
	})!
}

export async function sendChatMessage(
	input: SendChatInput,
	emit: EmitChatEvent,
	options: ChatRunOptions = {},
): Promise<void> {
	return defaultChatOrchestrator.send(input, emit, options)
}

export class ChatOrchestrator {
	#forwarder: ChatForwarder

	constructor(forwarder: ChatForwarder = forwardInference) {
		this.#forwarder = forwarder
	}

	async send(
		input: SendChatInput,
		emit: EmitChatEvent,
		options: ChatRunOptions = {},
	): Promise<void> {
		const mode = input.mode ?? "text"
		const model = normalizeModelId(input.model)
		if (!model) throw new Error("model is required and must be at most 512 characters")
		const imageModel = input.imageModel === undefined ? model : normalizeModelId(input.imageModel)
		if (!imageModel) throw new Error("imageModel must be at most 512 characters")
		const text = input.text?.trim() ?? ""
		if (!text && (!input.assetIds || input.assetIds.length === 0)) {
			throw new Error("message is empty")
		}
		if (mode === "image" && !text) {
			throw new Error("image prompt is required")
		}
		const userParts = await partsFromInput(text, input.assetIds)

		let conversation = input.conversationId ? getChatConversationDetail(input.conversationId) : null
		if (!conversation) {
			const conv = createChatConversation({
				title: titleFrom(text),
				model,
				systemPrompt: input.systemPrompt,
				mode,
				imageModel: input.imageModel,
			})
			conversation = { ...conv, messages: [] }
		} else {
			updateChatConversation(conversation.id, {
				model,
				systemPrompt: input.systemPrompt ?? conversation.systemPrompt,
				mode,
				imageModel: input.imageModel ?? conversation.imageModel,
				title: conversation.title === "新对话" ? titleFrom(text) : conversation.title,
			})
			conversation = getChatConversationDetail(conversation.id)!
		}
		await emit({ type: "conversation", conversation })

		const { runId, user, assistant } = startChatTurn({
			conversationId: conversation.id,
			runModel: mode === "image" ? imageModel : model,
			userContent: userParts,
			userModel: model,
			assistantModel: mode === "image" ? imageModel : model,
		})

		try {
			await emit({ type: "message", message: user })
			recordChatEvent(runId, "user_message", user)
			await emit({ type: "message", message: assistant })
			const done = mode === "image"
				? await runImageGeneration(
					text,
					assistant,
					imageModel,
					emit,
					options,
					this.#forwarder,
				)
				: await runTextCompletion(conversation.id, assistant, model, emit, options, this.#forwarder)
			finishChatRun(runId, "complete")
			recordChatEvent(runId, "assistant_message", done)
			await emit({ type: "done", runId, message: done })
		} catch (err) {
			if (isAbortError(err) || options.signal?.aborted) {
				const current = getChatMessage(assistant.id)
				const stopped = updateChatMessage(assistant.id, {
					status: "complete",
					content: current?.content ?? [{ type: "text", text: "" }],
				})
				finishChatRun(runId, "complete")
				await emit({ type: "stopped", runId, message: stopped ?? undefined })
				return
			}
			const message = err instanceof Error ? err.message : String(err)
			const failed = updateChatMessage(assistant.id, {
				status: "error",
				content: [{ type: "error", message }],
			})
			finishChatRun(runId, "error", message)
			await emit({ type: "error", runId, messageId: assistant.id, message })
			if (failed) await emit({ type: "done", runId, message: failed })
		}
	}

	async forwardV1ChatMessage(body: unknown, options: ForwardOptions = {}): Promise<Response> {
		const obj = body as { model?: unknown; messages?: unknown; stream?: unknown } | null
		if (!obj || typeof obj.model !== "string" || !Array.isArray(obj.messages)) {
			return new Response(
				JSON.stringify({
					error: { message: "model and messages are required", type: "invalid_request_error" },
				}),
				{
					status: 400,
					headers: { "content-type": "application/json" },
				},
			)
		}
		const model = normalizeModelId(obj.model)
		if (!model) {
			return new Response(
				JSON.stringify({
					error: { message: "model is too long or invalid", type: "invalid_request_error" },
				}),
				{ status: 400, headers: { "content-type": "application/json" } },
			)
		}
		const path = "/v1/chat/message"
		const started = Date.now()
		const resultRecorded = { value: false }
		// Stats are advisory; never let a stalled KV write delay upstream selection.
		void recordInferenceStart(model).catch(() => {})
		const res = await this.#forwarder(
			syntheticInbound("/v1/chat/completions", {
				...obj,
				stream: obj.stream === true,
			}),
			createForwardStatsHooks({
				started,
				method: "POST",
				path,
				requestedModel: model,
				resultRecorded,
			}),
			options,
		)
		if (res.status >= 400) {
			void recordInferenceGatewayFailure(model, {
				started,
				method: "POST",
				path,
				status: res.status,
				skip: resultRecorded.value,
			}).catch(() => {})
		}
		return res
	}
}

const defaultChatOrchestrator = new ChatOrchestrator()

export async function forwardV1ChatMessage(
	body: unknown,
	options: ForwardOptions = {},
): Promise<Response> {
	return defaultChatOrchestrator.forwardV1ChatMessage(body, options)
}
