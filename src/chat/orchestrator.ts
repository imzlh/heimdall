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
import { readResponseBody } from "../util/http.ts"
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
import { boundText, log } from "../util/log.ts"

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

/**
 * Wall-clock ceiling for one chat run, measured from the moment it is accepted.
 *
 * `STREAM_IDLE_TIMEOUT_MS` only bounds the *gap* between frames and is reset by
 * every one of them, so a provider that emits a single token just inside that
 * window streams for as long as it likes — writing a database row per delta the
 * whole time. This deadline is the bound that cannot be reset from outside: 15
 * minutes is far longer than any interactive completion (long reasoning answers
 * land in low single-digit minutes) while still guaranteeing a run releases its
 * upstream connection, its assistant row and its place in the conversation's
 * single-run ordering.
 */
const RUN_DEADLINE_MS = 15 * 60_000

/**
 * Ceiling on generated tokens per text completion.
 *
 * Without `max_tokens` the only limit on a completion is the provider's own, so
 * a looping or misconfigured model can bill an unbounded generation and append
 * to one assistant row indefinitely. 8k output tokens is well past a normal chat
 * answer (roughly 6000 English words) so honest replies are unaffected, while a
 * runaway generation now costs a fixed, known maximum.
 */
const MAX_COMPLETION_TOKENS = 8192

/**
 * Newest messages included in the `conversation` event that opens a send.
 *
 * The event is the client's resume snapshot, not the model's prompt, so it needs
 * a bound of its own: emitting the whole history made both the JSON parsing on
 * read and the bytes on the wire grow with the age of the conversation, on every
 * single message. This matches the store's own page ceiling, so a resuming
 * WebSocket client sees the same window a REST reader gets.
 */
const MAX_CONVERSATION_EVENT_MESSAGES = 200

/**
 * Post-completion diagnostics: run status and the event log.
 *
 * Separated from the completion itself because they are written *after* the
 * assistant message is already durable. A failure here must never be able to
 * turn a delivered answer into an error, so the default implementations are the
 * store writes and tests can substitute a failing one.
 */
export interface ChatRunBookkeeping {
	finishRun: (runId: string, status: "complete" | "error", error?: string) => void
	recordEvent: (runId: string, type: string, payload: unknown) => void
}

const defaultBookkeeping: ChatRunBookkeeping = {
	finishRun: finishChatRun,
	recordEvent: recordChatEvent,
}

