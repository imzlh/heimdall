import type {
	ChatAsset,
	ChatContentPart,
	ChatMessage,
	ChatServerEvent,
	ChatTextPart,
} from "../types/chat.ts"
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
import { getImageModels } from "../core/models/discovery.ts"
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
 * Tool-call rounds allowed in one text run.
 *
 * Each round is a fresh upstream completion whose prompt carries every previous
 * round's text plus the tool transcript, so an unbounded loop bills a growing
 * request over and over with nothing to show for it. Three rounds is enough for
 * the answers this tool exists to produce — a picture, a comment on it, and a
 * second picture — and past that the model is not making progress. Exceeding it
 * withdraws the tool for the rest of the run rather than failing, so the reader
 * still receives whatever the model has to say.
 */
const MAX_IMAGE_TOOL_ROUNDS = 3

/**
 * Images generated in one text run.
 *
 * Independent of the round cap because one round may request several images at
 * once: without this, a single round of parallel tool calls could generate as
 * many images as the model cared to ask for, each one a full upstream generation
 * and up to MAX_CHAT_ASSET_BYTES on disk. Four is the same ceiling the history
 * builder inlines (`MAX_INLINE_IMAGES`), so no run can produce more images than
 * the next turn is able to show the model.
 */
const MAX_TOOL_GENERATED_IMAGES = 4

/**
 * Tool calls honoured from a single round.
 *
 * A malformed or adversarial upstream can put an arbitrary number of entries in
 * one `tool_calls` array. The protocol requires a `tool` reply for every call id
 * we acknowledge, so an unbounded array becomes an unbounded set of messages
 * carried in every subsequent round's prompt. Calls past this are dropped before
 * the transcript is built, which keeps the request shape sound.
 */
const MAX_TOOL_CALLS_PER_ROUND = 4

/**
 * Accumulated JSON argument characters per tool call.
 *
 * `function.arguments` arrives as fragments that are concatenated, so a provider
 * that never stops sending them would grow one string without limit while the
 * stream stays inside its idle timeout. The only argument this tool takes is an
 * image prompt, which no honest caller writes 32k characters of.
 */
const MAX_TOOL_ARGUMENT_CHARS = 32_768

/** Bound for a tool-failure reason handed back to the model. */
const MAX_TOOL_ERROR_CHARS = 200

/**
 * Bound for the generation prompt stored alongside a generated image.
 *
 * It is persisted on the asset row and replayed into every later request built
 * from the conversation, so an unbounded prompt would grow both the store and
 * each subsequent request without limit. Long enough to hold a genuinely
 * detailed image description, which is what the tool asks the model for.
 */
const MAX_ASSET_PROMPT_CHARS = 600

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
	/**
	 * Models that can actually generate an image. Injectable so a test can state
	 * the capability directly instead of standing up channels and capability
	 * records to drive the cached catalog.
	 */
	imageModels?: (chatModel?: string) => Promise<string[]>
}

export type ChatForwarder = (
	inbound: InboundRequest,
	hooks?: ForwardHooks,
	options?: ForwardOptions,
) => Promise<Response>

interface OAIToolCall {
	id: string
	type: "function"
	function: { name: string; arguments: string }
}

/**
 * One prompt message. `tool_calls` and `tool_call_id` exist only for the
 * in-memory tool transcript a run builds between rounds; nothing here is ever
 * persisted as a chat message, because `ChatContentPart` has no shape for a tool
 * call and inventing one would change the stored schema and every renderer.
 */
interface OAIMessage {
	role: "system" | "user" | "assistant" | "tool"
	content:
		| string
		| Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }>
	tool_calls?: OAIToolCall[]
	tool_call_id?: string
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

/**
 * Render an assistant turn as text, keeping its parts in order.
 *
 * Neither protocol lets an assistant message carry an image, so a turn that
 * illustrated itself has to be described rather than reproduced. Describing it
 * in place is what matters: flattening the turn to its prose alone leaves no
 * trace that an image was ever produced, and a model reviewing its own answer
 * then contradicts it — offering to draw what it already drew, or losing track of
 * which paragraph the picture belonged to.
 *
 * A generated image carries the prompt it came from, which is the one thing that
 * makes the marker actionable: asked to revise, the model can see what it asked
 * for last time. An uploaded attachment has no prompt, so it is named by kind.
 */