export interface ChatOrchestratorOptions {
	/** Overridable so tests do not have to wait out the real deadline. */
	runDeadlineMs?: number
	bookkeeping?: ChatRunBookkeeping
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

/**
 * Context-window trimming bounds. History is read as a bounded newest-first page
 * and only the most recent turns keep inlined image bytes, so per-turn disk I/O
 * and request size stay flat as a conversation grows instead of scaling with it.
 */
const MAX_HISTORY_MESSAGES = 40
const MAX_HISTORY_TEXT_CHARS = 24_000
/** Only the newest N usable turns may inline image bytes as data URLs. */
const IMAGE_INLINE_RECENT_MESSAGES = 2
/** Hard cap on inlined images per request, independent of how they are spread. */
const MAX_INLINE_IMAGES = 4
/** Stand-in for an image dropped from the inlining window. */
const HISTORY_IMAGE_PLACEHOLDER = "[image]"

interface ImageInlineBudget {
	remaining: number
	/** Bounded per-build memo so one asset referenced twice is read once. */
	cache: Map<string, string>
}

async function toOpenAIContent(
	parts: ChatContentPart[],
	inline: boolean,
	budget?: ImageInlineBudget,
): Promise<OAIMessage["content"]> {
	const out: Array<
		{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }
	> = []
	for (const part of parts) {
		if (part.type === "text") {
			if (part.text) out.push({ type: "text", text: part.text })
		} else if (part.type === "asset" && part.mime.startsWith("image/")) {
			if (!inline || !budget || budget.remaining <= 0) {
				// Degrade instead of dropping so the turn keeps its shape for the model.
				out.push({ type: "text", text: HISTORY_IMAGE_PLACEHOLDER })
				continue
			}
			const cached = budget.cache.get(part.assetId)
			if (cached === undefined) budget.remaining--
			const url = cached ?? await assetDataUrl(part.assetId)
			if (cached === undefined) budget.cache.set(part.assetId, url)
			out.push({ type: "image_url", image_url: { url } })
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
	// Bounded read: the store returns the newest `limit` rows in ascending order,
	// so an old conversation never pulls its whole history into memory.
	// getChatConversationDetail finalizes stale streaming rows first.
	const detail = getChatConversationDetail(conversationId, { limit: MAX_HISTORY_MESSAGES })
	if (!detail) throw new Error("conversation not found")
	const messages: OAIMessage[] = []
	// The system prompt is trimming-exempt: it carries the run's instructions.
	if (detail.systemPrompt.trim()) {
		messages.push({ role: "system", content: detail.systemPrompt.trim() })
	}
	// After finalize-on-read, streaming should be rare; still skip true open streams
	// (e.g. the in-flight assistant created after this snapshot) and hard errors.
	const usable = detail.messages.filter((msg) =>
		msg.status !== "streaming" && msg.status !== "error" && msg.role !== "system"
	)
	// Character budget, newest-first. The newest turn is always kept even if it
	// alone exceeds the budget, otherwise the run would have no prompt at all.
	let start = usable.length > 0 ? usable.length - 1 : 0
	let chars = 0
	for (let i = usable.length - 1; i >= 0; i--) {
		const size = textOf(usable[i].content).length
		if (i < usable.length - 1 && chars + size > MAX_HISTORY_TEXT_CHARS) break
		chars += size
		start = i
	}
	const window = usable.slice(start)
	const budget: ImageInlineBudget = { remaining: MAX_INLINE_IMAGES, cache: new Map() }
	// Newest turns keep real image bytes; earlier ones degrade to a text placeholder.
	const inlineFrom = Math.max(0, window.length - IMAGE_INLINE_RECENT_MESSAGES)
	for (const [index, msg] of window.entries()) {
		if (msg.role === "assistant" && msg.content.some((p) => p.type === "asset")) {
			const text = textOf(msg.content)
			messages.push({
				role: "assistant",
				content: text || assistantAssetPlaceholder(msg.content),
			})
			continue
		}
		const content = await toOpenAIContent(msg.content, index >= inlineFrom, budget)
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
		// After `[DONE]` the stream is terminal: draining the decoder/parser tail
		// here would append content the provider already declared finished.
		if (!terminal) {
			const tail = decoder.decode()
			if (tail) { for (const event of parser.push(tail)) await consume(event) }
			if (!terminal) {
				const residual = parser.flush()
				if (residual) await consume(residual)
			}
		}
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

/** Bound for a failure sentence shown in the chat transcript. */
const MAX_CHAT_ERROR_CHARS = 400

/**
 * Turn a failed forward response into a sentence for the chat transcript.
 *
 * The gateway answers with a JSON error envelope, which is right for an API
 * client and wrong for a person: relaying the body verbatim puts
 * `{"error":{"message":"model is not found","type":"invalid_request_error"}}`
 * into the message bubble, where the reader has to parse JSON to learn what
 * went wrong. Every other error surface in the chat UI unwraps the envelope
 * before displaying it, so this path is the one that leaks raw machinery.
 *
 * Redacted and length-capped because the text is persisted on the message and
 * rendered in the browser, and an upstream body is not trusted input.
 */
async function chatFailureMessage(res: Response): Promise<string> {
	const fallback = `HTTP ${res.status}`
	const body = await res.text().catch(() => "")
	if (!body.trim()) return fallback
	let payload: unknown
	try {
		payload = JSON.parse(body)
	} catch {
		// A non-JSON body is already human-readable prose.
		return boundText(body.trim(), MAX_CHAT_ERROR_CHARS) || fallback
	}
	const record = payload && typeof payload === "object"
		? payload as Record<string, unknown>
		: undefined
	const error = record?.error
	const candidates = [
		typeof error === "object" && error !== null
			? (error as Record<string, unknown>).message
			: undefined,
		typeof error === "string" ? error : undefined,
		record?.message,
	]
	for (const candidate of candidates) {
		if (typeof candidate === "string" && candidate.trim()) {
			return boundText(candidate.trim(), MAX_CHAT_ERROR_CHARS)
		}
	}
	return fallback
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
			max_tokens: MAX_COMPLETION_TOKENS,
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
		throw new Error(await chatFailureMessage(res))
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

/** A URL whose host was validated together with the exact addresses we may connect to. */
interface ValidatedImageTarget {
	url: URL
	/** Literal-IP hosts pin to themselves; hostnames pin to their validated A/AAAA records. */
	addresses: string[]
}

/** Bound on how many resolved addresses we will attempt, to keep failures cheap. */
const MAX_PINNED_ADDRESSES = 4

async function resolveValidatedImageTarget(
	raw: string,
	resolveDns: GeneratedImageDnsResolver,
): Promise<ValidatedImageTarget> {
	if (!isSafeGeneratedImageUrl(raw)) throw new Error("generated image URL is not allowed")
	const url = new URL(raw)
	const host = url.hostname.replace(/^\[|\]$/g, "")
	// A literal IP is already its own pin: isSafeGeneratedImageUrl vetted it and
	// there is no name resolution left that an attacker could flip.
	if (ipv4Bytes(host) || host.includes(":")) return { url, addresses: [host] }
	const lookups = await Promise.allSettled([
		resolveDns(host, "A"),
		resolveDns(host, "AAAA"),
	])
	const addresses = lookups.flatMap((result) => result.status === "fulfilled" ? result.value : [])
	if (addresses.length === 0) throw new Error("generated image host did not resolve")
	if (addresses.some(isForbiddenGeneratedImageAddress)) {
		throw new Error("generated image host resolved to a disallowed address")
	}
	return { url, addresses: addresses.slice(0, MAX_PINNED_ADDRESSES) }
}

export async function validateGeneratedImageUrl(
	raw: string,
	resolveDns: GeneratedImageDnsResolver = (hostname, type) => Deno.resolveDns(hostname, type),
): Promise<URL> {
	return (await resolveValidatedImageTarget(raw, resolveDns)).url
}

/**
 * Minimal duplex surface we need from a TLS connection. Narrower than
 * `Deno.TlsConn` so tests can inject a fake without a real socket.
 */
export interface PinnedConnection {
	readable: ReadableStream<Uint8Array>
	writable: WritableStream<Uint8Array>
	remoteAddr: Deno.Addr
	close(): void
}

/**
 * Connects to `ip` while presenting `hostname` for SNI/certificate validation.
 * This is the seam that makes IP pinning testable.
 */
export type PinnedTlsConnector = (
	ip: string,
	port: number,
	hostname: string,
) => Promise<PinnedConnection>

/**
 * Pin the connection to an already-validated IP.
 *
 * `fetch()` would perform its own DNS lookup, so the address we validated and the
 * address we connect to could differ (DNS rebinding). Connecting the TCP socket
 * directly to the validated IP and only then starting TLS with the original
 * hostname keeps SNI and certificate verification fully intact — unlike rewriting
 * the URL to the IP and overriding `Host`, which breaks certificate validation.
 */
const defaultPinnedTlsConnector: PinnedTlsConnector = async (ip, port, hostname) => {
	const tcp = await Deno.connect({ hostname: ip, port, transport: "tcp" })
	try {
		return await Deno.startTls(tcp, { hostname, alpnProtocols: ["http/1.1"] })
	} catch (err) {
		try {
			tcp.close()
		} catch {
			// startTls may already own and have closed the socket.
		}
		throw err
	}
}

const MAX_PINNED_HEADER_BYTES = 64 * 1024

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
	const out = new Uint8Array(a.length + b.length)
	out.set(a, 0)
	out.set(b, a.length)
	return out
}

function indexOfDoubleCrlf(bytes: Uint8Array): number {
	for (let i = 3; i < bytes.length; i++) {
		if (bytes[i] === 10 && bytes[i - 1] === 13 && bytes[i - 2] === 10 && bytes[i - 3] === 13) {
			return i + 1
		}
	}
	return -1
}

/** Read one chunk, failing closed on the shared download deadline or caller abort. */
async function readWithDeadline(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	deadline: number,
	signal?: AbortSignal,
): Promise<Uint8Array | null> {
	const remaining = deadline - Date.now()
	if (remaining <= 0) throw new Error("generated image download timed out")
	if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
	let timer: ReturnType<typeof setTimeout> | undefined
	let onAbort: (() => void) | undefined
	try {
		const { done, value } = await Promise.race([
			reader.read(),
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error("generated image download timed out")),
					remaining,
				)
				if (!signal) return
				onAbort = () => reject(new DOMException("Aborted", "AbortError"))
				signal.addEventListener("abort", onAbort, { once: true })
			}),
		])
		return done ? null : (value ?? new Uint8Array())
	} finally {
		if (timer) clearTimeout(timer)
		if (onAbort) signal?.removeEventListener("abort", onAbort)
	}
}

interface PinnedHead {
	status: number
	headers: Headers
	rest: Uint8Array
}

async function readPinnedHead(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	initial: Uint8Array,
	deadline: number,
	signal?: AbortSignal,
): Promise<PinnedHead> {
	let buffer = initial
	let split = indexOfDoubleCrlf(buffer)
	while (split < 0) {
		if (buffer.length > MAX_PINNED_HEADER_BYTES) {
			throw new Error("generated image response headers are too large")
		}
		const chunk = await readWithDeadline(reader, deadline, signal)
		if (chunk === null) throw new Error("generated image response ended before headers")
		buffer = concatBytes(buffer, chunk)
		split = indexOfDoubleCrlf(buffer)
	}
	const head = new TextDecoder("latin1").decode(buffer.subarray(0, split))
	const rest = buffer.subarray(split)
	const lines = head.split("\r\n").filter((line) => line.length > 0)
	const statusMatch = /^HTTP\/1\.[01] (\d{3})/.exec(lines[0] ?? "")
	if (!statusMatch) throw new Error("generated image response has an invalid status line")
	const headers = new Headers()
	for (const line of lines.slice(1)) {
		const idx = line.indexOf(":")
		if (idx <= 0) continue
		try {
			headers.append(line.slice(0, idx).trim(), line.slice(idx + 1).trim())
		} catch {
			// Ignore individual header names/values the platform rejects.
		}
	}
	return { status: Number(statusMatch[1]), headers, rest }
}

/** Body framing for `content-length` / read-until-EOF responses. */
async function* identityBody(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	initial: Uint8Array,
	length: number | undefined,
	deadline: number,
	close: () => void,
	signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
	try {
		let sent = 0
		if (initial.length > 0) {
			const first = length === undefined ? initial : initial.subarray(0, length)
			sent += first.length
			if (first.length > 0) yield first
		}
		while (length === undefined || sent < length) {
			const chunk = await readWithDeadline(reader, deadline, signal)
			if (chunk === null) break
			const slice = length === undefined ? chunk : chunk.subarray(0, length - sent)
			sent += slice.length
			if (slice.length > 0) yield slice
		}
	} finally {
		close()
	}
}

async function* chunkedBody(
	reader: ReadableStreamDefaultReader<Uint8Array>,
	initial: Uint8Array,
	deadline: number,
	close: () => void,
	signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
	try {
		let buffer = initial
		const pull = async (): Promise<boolean> => {
			const chunk = await readWithDeadline(reader, deadline, signal)
			if (chunk === null) return false
			buffer = concatBytes(buffer, chunk)
			return true
		}
		while (true) {
			let nl = buffer.indexOf(10)
			while (nl < 0) {
				if (buffer.length > MAX_PINNED_HEADER_BYTES) {
					throw new Error("generated image chunk header is too large")
				}
				if (!(await pull())) throw new Error("generated image chunked body ended early")
				nl = buffer.indexOf(10)
			}
			const sizeLine = new TextDecoder("latin1").decode(buffer.subarray(0, nl)).trim()
			const hex = sizeLine.split(";", 1)[0].trim()
			if (!/^[0-9a-fA-F]+$/.test(hex)) {
				throw new Error("generated image chunked body has an invalid chunk size")
			}
			const size = Number.parseInt(hex, 16)
			if (size > MAX_CHAT_ASSET_BYTES) {
				throw new Error(`generated image exceeds ${MAX_CHAT_ASSET_BYTES} bytes`)
			}
			buffer = buffer.subarray(nl + 1)
			if (size === 0) return
			while (buffer.length < size + 2) {
				if (!(await pull())) throw new Error("generated image chunked body ended early")
			}
			yield buffer.subarray(0, size)
			buffer = buffer.subarray(size + 2)
		}
	} finally {
		close()
	}
}

/**
 * Perform a single GET against a pinned IP and return it as a `Response`.
 * Redirects are never followed here; the caller re-validates each hop.
 */
async function pinnedHttpsGet(
	target: ValidatedImageTarget,
	deadline: number,
	connect: PinnedTlsConnector,
	signal?: AbortSignal,
): Promise<Response> {
	const port = target.url.port ? Number(target.url.port) : 443
	let lastError: unknown
	for (const address of target.addresses) {
		// Re-check immediately before connecting: the address set may have been
		// carried across a redirect hop, and this is the value we actually dial.
		if (isForbiddenGeneratedImageAddress(address)) {
			lastError = new Error("generated image host resolved to a disallowed address")
			continue
		}
		if (Date.now() >= deadline) throw new Error("generated image download timed out")
		let conn: PinnedConnection
		try {
			conn = await connect(address, port, target.url.hostname)
		} catch (err) {
			if (isAbortError(err)) throw err
			lastError = err
			continue
		}
		let closed = false
		const close = () => {
			if (closed) return
			closed = true
			try {
				conn.close()
			} catch {
				// Already closed by the peer or a failed handshake.
			}
		}
		try {
			// Defence in depth: if the platform reports the peer address, confirm the
			// socket really landed on an allowed address before sending the request.
			const remote = conn.remoteAddr
			if (remote.transport === "tcp" || remote.transport === "udp") {
				if (isForbiddenGeneratedImageAddress(remote.hostname)) {
					throw new Error("generated image connection landed on a disallowed address")
				}
			}
			const host = target.url.host
			const path = `${target.url.pathname}${target.url.search}` || "/"
			const request = `GET ${path} HTTP/1.1\r\nhost: ${host}\r\n` +
				"accept: image/*\r\naccept-encoding: identity\r\nconnection: close\r\n\r\n"
			const writer = conn.writable.getWriter()
			try {
				await writer.write(new TextEncoder().encode(request))
			} finally {
				writer.releaseLock()
			}
			const reader = conn.readable.getReader()
			let head = await readPinnedHead(reader, new Uint8Array(), deadline, signal)
			// Skip interim 1xx responses (e.g. 103 Early Hints).
			while (head.status >= 100 && head.status < 200) {
				head = await readPinnedHead(reader, head.rest, deadline, signal)
			}
			if (head.status < 200 || head.status > 599) {
				throw new Error(`generated image response has an unsupported status ${head.status}`)
			}
			const encoding = (head.headers.get("content-encoding") ?? "identity").toLowerCase()
			if (encoding !== "identity") {
				throw new Error(`generated image response used unsupported encoding: ${encoding}`)
			}
			const chunked = (head.headers.get("transfer-encoding") ?? "").toLowerCase()
				.split(",").map((token) => token.trim()).includes("chunked")
			const declared = head.headers.get("content-length")
			const length = declared !== null && /^\d+$/.test(declared) ? Number(declared) : undefined
			const bodyless = head.status === 204 || head.status === 304
			const body = bodyless ? null : ReadableStream.from(
				chunked
					? chunkedBody(reader, head.rest, deadline, close, signal)
					: identityBody(reader, head.rest, length, deadline, close, signal),
			)
			if (bodyless) close()
			return new Response(body, { status: head.status, headers: head.headers })
		} catch (err) {
			close()
			throw err
		}
	}
	throw lastError instanceof Error
		? lastError
		: new Error("generated image host could not be reached")
}

export interface GeneratedImageDownloadDeps {
	resolveDns?: GeneratedImageDnsResolver
	connect?: PinnedTlsConnector
}

async function downloadGeneratedImageUrl(
	raw: string,
	signal?: AbortSignal,
	deps: GeneratedImageDownloadDeps = {},
): Promise<{ bytes: Uint8Array; mime: string; name: string }> {
	const resolveDns = deps.resolveDns ??
		((hostname, type) => Deno.resolveDns(hostname, type))
	const connect = deps.connect ?? defaultPinnedTlsConnector
	const deadline = Date.now() + GENERATED_IMAGE_DOWNLOAD_TIMEOUT_MS
	let target = await resolveValidatedImageTarget(raw, resolveDns)
	for (let redirects = 0;; redirects++) {
		const res = await pinnedHttpsGet(target, deadline, connect, signal)
		if (REDIRECT_STATUSES.has(res.status)) {
			await res.body?.cancel().catch(() => {})
			const location = res.headers.get("location")
			if (!location) throw new Error("generated image redirect is missing a location")
			if (redirects >= MAX_GENERATED_IMAGE_REDIRECTS) {
				throw new Error("generated image URL redirected too many times")
			}
			target = await resolveValidatedImageTarget(new URL(location, target.url).href, resolveDns)
			continue
		}
		if (!res.ok) throw new Error(`failed to download generated image: HTTP ${res.status}`)
		const mime = (res.headers.get("content-type") ?? "image/png").split(";", 1)[0]
			.trim().toLowerCase()
		if (!SAFE_GENERATED_IMAGE_TYPES.has(mime)) {
			await res.body?.cancel().catch(() => {})
			throw new Error(`generated image has unsupported content type: ${mime}`)
		}
		const bodyRemaining = deadline - Date.now()
		if (bodyRemaining <= 0) throw new Error("generated image download timed out")
		return {
			bytes: await readResponseBody(res, MAX_CHAT_ASSET_BYTES, bodyRemaining, signal),
			mime,
			name: mime === "image/jpeg" ? "generated.jpg" : `generated.${mime.slice(6)}`,
		}
	}
}

/** Test seam: exercises the full validate → pin → download path with fakes. */
export function downloadGeneratedImageUrlForTesting(
	raw: string,
	deps: GeneratedImageDownloadDeps,
	signal?: AbortSignal,
): Promise<{ bytes: Uint8Array; mime: string; name: string }> {
	return downloadGeneratedImageUrl(raw, signal, deps)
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
		// `size` is deliberately omitted so each provider applies its own default.
		// Sending a fixed dimension makes generation fail outright on any provider
		// whose model does not accept it: one upstream serves only a fixed set of
		// aspect ratios and rejected 1024x1024 for every request, which made image
		// generation look unsupported when the model worked fine unconstrained.
		// OpenAI treats the field as optional and defaults to 1024x1024 anyway, so
		// omitting it loses nothing there.
		syntheticInbound("/v1/images/generations", {
			model,
			prompt,
			n: 1,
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
		throw new Error(await chatFailureMessage(res))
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
	#runDeadlineMs: number
	#bookkeeping: ChatRunBookkeeping

	constructor(forwarder: ChatForwarder = forwardInference, options: ChatOrchestratorOptions = {}) {
		this.#forwarder = forwarder
		this.#runDeadlineMs = options.runDeadlineMs ?? RUN_DEADLINE_MS
		this.#bookkeeping = options.bookkeeping ?? defaultBookkeeping
	}

	/**
	 * Accept one turn, bounded by a wall-clock deadline.
	 *
	 * The deadline aborts through the same signal a client `stop` uses, so a run
	 * that overruns is finalized by the existing abort path: partial text is kept
	 * and exactly one terminal event is emitted. That keeps the deadline from
	 * being a second way to end a run, which is how double terminals appear.
	 */
	async send(
		input: SendChatInput,
		emit: EmitChatEvent,
		options: ChatRunOptions = {},
	): Promise<void> {
		const deadline = new AbortController()
		const timer = setTimeout(() => deadline.abort(), this.#runDeadlineMs)
		const external = options.signal
		const onExternalAbort = () => deadline.abort()
		external?.addEventListener("abort", onExternalAbort, { once: true })
		if (external?.aborted) deadline.abort()
		try {
			return await this.#run(input, emit, { ...options, signal: deadline.signal })
		} finally {
			clearTimeout(timer)
			external?.removeEventListener("abort", onExternalAbort)
		}
	}

	/**
	 * Record run status and the event log without letting a failure here undo work
	 * that is already durable. These are diagnostics written after the assistant
	 * message has been committed; a full disk or a busy database must not be able
	 * to convert a delivered completion into an error.
	 */
	#book(action: () => void, context: string, runId: string): void {
		try {
			action()
		} catch (err) {
			log.warn("chat run bookkeeping failed", {
				context,
				runId,
				error: err instanceof Error ? err.message : String(err),
			})
		}
	}

	async #run(
		input: SendChatInput,
		emit: EmitChatEvent,
		options: ChatRunOptions = {},
	): Promise<void> {
		const mode = input.mode ?? "text"
		const model = normalizeModelId(input.model)
		if (!model) throw new Error("model is required and must be at most 512 characters")
		const requestedImageModel = input.imageModel === undefined
			? undefined
			: normalizeModelId(input.imageModel)
		if (input.imageModel !== undefined && !requestedImageModel) {
			throw new Error("imageModel must be at most 512 characters")
		}
		const text = input.text?.trim() ?? ""
		if (!text && (!input.assetIds || input.assetIds.length === 0)) {
			throw new Error("message is empty")
		}
		if (mode === "image" && !text) {
			throw new Error("image prompt is required")
		}
		const userParts = await partsFromInput(text, input.assetIds)

		// One bounded read serves existence, settings and the client's resume
		// snapshot. Reading the conversation twice with no page limit meant every
		// message was loaded and JSON-parsed twice per send, so the cost of sending
		// one message grew with the age of the conversation.
		let conversation = input.conversationId
			? getChatConversationDetail(input.conversationId, {
				limit: MAX_CONVERSATION_EVENT_MESSAGES,
			})
			: null
		// A named conversation that does not exist is a client error, not licence to
		// invent one. Silently creating a fresh conversation left the client
		// appending to an id the server had replaced: its next send targeted a
		// conversation it never saw, and the turn it thought it had stored was
		// somewhere else. The REST routes 404 the same case.
		if (input.conversationId && !conversation) throw new Error("conversation not found")
		// One effective value drives both the run and what we persist, so the stored
		// `imageModel` always reflects the model actually used. Falling back to the
		// conversation's saved value keeps an explicit earlier choice from being lost
		// when a client omits the field.
		const imageModel = requestedImageModel ??
			normalizeModelId(conversation?.imageModel) ?? model
		if (!conversation) {
			const conv = createChatConversation({
				title: titleFrom(text),
				model,
				systemPrompt: input.systemPrompt,
				mode,
				imageModel,
			})
			conversation = { ...conv, messages: [] }
		} else {
			const updated = updateChatConversation(conversation.id, {
				model,
				systemPrompt: input.systemPrompt ?? conversation.systemPrompt,
				mode,
				imageModel,
				title: conversation.title === "新对话" ? titleFrom(text) : conversation.title,
			})
			if (!updated) throw new Error("conversation not found")
			// Reuse the page already in hand rather than re-reading every message to
			// pick up fields we just wrote.
			conversation = { ...updated, messages: conversation.messages }
		}
		await emit({ type: "conversation", conversation })

		const { runId, user, assistant } = startChatTurn({
			conversationId: conversation.id,
			runModel: mode === "image" ? imageModel : model,
			userContent: userParts,
			userModel: model,
			assistantModel: mode === "image" ? imageModel : model,
		})

		// Terminal events are single-writer: once one is emitted, the catch below
		// must not emit a second one (for example when `emit` itself throws).
		let terminalEmitted = false
		try {
			await emit({ type: "message", message: user })
			this.#book(() => this.#bookkeeping.recordEvent(runId, "user_message", user), "user", runId)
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
			// The completion is durable from here. Claim the terminal before any
			// bookkeeping so a failure while recording it cannot fall into the error
			// branch and overwrite the answer that was already written.
			terminalEmitted = true
			this.#book(() => this.#bookkeeping.finishRun(runId, "complete"), "finish", runId)
			this.#book(
				() => this.#bookkeeping.recordEvent(runId, "assistant_message", done),
				"assistant",
				runId,
			)
			await emit({ type: "done", runId, message: done })
		} catch (err) {
			if (terminalEmitted) throw err
			if (isAbortError(err) || options.signal?.aborted) {
				const current = getChatMessage(assistant.id)
				const stopped = updateChatMessage(assistant.id, {
					status: "complete",
					content: current?.content ?? [{ type: "text", text: "" }],
				})
				terminalEmitted = true
				this.#book(() => this.#bookkeeping.finishRun(runId, "complete"), "finish", runId)
				await emit({ type: "stopped", runId, message: stopped ?? undefined })
				return
			}
			const message = err instanceof Error ? err.message : String(err)
			const failed = updateChatMessage(assistant.id, {
				status: "error",
				content: [{ type: "error", message }],
			})
			terminalEmitted = true
			this.#book(() => this.#bookkeeping.finishRun(runId, "error", message), "finish", runId)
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