function assistantTurnText(parts: ChatContentPart[]): string {
	const chunks: string[] = []
	for (const part of parts) {
		if (part.type === "text") {
			if (part.text) chunks.push(part.text)
			continue
		}
		if (part.type !== "asset") continue
		if (part.kind === "generated_image") {
			chunks.push(
				part.prompt
					? `[你在此处生成了一张图片，提示词：${part.prompt}]`
					: "[你在此处生成了一张图片]",
			)
			continue
		}
		chunks.push(part.mime.startsWith("image/") ? "[图片]" : `[${part.mime}]`)
	}
	// Never empty: an assistant turn with no content at all would be dropped from
	// the history, and the exchange would read as if the model never replied.
	return chunks.join("\n\n").trim() || "[无内容]"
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
		const msg = usable[i]
		// Measured as it will actually be sent. An assistant turn that illustrated
		// itself is rendered with a marker per image, so counting its prose alone
		// would understate it and let the window exceed the budget it enforces.
		const size = msg.role === "assistant" && msg.content.some((p) => p.type === "asset")
			? assistantTurnText(msg.content).length
			: textOf(msg.content).length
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
			// Rendered in place rather than reduced to its prose, so the model can see
			// where in its own answer each image belonged and what it depicted.
			messages.push({ role: "assistant", content: assistantTurnText(msg.content) })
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
 * A tool call assembled out of streamed fragments.
 *
 * `id` and `name` arrive once, on the fragment that opens the call; `arguments`
 * arrives as string pieces that concatenate into JSON. Keeping them separate
 * from the parsed arguments means a call whose JSON never becomes valid is still
 * identifiable, which is what lets the run answer it with an error result
 * instead of stalling the model on a call it never hears back about.
 */
interface AccumulatedToolCall {
	id: string
	name: string
	arguments: string
}

interface OpenAIStreamResult {
	text: string
	toolCalls: AccumulatedToolCall[]
	finishReason: string | null
}

/** Fragment shape used by every OpenAI-compatible upstream for a streamed call. */
interface StreamedToolCallFragment {
	index?: number
	id?: string
	type?: string
	function?: { name?: string; arguments?: string }
}

/**
 * Merge one streamed `delta.tool_calls` array into the run's accumulator.
 *
 * Fragments are keyed by `index` rather than by array position: a provider may
 * send only the entries that changed in a given chunk, so position within the
 * delta says nothing about which call is being extended. Dropping the key and
 * appending would splice two parallel calls' arguments into one unparseable
 * string.
 */
function accumulateToolCallFragments(
	into: Map<number, AccumulatedToolCall>,
	fragments: StreamedToolCallFragment[],
): void {
	for (const fragment of fragments) {
		const index = typeof fragment.index === "number" && Number.isInteger(fragment.index)
			? fragment.index
			: 0
		let entry = into.get(index)
		if (!entry) {
			// Bounded so a provider cannot open unlimited parallel calls; the round
			// cap below trims what survives, and this keeps the map itself finite.
			if (into.size >= MAX_TOOL_CALLS_PER_ROUND) continue
			entry = { id: "", name: "", arguments: "" }
			into.set(index, entry)
		}
		if (typeof fragment.id === "string" && fragment.id && !entry.id) entry.id = fragment.id
		const name = fragment.function?.name
		if (typeof name === "string" && name && !entry.name) entry.name = name
		const args = fragment.function?.arguments
		if (typeof args === "string" && args) {
			// Truncating rather than throwing keeps a runaway argument stream from
			// failing a run that has already produced usable text and images; the
			// resulting JSON simply fails to parse and the call gets an error result.
			if (entry.arguments.length < MAX_TOOL_ARGUMENT_CHARS) {
				entry.arguments += args.slice(0, MAX_TOOL_ARGUMENT_CHARS - entry.arguments.length)
			}
		}
	}
}

/** Order calls by their provider-assigned index so the transcript is stable. */
function orderedToolCalls(calls: Map<number, AccumulatedToolCall>): AccumulatedToolCall[] {
	return [...calls.entries()]
		.sort((a, b) => a[0] - b[0])
		.map(([, call]) => call)
		.filter((call) => call.name)
		.slice(0, MAX_TOOL_CALLS_PER_ROUND)
}

/**
 * Parse an OpenAI chat SSE body. Accumulates assistant text once in `full` and
 * invokes `onDelta(delta, fullSoFar)` for each content delta. The returned text
 * is the sole source of truth for the round's completion text.
 *
 * Tool calls are accumulated alongside the text: a stream that carries them and
 * is read for `delta.content` alone looks like an empty completion, so the model's
 * request for an image would be silently discarded and the run would fail on text
 * it never actually sent.
 */
async function parseOpenAIStream(
	res: Response,
	onDelta: (delta: string, fullSoFar: string) => void | Promise<void>,
	signal?: AbortSignal,
): Promise<OpenAIStreamResult> {
	if (!res.body) throw new Error("upstream returned empty stream")
	const reader = res.body.getReader()
	const abort = () => void reader.cancel().catch(() => {})
	if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
	signal?.addEventListener("abort", abort, { once: true })
	const decoder = new TextDecoder()
	const parser = new SseParser()
	let full = ""
	const toolCalls = new Map<number, AccumulatedToolCall>()
	let finishReason: string | null = null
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
			const choice = chunk.choices?.[0]
			const delta = choice?.delta?.content
			if (typeof delta === "string" && delta.length > 0) {
				full += delta
				await onDelta(delta, full)
			}
			const fragments = choice?.delta?.tool_calls
			if (Array.isArray(fragments)) {
				accumulateToolCallFragments(toolCalls, fragments as StreamedToolCallFragment[])
			}
			const finish = choice?.finish_reason
			if (typeof finish === "string" && finish) finishReason = finish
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
		return { text: full, toolCalls: orderedToolCalls(toolCalls), finishReason }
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

/**
 * Tool calls from a non-streamed completion body.
 *
 * A run always asks for `stream: true`, but an upstream is free to answer with a
 * single JSON body anyway (and the gateway's own protocol conversion may produce
 * one). Reading calls only from the streaming path would make the tool work or
 * not depending on how the provider chose to frame its reply.
 */
function extractToolCalls(data: unknown): AccumulatedToolCall[] {
	const obj = data as {
		choices?: Array<{ message?: { tool_calls?: unknown } }>
	} | null
	const raw = obj?.choices?.[0]?.message?.tool_calls
	if (!Array.isArray(raw)) return []
	const out: AccumulatedToolCall[] = []
	for (const entry of raw.slice(0, MAX_TOOL_CALLS_PER_ROUND)) {
		const call = entry as { id?: unknown; function?: { name?: unknown; arguments?: unknown } }
		const name = call.function?.name
		if (typeof name !== "string" || !name) continue
		const args = call.function?.arguments
		out.push({
			id: typeof call.id === "string" ? call.id : "",
			name,
			arguments: typeof args === "string" ? args.slice(0, MAX_TOOL_ARGUMENT_CHARS) : "",
		})
	}
	return out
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

/** Name the model calls; also the key the tool result is matched back on. */
const GENERATE_IMAGE_TOOL = "generate_image"

/**
 * The `generate_image` tool as the model sees it.
 *
 * The description states that the image is already displayed, because a model
 * told only that generation succeeded writes its follow-up prose as if the
 * reader cannot see the result — describing the picture in words, offering to
 * send it, or asking whether it arrived. It also has no way to attach an image
 * itself, so a model that believes delivery is still its job will try to emit a
 * URL or base64 blob into the answer text.
 */
const generateImageTool = {
	type: "function" as const,
	function: {
		name: GENERATE_IMAGE_TOOL,
		description:
			"Generate an image from a text prompt and place it inline in your reply at this point. " +
			"The image is rendered for the user as soon as it is generated, so it is already " +
			"visible to them: do not describe it as if they cannot see it, do not restate its " +
			"contents at length, and never attempt to send image data or a link yourself. " +
			// Left to itself a model will write a markdown image around whatever
			// identifier it can find. That renders as a real <img> against a host it
			// invented, so the reader gets a broken image where one already worked.
			"Do not write markdown image syntax, a URL, or any reference to the image: it is " +
			"already in place and writing one produces a second, broken image. " +
			"Continue your reply normally after calling this. " +
			// A model that invents a placeholder such as "[image generated: ...]" after a
			// failure reads as success to the user, who then sees prose describing a
			// picture that is not there and has no way to tell why.
			"If the result reports ok:false, no image exists: say plainly that the image " +
			"could not be generated and why, and never write a placeholder or a description " +
			"standing in for one. " +
			// Without this a model that wants to revise tends to resend its whole answer,
			// and the reply is stored twice over with the image stranded in the middle.
			"Text you already wrote before this call is kept, so continue from where you " +
			"left off rather than repeating it.",
		parameters: {
			type: "object",
			properties: {
				prompt: {
					type: "string",
					description: "A detailed, self-contained description of the image to generate. " +
						"It is used verbatim and has no access to the conversation, so include " +
						"every relevant subject, style and composition detail.",
				},
			},
			required: ["prompt"],
			additionalProperties: false,
		},
	},
}

/**
 * Models that answered 4xx to a request carrying `tools`.
 *
 * The cap exists because the key is a client-supplied model id: without it, a
 * caller sending a fresh random model on every request would grow this set for
 * the lifetime of the process. 64 is far more distinct models than a deployment
 * routes through chat, so in practice nothing is ever evicted; when it is, the
 * only cost is one wasted tools attempt that the fallback already handles.
 */
const MAX_TOOL_REJECTING_MODELS = 64

class ToolRejectingModels {
	#models = new Set<string>()

	has(model: string): boolean {
		return this.#models.has(model)
	}

	record(model: string): void {
		if (this.#models.has(model)) return
		if (this.#models.size >= MAX_TOOL_REJECTING_MODELS) {
			const oldest = this.#models.values().next().value
			if (oldest !== undefined) this.#models.delete(oldest)
		}
		this.#models.add(model)
		log.info("model rejected the image tool; future chat runs will omit it", { model })
	}
}

/** Everything a text run needs that does not change between its rounds. */
interface TextRunContext {
	conversationId: string
	assistant: ChatMessage
	/** The model holding the conversation; it is not the one that draws. */
	model: string
	/** Resolved image-capable model, or undefined when nothing can generate. */
	imageModel?: string
	emit: EmitChatEvent
	options: ChatRunOptions
	forwarder: ChatForwarder
	toolRejecting: ToolRejectingModels
}

interface CompletionRound {
	text: string
	toolCalls: AccumulatedToolCall[]
}

/**
 * Issue one upstream completion, optionally offering the image tool.
 *
 * `allowToolRetry` guards the one-shot fallback for an upstream that rejects an
 * unexpected `tools` field. Without it a model that 400s on `tools` would lose
 * ordinary text chat entirely the moment an image endpoint became available,
 * which is a far worse regression than not offering the tool.
 */
async function requestCompletionRound(
	ctx: TextRunContext,
	messages: OAIMessage[],
	offerTools: boolean,
	allowToolRetry: boolean,
	onDelta: (delta: string, fullSoFar: string) => void | Promise<void>,
): Promise<CompletionRound> {
	const path = "/api/chat/message"
	const send = async (withTools: boolean): Promise<{ res: Response; started: number }> => {
		const started = Date.now()
		const resultRecorded = { value: false }
		// Stats are advisory; never let a stalled KV write delay upstream selection.
		void recordInferenceStart(ctx.model).catch(() => {})
		const res = await ctx.forwarder(
			syntheticInbound("/v1/chat/completions", {
				model: ctx.model,
				messages,
				stream: true,
				max_tokens: MAX_COMPLETION_TOKENS,
				...(withTools ? { tools: [generateImageTool] } : {}),
			}),
			chatStatsHooks(ctx.model, path, started, resultRecorded),
			{ signal: ctx.options.signal },
		)
		if (!res.ok) {
			void recordInferenceGatewayFailure(ctx.model, {
				started,
				method: "POST",
				path,
				status: res.status,
				consoleLog: false,
				skip: resultRecorded.value,
			}).catch(() => {})
		}
		return { res, started }
	}

	let { res } = await send(offerTools)
	if (!res.ok && offerTools && allowToolRetry && res.status >= 400 && res.status < 500) {
		// The body is abandoned deliberately: the retry's answer replaces it, and
		// leaving it unread holds the upstream connection open.
		await res.body?.cancel().catch(() => {})
		ctx.toolRejecting.record(ctx.model)
		res = (await send(false)).res
	}
	if (!res.ok) throw new Error(await chatFailureMessage(res))

	const contentType = res.headers.get("content-type") ?? ""
	if (contentType.includes("text/event-stream")) {
		// parseOpenAIStream is the only place that concatenates deltas.
		const result = await parseOpenAIStream(res, onDelta, ctx.options.signal)
		return { text: result.text, toolCalls: result.toolCalls }
	}
	const data = await res.json().catch(() => null)
	const text = extractTextCompletion(data)
	if (text) await onDelta(text, text)
	return { text, toolCalls: extractToolCalls(data) }
}

/**
 * Run the model's image request and report the outcome back to it.
 *
 * A failure is returned as a tool result rather than thrown: the model asked for
 * an image inside an answer it is still writing, so failing the run would
 * discard text the reader can already see and replace it with an error. Handing
 * back `{"ok":false}` lets the model say the picture could not be made.
 */
async function executeImageTool(
	ctx: TextRunContext,
	call: AccumulatedToolCall,
	remainingImages: number,
): Promise<{ result: string; asset?: ChatAsset }> {
	if (call.name !== GENERATE_IMAGE_TOOL) {
		return { result: JSON.stringify({ ok: false, error: "unknown tool" }) }
	}
	if (!ctx.imageModel) {
		return { result: JSON.stringify({ ok: false, error: "image generation is unavailable" }) }
	}
	if (remainingImages <= 0) {
		return {
			result: JSON.stringify({ ok: false, error: "image limit for this reply was reached" }),
		}
	}
	let prompt: string
	try {
		const parsed = JSON.parse(call.arguments || "{}") as { prompt?: unknown }
		prompt = typeof parsed.prompt === "string" ? parsed.prompt.trim() : ""
	} catch {
		return { result: JSON.stringify({ ok: false, error: "arguments were not valid JSON" }) }
	}
	if (!prompt) return { result: JSON.stringify({ ok: false, error: "prompt is required" }) }
	try {
		const asset = await generateImageAsset(prompt, ctx.imageModel, ctx.options, ctx.forwarder)
		// Emitted the moment it exists so the page can show the image while the
		// model is still writing the prose that follows it.
		await ctx.emit({ type: "asset", asset, messageId: ctx.assistant.id })
		// Deliberately nothing identifying the image goes back — not the bytes, not
		// a URL, and not the asset id. The bytes would consume the context window
		// for something the model has been told the reader can already see, and an
		// id is worse than useless: given one, a model will invent a URL around it
		// and emit a markdown image. That renders as a real <img> pointing at a
		// third-party host, so the reader gets a broken image and the request leaks
		// the id off-origin. The gateway has already placed the image; the model
		// only needs to know it worked.
		return { result: JSON.stringify({ ok: true, placed: true }), asset }
	} catch (err) {
		// An abort is the run ending, not a tool failure; it must not be reported to
		// the model as one and then answered around.
		if (isAbortError(err) || ctx.options.signal?.aborted) throw err
		const message = err instanceof Error ? err.message : String(err)
		return {
			result: JSON.stringify({ ok: false, error: boundText(message, MAX_TOOL_ERROR_CHARS) }),
		}
	}
}

/**
 * Strip markdown images from prose written after a generation already succeeded.
 *
 * The tool result deliberately carries no URL and no id, so an image reference in
 * later text was invented by the model. `isSafeUrl` in the page admits any https
 * URL as an `<img src>`, so a fabricated one renders as a real image element: the
 * reader sees a broken image beside the working one, and the browser makes a
 * request to a host that does not exist. The alt text is kept because it is
 * usually a caption worth reading.
 *
 * Scoped to runs that have already produced an image. Before that, a markdown
 * image can only have come from the conversation and is the model's to write.
 */
function stripFabricatedImageMarkdown(text: string): string {
	return text.replace(/!\[([^\]]*)\]\([^)\s]*\s*[^)]*\)/g, (_match, alt: string) => alt)
}

function assetPart(asset: ChatAsset): ChatContentPart {
	return {
		type: "asset",
		assetId: asset.id,
		...(asset.prompt ? { prompt: asset.prompt } : {}),
		kind: asset.kind,
		mime: asset.mime,
		name: asset.name,
		url: asset.url,
	}
}

async function runTextCompletion(ctx: TextRunContext): Promise<ChatMessage> {
	const messages = await buildOpenAIMessages(ctx.conversationId)
	/**
	 * Parts already finished, in the order they were produced: text runs and the
	 * images generated between them.
	 *
	 * Writing `[{ type: "text", text: fullSoFar }]` on each delta — replacing the
	 * whole content array — would erase any image generated earlier in the same
	 * turn, and because `updateChatMessage` rebuilds `message_assets` from the
	 * content it writes, it would also unlink that asset and leave it eligible for
	 * reclamation. The image would vanish from the transcript and its file would
	 * be deleted out from under the page still displaying it.
	 */
	const completed: ChatContentPart[] = []
	let roundText = ""

	const persist = (status: "streaming" | "complete"): ChatMessage | null => {
		const parts = roundText ? [...completed, { type: "text", text: roundText } as ChatTextPart] : [
			...completed,
		]
		return updateChatMessage(ctx.assistant.id, {
			status,
			// The assistant row keeps the chat model: it holds the conversation even
			// when an image inside the answer came from a different one.
			model: ctx.model,
			content: parts.length > 0 ? parts : [{ type: "text", text: "" }],
		})
	}

	// A model that cannot be served an image, or that has already refused a
	// request carrying `tools`, is never offered one.
	let offerTools = Boolean(ctx.imageModel) && !ctx.toolRejecting.has(ctx.model)
	// Only the first request of a run may fall back: a later 4xx is about this
	// conversation's content, and retrying it without tools would drop the
	// transcript the model is mid-way through using.
	let allowToolRetry = true
	let imagesRemaining = MAX_TOOL_GENERATED_IMAGES
	/** Set once a generation succeeds, which is when invented image markup starts. */
	let generatedAny = false

	for (let round = 0;; round++) {
		roundText = ""
		const completion = await requestCompletionRound(
			ctx,
			messages,
			offerTools,
			allowToolRetry,
			async (delta, fullSoFar) => {
				roundText = fullSoFar
				persist("streaming")
				await ctx.emit({ type: "delta", messageId: ctx.assistant.id, text: delta })
			},
		)
		allowToolRetry = false
		// Once an image exists in this reply, the gateway has given the model no URL
		// to cite, so any image markup here is fabricated and would render as a
		// second, broken image.
		roundText = generatedAny ? stripFabricatedImageMarkdown(completion.text) : completion.text
		// Close the round's text before anything else is appended, so an image
		// generated next lands after the prose that introduced it.
		//
		// A model asked to continue often restates everything it has already
		// written and appends the rest. Storing that verbatim repeats the prose,
		// with any image generated in between stranded between the two copies. Only
		// the portion that is genuinely new is kept, which leaves each sentence
		// once and every image where the model chose to put it.
		if (roundText) {
			// The comparison is against the last text part, provided only assets
			// follow it: those are already visible to the reader and must not move.
			let lastTextAt = -1
			for (let i = completed.length - 1; i >= 0; i--) {
				const part = completed[i]
				if (part.type === "text") {
					lastTextAt = i
					break
				}
				if (part.type !== "asset") break
			}
			const previous = lastTextAt >= 0 ? completed[lastTextAt] as ChatTextPart : undefined
			if (previous?.text && roundText.startsWith(previous.text)) {
				const addition = roundText.slice(previous.text.length)
				if (lastTextAt === completed.length - 1) {
					// Nothing between them, so the two runs are one paragraph.
					completed[lastTextAt] = { type: "text", text: roundText }
				} else if (addition) {
					completed.push({ type: "text", text: addition })
				}
			} else {
				completed.push({ type: "text", text: roundText })
			}
		}
		roundText = ""

		// Tool calls returned when the tool was not offered are ignored rather than
		// executed: honouring them would reopen the loop the caps just closed, so
		// the run would have no bound at all.
		if (!offerTools || completion.toolCalls.length === 0) break

		messages.push({
			role: "assistant",
			content: completion.text,
			tool_calls: completion.toolCalls.map((call, index) => ({
				// A provider that omits the id still needs one the tool reply can
				// reference, or the transcript is unmatched and the next round 400s.
				id: call.id || `call_${round}_${index}`,
				type: "function" as const,
				function: { name: call.name, arguments: call.arguments },
			})),
		})
		for (const [index, call] of completion.toolCalls.entries()) {
			const { result, asset } = await executeImageTool(ctx, call, imagesRemaining)
			if (asset) {
				imagesRemaining--
				generatedAny = true
				completed.push(assetPart(asset))
				// Durable before the next round begins: a failure mid-loop must not
				// lose an image whose asset row already exists.
				persist("streaming")
			}
			messages.push({
				role: "tool",
				tool_call_id: call.id || `call_${round}_${index}`,
				content: result,
			})
		}

		// Either cap withdraws the tool and lets the model finish in prose. Failing
		// here instead would throw away an answer that is already part-written and
		// part-illustrated, which is a worse outcome than one fewer picture.
		if (round + 1 >= MAX_IMAGE_TOOL_ROUNDS || imagesRemaining <= 0) offerTools = false
	}

	// A run that produced an image and no prose is a complete answer; requiring
	// text would fail it and discard the image.
	const hasContent = completed.some((part) =>
		part.type === "asset" || (part.type === "text" && part.text.trim())
	)
	if (!hasContent) throw new Error("empty completion response")
	return persist("complete")!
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

/**
 * Generate one image and store it as an asset.
 *
 * Shared by the explicit image mode and the `generate_image` tool so both reach
 * the provider with the same request shape and the same size/host validation on
 * the way back. A second, tool-only generation path would let the two disagree
 * about which providers and responses are acceptable.
 */
async function generateImageAsset(
	prompt: string,
	model: string,
	options: ChatRunOptions,
	forwarder: ChatForwarder,
): Promise<ChatAsset> {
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
	// The prompt travels with the asset so a later turn can tell the model what it
	// illustrated. Bounded because it lands in a durable row and in every
	// subsequent request built from this conversation.
	return await createChatAsset({
		...img,
		kind: "generated_image",
		prompt: boundText(prompt, MAX_ASSET_PROMPT_CHARS),
	})
}

async function runImageGeneration(
	prompt: string,
	assistant: ChatMessage,
	model: string,
	emit: EmitChatEvent,
	options: ChatRunOptions,
	forwarder: ChatForwarder,
): Promise<ChatMessage> {
	const asset = await generateImageAsset(prompt, model, options, forwarder)
	await emit({ type: "asset", asset, messageId: assistant.id })
	return updateChatMessage(assistant.id, {
		status: "complete",
		model,
		content: [
			{ type: "text", text: prompt },
			assetPart(asset),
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
	#imageModels: (chatModel?: string) => Promise<string[]>
	/**
	 * Held on the orchestrator rather than at module scope so the memory of a
	 * tools-rejecting model lives exactly as long as the process that observed it,
	 * and so one test's fake upstream cannot teach another test's orchestrator to
	 * stop sending tools.
	 */
	#toolRejecting = new ToolRejectingModels()

	constructor(forwarder: ChatForwarder = forwardInference, options: ChatOrchestratorOptions = {}) {
		this.#forwarder = forwarder
		this.#runDeadlineMs = options.runDeadlineMs ?? RUN_DEADLINE_MS
		this.#bookkeeping = options.bookkeeping ?? defaultBookkeeping
		this.#imageModels = options.imageModels ?? getImageModels
	}

	/**
	 * Pick the model that will execute `generate_image`, or undefined when the
	 * tool must not be offered at all.
	 *
	 * The conversation's own choice wins when it can genuinely generate; otherwise
	 * the first capable model is used. Returning undefined for an empty catalog is
	 * the point: offering a tool the gateway cannot execute invites the model to
	 * promise the reader an image that can never arrive.
	 *
	 * A discovery failure is treated as "no image model" rather than as a run
	 * failure — the conversation still works, it just has no tool.
	 */
	async #resolveToolImageModel(
		preferred: string,
		chatModel: string,
	): Promise<string | undefined> {
		let available: string[]
		try {
			available = await this.#imageModels(chatModel)
		} catch (err) {
			log.warn("image model discovery failed; chat runs will not offer the image tool", {
				error: err instanceof Error ? err.message : String(err),
			})
			return undefined
		}
		if (available.length === 0) return undefined
		return available.includes(preferred) ? preferred : available[0]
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
				: await runTextCompletion({
					conversationId: conversation.id,
					assistant,
					model,
					// Resolved per run, not per conversation: the catalog changes as
					// channels are enabled and probed, so a conversation started
					// without image capability gains the tool as soon as one appears.
					imageModel: await this.#resolveToolImageModel(imageModel, model),
					emit,
					options,
					forwarder: this.#forwarder,
					toolRejecting: this.#toolRejecting,
				})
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
