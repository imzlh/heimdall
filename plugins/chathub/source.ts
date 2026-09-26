import type { AttemptOutcome } from "../../src/proxy/attempt.ts"
import type { ChannelCapabilities } from "../../src/types/capability.ts"
import type { Channel, ResolvedRoute } from "../../src/types/channel.ts"
import { isEnumerable, isServable } from "../../src/core/compat.ts"
import { normalizeModelIds } from "../../src/core/models/normalize.ts"
import { getChannelHttpClient } from "../../src/core/outbound-proxy.ts"
import { getChannelEntry, updateChannelIfCurrent } from "../../src/store/channels.ts"
import { log } from "../../src/util/log.ts"
import type {
	SourceCapabilitySnapshot,
	SourceRouteResolver,
} from "../../src/plugins/source/capability.ts"
import type { SourceExecutor } from "../../src/plugins/source/types.ts"
import { ChatHubClient, ChatHubTextAccumulator, createSessionIds } from "./protocol/mod.ts"
import type {
	ChatHubEvent,
	ChatHubRequest,
	ChatHubThrottling,
	ChatHubUrlOptions,
} from "./protocol/mod.ts"
import { decodeJwtClaims, refreshAccessToken, requestCloudAccessToken } from "./auth.ts"
import { deleteCloudConversation } from "./cloud.ts"
import type { ChatHubSessionRecord, StaleSessionReaper } from "./session-store.ts"
import {
	bindChatHubSession,
	chathubTenant,
	maybeSweepChatHubSessions,
	resolveChatHubSession,
} from "./session-store.ts"
import { recordChatHubMetering } from "./metering-store.ts"

/**
 * Refresh when the stored access token is within this window of expiring.
 */
const TOKEN_REFRESH_MARGIN_MS = 60_000

/**
 * One refresh per channel at a time: concurrent requests hitting an expired
 * token await the first refresh instead of racing the token endpoint (and a
 * refresh grant rotates the refresh token, so parallel grants can invalidate
 * each other).
 */
const refreshInFlight = new Map<string, Promise<string>>()

/**
 * Newest token this process produced for a channel. Routing snapshots can lag
 * the persisted record by a snapshot window, so the cache — keyed to the token
 * it was derived from, and discarded the moment the channel carries a
 * different one (operator re-login) — prevents those requests from re-running
 * the refresh grant repeatedly.
 */
interface CachedToken {
	sourceToken: string
	accessToken: string
	expiresAt: number
}

const tokenCache = new Map<string, CachedToken>()

/** Deno's native WebSocket accepts HttpClient even when the DOM lib hides that overload. */
function openProxiedWebSocket(url: string, client: Deno.HttpClient): WebSocket {
	const NativeWebSocket = WebSocket as unknown as new (
		url: string | URL,
		options: { client: Deno.HttpClient },
	) => WebSocket
	return new NativeWebSocket(url, { client })
}

/** Effective expiry (epoch ms) from the recorded expiresAt or the JWT exp claim. */
export function tokenExpiryMs(
	values: Record<string, unknown>,
	accessToken: string,
): number | null {
	const declared = typeof values.expiresAt === "string" ? Date.parse(values.expiresAt) : NaN
	if (Number.isFinite(declared)) return declared
	const exp = Number(decodeJwtClaims(accessToken).exp)
	return Number.isFinite(exp) && exp > 0 ? exp * 1000 : null
}

/**
 * Persist freshly refreshed credentials back onto the channel with a
 * versionstamp CAS, so a concurrent operator edit is skipped rather than
 * clobbered. Best-effort: a lost race just means the next request retries.
 */
async function persistRefreshedTokens(
	channel: Channel,
	result: { accessToken: string; refreshToken: string; expiresAt: string },
): Promise<void> {
	try {
		const entry = await getChannelEntry(channel.id)
		if (!entry.value || !entry.versionstamp) return
		const extra = { ...(entry.value.pluginExtra ?? {}) }
		extra.accessToken = result.accessToken
		if (result.refreshToken) extra.refreshToken = result.refreshToken
		extra.expiresAt = result.expiresAt
		await updateChannelIfCurrent({
			...entry.value,
			pluginExtra: extra,
			updatedAt: new Date().toISOString(),
		}, entry.versionstamp)
	} catch (error) {
		log.warn(`[chathub] could not persist refreshed token for channel ${channel.id}`, {
			error: error instanceof Error ? error.message : String(error),
		})
	}
}

/**
 * Return the channel's access token, transparently renewing it from the stored
 * refresh token when it is expired (or about to). Falls back to the current
 * token when a refresh fails so the upstream error surfaces as usual.
 */
export async function ensureFreshAccessToken(
	channel: Channel,
	values: Record<string, unknown>,
	signal?: AbortSignal,
	httpClient?: Deno.HttpClient,
): Promise<string> {
	const accessToken = stringValue(values, "accessToken", channel.apiKey)
	const refreshToken = stringValue(values, "refreshToken")
	if (!accessToken || !refreshToken) return accessToken

	const cached = tokenCache.get(channel.id)
	if (
		cached && cached.sourceToken === accessToken &&
		Date.now() < cached.expiresAt - TOKEN_REFRESH_MARGIN_MS
	) {
		return cached.accessToken
	}

	const expiry = tokenExpiryMs(values, accessToken)
	if (expiry === null || Date.now() < expiry - TOKEN_REFRESH_MARGIN_MS) return accessToken

	const pending = refreshInFlight.get(channel.id)
	if (pending) return pending
	const task = (async () => {
		log.info(`[chathub] access token for channel ${channel.id} is expiring; refreshing`)
		const result = await refreshAccessToken(refreshToken, signal, httpClient)
		if (!result.ok) {
			log.warn(`[chathub] token refresh failed for channel ${channel.id}: ${result.error}`)
			return accessToken
		}
		await persistRefreshedTokens(channel, result)
		tokenCache.set(channel.id, {
			sourceToken: accessToken,
			accessToken: result.accessToken,
			expiresAt: Date.parse(result.expiresAt) || Date.now() + 3000_000,
		})
		return result.accessToken
	})().finally(() => refreshInFlight.delete(channel.id))
	refreshInFlight.set(channel.id, task)
	return task
}

/** True when a channel is configured to use Microsoft's private ChatHub wire. */
export function isChatHubChannel(channel: Channel): boolean {
	return channel.pluginId === "chathub" || channel.bindings?.source?.pluginId === "chathub"
}

function config(channel: Channel, route?: ResolvedRoute): Record<string, unknown> {
	const binding = route?.source ?? channel.bindings?.source
	return { ...(channel.pluginExtra ?? {}), ...(binding?.config ?? {}) }
}

function stringValue(values: Record<string, unknown>, key: string, fallback = ""): string {
	const value = values[key]
	return typeof value === "string" && value.trim() ? value.trim() : fallback
}

function configuredModels(channel: Channel, route?: ResolvedRoute): string[] {
	const values = config(channel, route).models
	if (Array.isArray(values)) return normalizeModelIds(values)
	if (typeof values === "string") return normalizeModelIds(values.split(/[\s,]+/g))
	return normalizeModelIds(channel.compat.openai?.models ?? [])
}

// ---------------------------------------------------------------------------
// Model → upstream engine selection
// ---------------------------------------------------------------------------

/**
 * ChatHub picks the answering engine through its `tone` argument. Without a
 * per-model mapping every model name would silently answer with the same
 * engine, which is nothing like a normal API.
 */
const TONE_BY_MODEL: Record<string, string> = {
	"gpt-5.3-think-deeper": "Gpt_5_3_Chat",
	"gpt-5.4": "Gpt_5_4_Chat",
	"gpt-5.4-quick": "Gpt_5_4_Chat",
	"gpt-5.4-reasoning": "Gpt_5_4_Reasoning",
	"gpt-5.5": "Gpt_5_5_Chat",
	"gpt-5.5-reasoning": "Gpt_5_5_Reasoning",
	"gpt-5.6-reasoning": "Gpt_5_6_Reasoning",
	"claude": "Claude_Sonnet",
	"claude-sonnet": "Claude_Sonnet",
	"claude-sonnet-reasoning": "Claude_Sonnet_Reasoning",
}

export function toneForModel(model: string | undefined): string {
	return TONE_BY_MODEL[(model ?? "").trim().toLowerCase()] ?? "magic"
}

// ---------------------------------------------------------------------------
// Conversation flattening (OpenAI messages → one ChatHub text)
// ---------------------------------------------------------------------------

function contentToText(content: unknown): string {
	if (typeof content === "string") return content
	if (Array.isArray(content)) {
		return content.map((part) => {
			if (typeof part === "string") return part
			if (part && typeof part === "object") {
				return String((part as { text?: unknown }).text ?? "")
			}
			return ""
		}).join("")
	}
	if (content === null || content === undefined) return ""
	return JSON.stringify(content)
}

/** Long tool outputs are compacted head+tail so context stays readable. */
export function compactToolResult(text: string, limit = 4000): string {
	const value = text.trim()
	if (value.length <= limit) return value
	const head = Math.floor(limit / 3)
	const tail = Math.max(limit - head - 80, 80)
	return `${value.slice(0, head)}\n... [truncated ${value.length - head - tail} bytes] ...\n${
		value.slice(value.length - tail)
	}`
}

interface OaiToolCallShape {
	id?: unknown
	type?: unknown
	function?: { name?: unknown; arguments?: unknown }
}

/**
 * Flatten the whole OpenAI message list into a single ChatHub turn. ChatHub is
 * a chat surface without OpenAI's structured history, so tool calls travel as
 * labelled text blocks — the same convention the tool-call detection below
 * understands on the way back.
 */
export function flattenConversation(messages: unknown[]): string {
	const system: string[] = []
	const rest: Record<string, unknown>[] = []
	for (const message of messages) {
		if (!message || typeof message !== "object" || Array.isArray(message)) continue
		const record = message as Record<string, unknown>
		const role = String(record.role ?? "user").toLowerCase()
		if (role === "system" || role === "developer") {
			const text = contentToText(record.content).trim()
			if (text) system.push(text)
		} else {
			rest.push(record)
		}
	}
	let out = ""
	if (system.length > 0) out += `\n[system]\n${system.join("\n")}\n`
	for (const record of rest) {
		let role = String(record.role ?? "user").toLowerCase() || "user"
		if (role !== "user" && role !== "assistant" && role !== "tool") role = "user"
		let text = contentToText(record.content).trim()
		const toolCalls = Array.isArray(record.tool_calls) ? record.tool_calls : []
		if (role === "tool") {
			text = compactToolResult(text)
			out += `\n[tool result id=${String(record.tool_call_id ?? "")}]\n${text}\n`
			continue
		}
		if (toolCalls.length > 0) {
			if (text) out += `\n[${role}]\n${text}\n`
			out += `\n[${role} tool_calls]\n${JSON.stringify(toolCalls)}\n`
			continue
		}
		if (!text) continue
		out += `\n[${role}]\n${text}\n`
	}
	return out.trim()
}

// ---------------------------------------------------------------------------
// Tool protocol: text router (the reference gateway's default strategy)
// ---------------------------------------------------------------------------

interface OaiTool {
	type?: unknown
	function?: { name?: unknown; description?: unknown; parameters?: unknown }
}

function toolFunctionOf(name: string, tools: OaiTool[]): OaiTool["function"] | undefined {
	return tools.find((tool) => tool?.function?.name === name)?.function
}

export function toolChoiceAllows(choice: unknown, name: string): boolean {
	if (choice === null || choice === undefined) return true
	if (typeof choice === "string") return choice !== "none"
	if (typeof choice === "object") {
		const record = choice as Record<string, unknown>
		const fn = record.function
		if (fn && typeof fn === "object") {
			return String((fn as Record<string, unknown>).name ?? "") === name
		}
		if (typeof record.name === "string") return record.name === name
	}
	return true
}

/** Minimal JSON-Schema subset check (enum/type/required/properties/items). */
export function jsonSchemaError(
	value: unknown,
	schema: Record<string, unknown>,
	path: string,
): string | null {
	const schemaRecord = schema && typeof schema === "object" ? schema : {}
	if (Array.isArray(schemaRecord.enum) && schemaRecord.enum.length > 0) {
		const matched = schemaRecord.enum.some((entry) =>
			JSON.stringify(entry) === JSON.stringify(value)
		)
		if (!matched) return `${path} is not an allowed enum value`
	}
	const type = typeof schemaRecord.type === "string" ? schemaRecord.type : undefined
	switch (type) {
		case "object": {
			if (!value || typeof value !== "object" || Array.isArray(value)) {
				return `${path} must be object`
			}
			const record = value as Record<string, unknown>
			if (Array.isArray(schemaRecord.required)) {
				for (const raw of schemaRecord.required) {
					const name = String(raw)
					if (!(name in record)) {
						return `missing required argument ${path === "" ? "" : path + "."}${name}`
					}
				}
			}
			const properties =
				(schemaRecord.properties && typeof schemaRecord.properties === "object"
					? schemaRecord.properties
					: {}) as Record<string, Record<string, unknown>>
			if (schemaRecord.additionalProperties === false) {
				for (const name of Object.keys(record)) {
					if (!(name in properties)) return `${path}.${name} is not allowed`
				}
			}
			for (const [name, child] of Object.entries(record)) {
				const childSchema = properties[name]
				if (childSchema) {
					const error = jsonSchemaError(
						child,
						childSchema,
						path ? `${path}.${name}` : name,
					)
					if (error) return error
				}
			}
			return null
		}
		case "array": {
			if (!Array.isArray(value)) return `${path} must be array`
			const items = schemaRecord.items
			if (items && typeof items === "object") {
				for (const [index, child] of value.entries()) {
					const error = jsonSchemaError(
						child,
						items as Record<string, unknown>,
						`${path}[${index}]`,
					)
					if (error) return error
				}
			}
			return null
		}
		case "string":
			return typeof value === "string" ? null : `${path} must be string`
		case "number":
			return typeof value === "number" && Number.isFinite(value)
				? null
				: `${path} must be number`
		case "integer":
			return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value)
				? null
				: `${path} must be integer`
		case "boolean":
			return typeof value === "boolean" ? null : `${path} must be boolean`
		case "null":
			return value === null ? null : `${path} must be null`
		default:
			return null
	}
}

function schemaValid(args: Record<string, unknown>, fn: OaiTool["function"]): string | null {
	const parameters = fn?.parameters
	if (!parameters || typeof parameters !== "object" || Array.isArray(parameters)) return null
	return jsonSchemaError(args, parameters as Record<string, unknown>, "arguments")
}

export interface DetectedToolCall {
	id: string
	type: string
	name: string
	/** Arguments serialized as a JSON object string. */
	arguments: string
}

function callId(): string {
	return "call_" + crypto.randomUUID().replace(/-/g, "")
}

function toolTypeOf(name: string, tools: OaiTool[]): string {
	const fn = toolFunctionOf(name, tools)
	if (!fn) return "function"
	const tool = tools.find((candidate) => candidate?.function === fn)
	return typeof tool?.type === "string" && tool.type ? tool.type : "function"
}

/**
 * Final trust boundary before a model-generated call reaches the client: an
 * undeclared name, a tool_choice conflict, or schema-invalid arguments never
 * escape to the local tool runner.
 */
export function validateToolCalls(
	calls: DetectedToolCall[],
	tools: OaiTool[],
	choice: unknown,
): DetectedToolCall[] {
	const valid: DetectedToolCall[] = []
	for (const call of calls) {
		const fn = toolFunctionOf(call.name, tools)
		if (!fn) continue
		if (!toolChoiceAllows(choice, call.name)) continue
		let args: Record<string, unknown>
		try {
			const parsed: unknown = JSON.parse(call.arguments || "{}")
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue
			args = parsed as Record<string, unknown>
		} catch {
			continue
		}
		if (schemaValid(args, fn) !== null) continue
		valid.push({
			id: call.id || callId(),
			type: call.type || toolTypeOf(call.name, tools),
			name: call.name,
			arguments: JSON.stringify(args),
		})
	}
	return valid
}

// ---------------------------------------------------------------------------
// Tool router: one text turn decides CALL_TOOL vs NO_TOOL_NEEDED
// ---------------------------------------------------------------------------

/** OpenAI tool_choice reduced to the router prompt's MODE line. */
export function toolChoiceMode(choice: unknown): string {
	if (choice === null || choice === undefined) return "auto"
	if (typeof choice === "string") return choice
	if (typeof choice === "object") {
		const record = choice as Record<string, unknown>
		const fn = record.function as { name?: unknown } | undefined
		if (record.type === "function" && fn && typeof fn.name === "string") {
			return fn.name
		}
		if (typeof record.name === "string") return record.name
	}
	return "auto"
}

/**
 * The router turn is plain text generation: the model role-plays a dispatcher
 * and answers CALL_TOOL or NO_TOOL_NEEDED. It needs no upstream plugin
 * support, which the ChatHub surface does not reliably provide for
 * caller-declared tools. The rules are deliberately repetitive and absolute —
 * Copilot's persona loves to deny that caller tools exist, and every softening
 * becomes a dropped tool call.
 */
export function modelToolRouterPrompt(
	prompt: string,
	tools: OaiTool[],
	choice: unknown,
): string {
	const defs = JSON.stringify(tools)
	const mode = toolChoiceMode(choice)
	let rules =
		`1. If any tool should run next, output exactly one line and nothing else: CALL_TOOL: tool_name({"arg1":"value1"})
2. If no tool should run next, output exactly: NO_TOOL_NEEDED
3. The listed tools are REAL, ACTIVE, and CALLABLE on the caller's machine right now. Never claim they are unavailable, never apologize, never explain tool availability.
4. Only use tools from the list above. Never invent tools. Never add prose before or after your decision line.
5. Arguments must be a valid JSON object that validates against the tool's JSON schema.
6. TOOL-FIRST: whenever a listed tool can accomplish, verify, or make progress on the request, you MUST call it (CALL_TOOL) rather than answer from your own knowledge. The ONLY need you may satisfy without a tool is open web/knowledge search, which the assistant performs natively — for a pure search request with no matching tool, output NO_TOOL_NEEDED. Answering directly when a suitable tool exists is a failure.
7. MODE ${
			mode === "required"
				? "means a tool call is MANDATORY: you must output a CALL_TOOL line."
				: mode === "auto"
				? "means you decide, but rule 6 stands: pick a tool whenever one fits, and reserve NO_TOOL_NEEDED for pure conversation or a plain web search."
				: `means only the "${mode}" tool may be selected.`
		}`
	// Multi-turn: tool_results blocks in the flattened history are results the
	// caller already executed; re-invoking them would duplicate work.
	if (prompt.includes("[assistant tool_calls]") || prompt.includes("[tool result id=")) {
		rules += `
8. [assistant tool_calls] and [tool result id=...] rows are ALREADY-EXECUTED history: never re-invoke them, and treat the tool results as ground truth data you already have
9. Only start a NEW tool call when fresh unfinished work remains on the current request`
	}
	return `You are the tool-routing controller of an automated agent. Decide the next action for the request below.

Available tools (JSON schema): ${defs}

MODE: ${mode}

STRICT RULES:
${rules}

User request and evidence:
${prompt}`
}

/**
 * Parse the router's decision: the natural-language CALL_TOOL form first,
 * then a NO_TOOL_NEEDED marker, then a JSON {"calls":[…]} envelope. Returns
 * parsed=false when the output is unusable so the caller can run a repair
 * round.
 */
export function parseModelToolDecision(
	text: string,
	tools: OaiTool[],
	choice: unknown,
): { calls: DetectedToolCall[]; parsed: boolean } {
	// Models love wrapping decisions in code fences or prose; peel the layers
	// before matching so a valid decision is never dropped as unparsable.
	let candidate = text.trim()
	const fence = candidate.indexOf("```")
	if (fence >= 0) {
		candidate = candidate.slice(fence + 3).split("```")[0].trim()
		if (candidate.toLowerCase().startsWith("json")) candidate = candidate.slice(4).trim()
	}
	const callToolMatch = candidate.match(/CALL_TOOL:\s*([\s\S]+)$/i)
	if (callToolMatch) {
		const rest = callToolMatch[1].trim()
		const start = rest.indexOf("(")
		const end = rest.lastIndexOf(")")
		if (start > 0 && end > start) {
			const name = rest.slice(0, start).trim()
			const argsText = rest.slice(start + 1, end)
			try {
				const args: unknown = JSON.parse(argsText)
				if (
					args && typeof args === "object" && !Array.isArray(args) &&
					toolChoiceAllows(choice, name)
				) {
					const fn = toolFunctionOf(name, tools)
					if (fn && schemaValid(args as Record<string, unknown>, fn) === null) {
						return {
							calls: [{
								id: callId(),
								type: toolTypeOf(name, tools),
								name,
								arguments: JSON.stringify(args),
							}],
							parsed: true,
						}
					}
				}
			} catch { /* fall through to the envelope probe */ }
		}
	}
	if (/NO[_\s-]?TOOL[_\s-]?NEEDED/i.test(candidate)) return { calls: [], parsed: true }
	// Fallback: a JSON envelope, optionally labelled ```json … ```.
	let envelopeText = text.trim()
	const envelopeFence = envelopeText.indexOf("```")
	if (envelopeFence >= 0) {
		envelopeText = envelopeText.slice(envelopeFence + 3).split("```")[0].trim()
		if (envelopeText.toLowerCase().startsWith("json")) {
			envelopeText = envelopeText.slice(4).trim()
		}
	} else if (callToolMatch) {
		// A CALL_TOOL line that failed schema/name validation must not be
		// re-read as an envelope by accident, but plain prose without fences is
		// still probed for a {"calls":[…]} payload.
		envelopeText = candidate
	}
	const start = envelopeText.indexOf("{")
	const end = envelopeText.lastIndexOf("}")
	if (start < 0 || end <= start) return { calls: [], parsed: false }
	const json = envelopeText.slice(start, end + 1)
	let probe: unknown
	try {
		probe = JSON.parse(json)
	} catch {
		return { calls: [], parsed: false }
	}
	if (!probe || typeof probe !== "object" || !("calls" in (probe as Record<string, unknown>))) {
		return { calls: [], parsed: false }
	}
	const envelope = probe as { calls?: unknown }
	if (!Array.isArray(envelope.calls)) return { calls: [], parsed: false }
	const calls: DetectedToolCall[] = []
	for (const item of envelope.calls) {
		if (!item || typeof item !== "object" || Array.isArray(item)) continue
		const record = item as Record<string, unknown>
		const name = typeof record.name === "string" ? record.name : ""
		const args = record.arguments
		const fn = toolFunctionOf(name, tools)
		if (!fn || args === null || args === undefined || !toolChoiceAllows(choice, name)) continue
		if (typeof args !== "object" || Array.isArray(args)) continue
		if (schemaValid(args as Record<string, unknown>, fn) !== null) continue
		calls.push({
			id: callId(),
			type: toolTypeOf(name, tools),
			name,
			arguments: JSON.stringify(args),
		})
	}
	return { calls, parsed: true }
}

// ---------------------------------------------------------------------------
// OpenAI response shapes
// ---------------------------------------------------------------------------

function completionId(): string {
	return `chatcmpl-chathub-${crypto.randomUUID()}`
}

function messageFor(
	text: string | null,
	calls: DetectedToolCall[],
	reasoning?: string,
): Record<string, unknown> {
	const message: Record<string, unknown> = calls.length === 0
		? { role: "assistant", content: text }
		: {
			role: "assistant",
			content: text === null || text.trim() === "" ? null : text,
			tool_calls: calls.map((call) => ({
				id: call.id,
				type: call.type,
				function: { name: call.name, arguments: call.arguments },
			})),
		}
	if (reasoning && reasoning.trim()) message.reasoning_content = reasoning
	return message
}

function openAiJson(
	model: string,
	text: string,
	calls: DetectedToolCall[],
	reasoning?: string,
): Record<string, unknown> {
	return {
		id: completionId(),
		object: "chat.completion",
		created: Math.floor(Date.now() / 1000),
		model,
		choices: [{
			index: 0,
			message: messageFor(text, calls, reasoning),
			finish_reason: calls.length > 0 ? "tool_calls" : "stop",
		}],
		usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
	}
}

function sseData(payload: unknown): string {
	return `data: ${JSON.stringify(payload)}\n\n`
}

function chunk(
	id: string,
	model: string,
	delta: Record<string, unknown>,
	finishReason: string | null,
	extra?: Record<string, unknown>,
): string {
	return sseData({
		id,
		object: "chat.completion.chunk",
		created: Math.floor(Date.now() / 1000),
		model,
		choices: [{ index: 0, delta, finish_reason: finishReason }],
		...extra,
	})
}

// ---------------------------------------------------------------------------
// Request assembly
// ---------------------------------------------------------------------------

interface ParsedInbound {
	messages: unknown[]
	tools: OaiTool[]
	toolChoice: unknown
	parallelToolCalls: boolean
}

function parseInbound(body: Record<string, unknown>): ParsedInbound {
	return {
		messages: Array.isArray(body.messages) ? body.messages : [],
		tools: Array.isArray(body.tools) ? (body.tools as OaiTool[]) : [],
		toolChoice: body.tool_choice ?? null,
		parallelToolCalls: body.parallel_tool_calls !== false,
	}
}

/**
 * Conversation link id the client may hand back to continue a sticky
 * conversation: our own `conversation_id`/`previous_response_id` body fields or
 * the `x-m365-session-id` header. Any of them resolves to the same binding.
 */
function extractLinkId(body: Record<string, unknown>, headers: Headers): string | undefined {
	const fromBody = body.conversation_id ?? body.previous_response_id
	if (typeof fromBody === "string" && fromBody.trim()) return fromBody.trim()
	const fromHeader = headers.get("x-m365-session-id")?.trim()
	return fromHeader || undefined
}

/** Sticky-conversation bookkeeping threaded from request assembly to the bind after the answer. */
interface StickyPlan {
	/** Conversation id returned to the client and used as the binding key. */
	linkId: string
	tenant: string
	channelId: string
	/** Count of inbound messages this turn; the binding stores this + 1 (the assistant reply). */
	messagesLen: number
	/** True when the answer turn reconnected to an existing cloud conversation. */
	reused: boolean
	/** Preserves the original creation time across refreshes. */
	createdAt?: number
	/** Off when the turn carries tools: tool routing stays stateless on a fresh conversation. */
	eligible: boolean
}

export async function chatInput(
	channel: Channel,
	route: ResolvedRoute,
	inboundBody: Record<string, unknown>,
	inboundModel: string | undefined,
	headers: Headers,
	signal?: AbortSignal,
	httpClient?: Deno.HttpClient,
): Promise<
	{
		connection: ChatHubUrlOptions
		request: ChatHubRequest
		inbound: ParsedInbound
		sticky: StickyPlan
		/** Full flattened transcript for the stateless tool router. */
		routerText: string
	}
> {
	const values = config(channel, route)
	const inbound = parseInbound(inboundBody)
	// Stickiness needs a caller-supplied link id to reuse across turns. Tool
	// ROUTING is unaffected either way — it always runs on a throwaway
	// conversation (see sideTurn) — so the presence of `tools` no longer
	// disables reuse; only the final plain-answer turn ever binds, and that is
	// the turn whose context we want the upstream to keep.
	const tenant = await chathubTenant(headers)
	const linkIn = extractLinkId(inboundBody, headers)
	const eligible = Boolean(linkIn)
	const existing = linkIn
		? await resolveChatHubSession(linkIn, channel.id, tenant).catch(() => null)
		: null
	const ids = existing
		? {
			sessionId: existing.sessionId,
			conversationId: existing.conversationId,
			chatSessionId: existing.chatSessionId,
		}
		: createSessionIds()
	// On reuse the cloud side still holds the earlier turns, so the answer turn
	// forwards only the tail. Guard an out-of-range/empty tail (edited history)
	// by falling back to the full transcript rather than sending nothing.
	const tail = existing ? inbound.messages.slice(existing.historyLen) : inbound.messages
	const prompt = flattenConversation(tail.length > 0 ? tail : inbound.messages)
	// The tool router runs on a throwaway, memory-less conversation, so it can
	// never lean on the cloud's server-side history the way the sticky answer
	// turn does. It must therefore see the FULL transcript every time — feeding
	// it only the reused tail was why a follow-up on a reused conversation lost
	// the context that a tool was needed, routed NO_TOOL_NEEDED, and then let the
	// model answer that it had no tools at all.
	const routerText = flattenConversation(inbound.messages)
	const sticky: StickyPlan = {
		// The caller's link id is the reuse key when present, so their next turn
		// resolves this same binding; a fresh ChatHub id only backs the response
		// echo for callers that did not supply one.
		linkId: linkIn ?? ids.conversationId,
		tenant,
		channelId: channel.id,
		messagesLen: inbound.messages.length,
		reused: Boolean(existing),
		createdAt: existing?.createdAt,
		eligible,
	}
	const oid = stringValue(values, "oid")
	const tid = stringValue(values, "tid")
	const accessToken = await ensureFreshAccessToken(channel, values, signal, httpClient)
	if (!oid || !tid || !accessToken) throw new Error("ChatHub requires oid, tid, and accessToken")
	const endpoint = stringValue(
		values,
		"endpoint",
		"wss://substrate.office.com/m365Copilot/Chathub",
	)
	const connection: ChatHubUrlOptions = {
		oid,
		tid,
		accessToken,
		...ids,
		endpoint,
		// Unset values let the URL builder apply the browser defaults
		// (licenseType Starter, scenario OfficeWebIncludedCopilot).
		licenseType: stringValue(values, "licenseType") || undefined,
		scenario: stringValue(values, "scenario") || undefined,
	}
	const request: ChatHubRequest = {
		text: prompt,
		tone: toneForModel(inboundModel),
		locale: stringValue(values, "locale", "en-us"),
		timezone: stringValue(values, "timezone", "UTC"),
		scenario: connection.scenario,
		licenseType: connection.licenseType,
	}
	return { connection, request, inbound, sticky, routerText }
}

// ---------------------------------------------------------------------------
// Capability adapter
// ---------------------------------------------------------------------------

/** Capability adapter for a ChatHub channel (one OpenAI-compatible chat operation). */
export const chatHubSourceResolver: SourceRouteResolver = {
	id: "chathub",
	describe(channel, capabilities?: ChannelCapabilities) {
		if (!isChatHubChannel(channel)) return []
		const models = configuredModels(channel)
		return [
			{
				source: channel.bindings?.source ??
					{ pluginId: "chathub", role: "source", config: {} },
				operations: [{ operation: "openai.chat", streaming: true, retryable: false }],
				models: models.length > 0 ? models : capabilities?.openai?.models,
			} satisfies SourceCapabilitySnapshot,
		]
	},
	resolve(channel, operation, _model, capabilities, preferredProtocol) {
		if (!isChatHubChannel(channel) || operation !== "openai.chat") return null
		const compat = channel.compat.openai
		if (!compat || compat.level === "none" || !compat.baseUrl) return null
		if (preferredProtocol && preferredProtocol !== "openai") return null
		const models = configuredModels(channel)
		const discovered = capabilities?.openai?.models ?? []
		if (models.length === 0 && discovered.length === 0) return null
		return {
			channel,
			upstreamProtocol: "openai",
			level: compat.level ?? "partial",
			baseUrl: compat.baseUrl.replace(/\/+$/, "").replace(/\/v1$/, ""),
			requiresConversion: false,
			target: "openai.chat",
			source: channel.bindings?.source ?? { pluginId: "chathub", role: "source", config: {} },
		}
	},
}

interface ChatRun {
	connection: ChatHubUrlOptions
	request: ChatHubRequest
	client: ChatHubClient
	inbound: ParsedInbound
	model: string
	/** Text for the final answer turn; carries tool awareness when tools exist. */
	answerText: string
	/** Sticky-conversation bookkeeping; the bind runs once an answer turn completes. */
	sticky: StickyPlan
	/** Full flattened transcript for the stateless tool router. */
	routerText: string
}

/**
 * The answer turn after a NO_TOOL_NEEDED routing (or in a multi-turn loop where
 * tool results are already in the transcript) must treat those results as real
 * data. Copilot's persona otherwise "helpfully" denies having any tool outputs
 * and answers from thin air — the classic dropped-tool failure. On a reused
 * (sticky) conversation the tool schemas never reach the cloud side, so the
 * model, running on its own accumulated memory, would flatly claim it has no
 * tools; naming the available tools here keeps it honest across reused turns.
 *
 * The framing is deliberately soft. A hard `[system]` block asserting the tools
 * "were executed on the caller's machine" reliably trips Copilot's persona/safety
 * filter, which then answers every tool-carrying turn with the canned "Sorry, I
 * can't respond to this" deflection (verified live against substrate). A natural
 * background sentence carries the same meaning without tripping it.
 */
function answerPreamble(tools: OaiTool[]): string {
	const names = tools
		.map((tool) => tool?.function?.name)
		.filter((name): name is string => typeof name === "string" && name.length > 0)
	const inventory = names.length > 0
		? ` The tools available to you are: ${names.join(", ")}.`
		: ""
	return `Context: external tools are enabled for this conversation, and the system runs them automatically whenever one is needed.${inventory} Any tool results shown below are genuine and reliable — use them as facts to answer. Answer the user normally, and never say that you have no tools or that none were provided.`
}

async function prepareRun(
	route: ResolvedRoute,
	inbound: { bodyBytes: Uint8Array | null; model?: string; headers: Headers },
	signal?: AbortSignal,
): Promise<ChatRun> {
	const httpClient = await getChannelHttpClient(route.channel)
	const body = inbound.bodyBytes && inbound.bodyBytes.length > 0
		? JSON.parse(new TextDecoder().decode(inbound.bodyBytes)) as Record<string, unknown>
		: {}
	const { connection, request, inbound: parsed, sticky, routerText } = await chatInput(
		route.channel,
		route,
		body,
		inbound.model,
		inbound.headers,
		signal,
		httpClient,
	)
	const client = httpClient
		? new ChatHubClient({ webSocketFactory: (url) => openProxiedWebSocket(url, httpClient) })
		: new ChatHubClient()
	const model = inbound.model ?? "chathub"
	const answerText = parsed.tools.length > 0
		? `${answerPreamble(parsed.tools)}\n\n${request.text}`
		: request.text
	return { connection, request, client, inbound: parsed, model, answerText, sticky, routerText }
}

/**
 * A reaper for the sweep that deletes each reclaimed conversation upstream.
 *
 * Bound to the channel whose request triggered the sweep, so the cloud token is
 * minted from that channel's refresh token. It only deletes conversations that
 * belong to the same channel — a binding created by a different account is left
 * for that account's own sweep, since this token cannot delete it anyway. The
 * m365.cloud token is minted once and reused across the pass (the sweep is
 * sequential), and the whole thing is best-effort: no token, wrong channel, or
 * a failed delete simply leaves the upstream conversation for Microsoft's own
 * retention to reap.
 */
function makeCloudReaper(channel: Channel): StaleSessionReaper {
	const refreshToken = stringValue(config(channel), "refreshToken")
	let cloudToken: string | null | undefined // undefined = not yet fetched, null = unavailable
	return async (record: ChatHubSessionRecord) => {
		if (record.channelId !== channel.id || !refreshToken) return
		if (cloudToken === undefined) {
			cloudToken = (await requestCloudAccessToken(refreshToken)) || null
		}
		if (!cloudToken) return
		await deleteCloudConversation(cloudToken, record.conversationId)
	}
}

/**
 * Persist the sticky binding after an answer turn advanced the conversation.
 * `historyLen` is every inbound message plus the assistant reply we just
 * produced, so the next turn forwards only what the client appends after it.
 * Best-effort — a failure just means the next turn opens a fresh conversation.
 */
function persistSticky(run: ChatRun): void {
	if (!run.sticky.eligible) return
	void bindChatHubSession({
		linkId: run.sticky.linkId,
		conversationId: run.connection.conversationId,
		sessionId: run.connection.sessionId,
		chatSessionId: run.connection.chatSessionId,
		channelId: run.sticky.channelId,
		tenant: run.sticky.tenant,
		historyLen: run.sticky.messagesLen + 1,
		createdAt: run.sticky.createdAt,
	})
}

/** OpenAI clients round-trip these to continue the same cloud conversation. */
function stickyHeaders(run: ChatRun): Record<string, string> {
	return run.sticky.eligible ? { "x-m365-session-id": run.sticky.linkId } : {}
}

async function runChat(
	run: ChatRun,
	signal: AbortSignal | undefined,
	onEvent?: (event: ChatHubEvent) => void | Promise<void>,
): Promise<{ text: string; reasoning?: string; chatName?: string }> {
	// The answer turn carries the tool-awareness preamble when the request
	// declared tools; the router turn keeps the raw flattened transcript.
	const result = await run.client.chat(run.connection, { ...run.request, text: run.answerText }, {
		signal,
		onEvent,
	})
	// Cache the account's quota table (throttling.metering) for the balance
	// column; it rides along on this turn's terminal frame at no extra cost.
	void recordChatHubMetering(run.sticky.channelId, result.throttling)
	return {
		text: result.finalText ?? result.text,
		reasoning: result.reasoning,
		chatName: result.chatName,
	}
}

/** One ChatHub turn on a fresh conversation (the router must be stateless). */
async function sideTurn(run: ChatRun, text: string, signal?: AbortSignal): Promise<string> {
	const result = await run.client.chat(
		{ ...run.connection, ...createSessionIds() },
		{ ...run.request, text },
		{ signal },
	)
	return result.finalText ?? result.text
}

function toolCallsOutcome(
	run: ChatRun,
	calls: DetectedToolCall[],
	stream: boolean,
): AttemptOutcome {
	if (!stream) {
		return {
			kind: "success",
			response: Response.json(openAiJson(run.model, "", calls)),
			target: "openai.chat",
			stream: false,
			framing: "sse",
		}
	}
	const id = completionId()
	const encoder = new TextEncoder()
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(encoder.encode(chunk(id, run.model, {
				role: "assistant",
				tool_calls: calls.map((call, index) => ({
					index,
					id: call.id,
					type: call.type,
					function: { name: call.name, arguments: call.arguments },
				})),
			}, null)))
			controller.enqueue(encoder.encode(chunk(id, run.model, {}, "tool_calls")))
			controller.enqueue(encoder.encode("data: [DONE]\n\n"))
			controller.close()
		},
	})
	return {
		kind: "success",
		response: new Response(body, {
			headers: { "content-type": "text/event-stream; charset=utf-8" },
		}),
		target: "openai.chat",
		stream: true,
		framing: "sse-single-line",
	}
}

function answerJsonOutcome(
	run: ChatRun,
	text: string,
	reasoning?: string,
	chatName?: string,
): AttemptOutcome {
	const json = openAiJson(run.model, text, [], reasoning)
	if (run.sticky.eligible) json.conversation_id = run.sticky.linkId
	// Server-suggested conversation title; the built-in chat adopts it instead
	// of spending a separate upstream turn to generate one.
	if (chatName) json.conversation_title = chatName
	persistSticky(run)
	return {
		kind: "success",
		response: Response.json(json, { headers: stickyHeaders(run) }),
		target: "openai.chat",
		stream: false,
		framing: "sse",
	}
}

/**
 * Run the tool router: one text turn that decides between a tool call and a
 * plain answer. Unparsable output gets one repair round; tool_choice
 * "required" gets one nudge before falling through to a plain answer. An
 * empty call list means the caller's question is answered normally.
 */
async function routeToolCalls(
	run: ChatRun,
	signal: AbortSignal | undefined,
): Promise<DetectedToolCall[]> {
	const { tools, toolChoice } = run.inbound
	const routerPrompt = modelToolRouterPrompt(run.routerText, tools, toolChoice)
	const routeText = await sideTurn(run, routerPrompt, signal)
	let { calls, parsed } = parseModelToolDecision(routeText, tools, toolChoice)
	if (!parsed) {
		const repairText = await sideTurn(
			run,
			`Repair this tool routing output into JSON only with shape {"calls":[{"name":"function_name","arguments":{}}]}. Use {"calls":[]} if no tool is needed. OUTPUT:\n${
				compactToolResult(routeText, 6000)
			}`,
			signal,
		)
		const repaired = parseModelToolDecision(repairText, tools, toolChoice)
		calls = repaired.calls
		parsed = repaired.parsed
	}
	const valid = validateToolCalls(calls, tools, toolChoice)
	if (valid.length > 0 || toolChoiceMode(toolChoice) !== "required") return valid
	// tool_choice: required — the model still owes the caller a call.
	const retryText = await sideTurn(
		run,
		`Select at least one required next tool call from FUNCTION_DEFINITIONS. Validate every argument against its schema. Return JSON only as {"calls":[{"name":"function_name","arguments":{}}]}.
FUNCTION_DEFINITIONS:
${JSON.stringify(tools)}

USER_REQUEST_AND_EVIDENCE:
${run.routerText}`,
		signal,
	)
	const retried = parseModelToolDecision(retryText, tools, toolChoice)
	return validateToolCalls(retried.calls, tools, toolChoice)
}

/** Execute one OpenAI chat request through the ChatHub SignalR transport. */
export const chatHubSourceExecutor: SourceExecutor = {
	id: "chathub",
	async execute({ inbound, route, signal }): Promise<AttemptOutcome> {
		if (inbound.endpoint !== "openai.chat") {
			return {
				kind: "request_error",
				message: "ChatHub source supports only OpenAI chat completions",
			}
		}
		// Reclaim conversation bindings idle past an hour, and delete the matching
		// cloud conversation upstream. Self-throttled to at most once every few
		// minutes and fire-and-forget, so it costs the request nothing and needs
		// no host scheduler hook.
		void maybeSweepChatHubSessions(undefined, makeCloudReaper(route.channel))
		try {
			const run = await prepareRun(route, inbound, signal)
			// Tool routing runs before anything streams: the router's decision
			// either becomes a tool_calls response or leaves a plain answer.
			if (
				run.inbound.tools.length > 0 &&
				toolChoiceMode(run.inbound.toolChoice) !== "none"
			) {
				const calls = await routeToolCalls(run, signal)
				if (calls.length > 0) {
					const limited = run.inbound.parallelToolCalls ? calls : calls.slice(0, 1)
					return toolCallsOutcome(run, limited, inbound.stream)
				}
			}
			// Plain answer — streamed progressively whenever the caller asked for it.
			if (inbound.stream) {
				return progressiveStreamingOutcome(run, signal)
			}
			const { text, reasoning, chatName } = await runChat(run, signal)
			return answerJsonOutcome(run, text, reasoning, chatName)
		} catch (error) {
			if (signal?.aborted) throw error
			return {
				kind: "switch",
				failure: { error: `ChatHub request failed: ${String(error)}`, status: 503 },
				mayHaveGenerated: true,
			}
		}
	},
}

/**
 * Progressive streaming without tools. The response is only committed once
 * upstream text is actually flowing: a transport failure before the first
 * delta still reaches the attempt loop as a switchable failure, while later
 * failures surface as an in-band error event like any SSE upstream.
 */
function progressiveStreamingOutcome(
	run: ChatRun,
	signal?: AbortSignal,
): Promise<AttemptOutcome> {
	const id = completionId()
	const encoder = new TextEncoder()
	// Both the answer and the chain-of-thought stream as `update` frames carrying
	// cumulative snapshots (the final `stream-item` only re-states the answer);
	// each accumulator absorbs those snapshots and hands back just the new suffix,
	// so we forward true token-level deltas and never double-send. Reasoning goes
	// out as `reasoning_content` so the answer text never carries the thinking.
	const contentAcc = new ChatHubTextAccumulator()
	const reasoningAcc = new ChatHubTextAccumulator()
	let started = false
	let controller: ReadableStreamDefaultController<Uint8Array> | undefined
	const pending: Record<string, unknown>[] = []
	let resolveFirstDelta: (() => void) | undefined
	const firstDelta = new Promise<void>((resolve) => {
		resolveFirstDelta = resolve
	})

	// One ordered delta out to the SSE stream: role is stamped on the first
	// delta only, then either enqueued live or buffered until the body opens.
	const emit = (delta: Record<string, unknown>): void => {
		const framed = started ? delta : { role: "assistant", ...delta }
		started = true
		resolveFirstDelta?.()
		resolveFirstDelta = undefined
		if (controller) {
			controller.enqueue(encoder.encode(chunk(id, run.model, framed, null)))
		} else {
			pending.push(framed)
		}
	}

	// Answer text and reasoning both arrive on `update` frames while the turn is
	// generating; the terminal `stream-item` is the authoritative answer
	// snapshot. Consuming only `stream-item` (the old behavior) dropped every
	// progressive delta and all reasoning.
	let throttling: ChatHubThrottling | undefined
	let chatName: string | undefined
	const onEvent = (event: ChatHubEvent): void => {
		if (event.kind !== "update" && event.kind !== "stream-item") return
		if (event.throttling) throttling = event.throttling
		if (event.chatName) chatName = event.chatName
		if (typeof event.reasoning === "string") {
			const delta = reasoningAcc.update(event.reasoning)
			if (delta) emit({ reasoning_content: delta })
		}
		if (typeof event.text === "string") {
			const delta = contentAcc.update(event.text)
			if (delta) emit({ content: delta })
		}
	}

	const chatTask = run.client.chat(
		run.connection,
		{ ...run.request, text: run.answerText },
		{ signal, onEvent },
	)
		.then((result) => result.finalText ?? result.text)

	const settled = Promise.race([
		firstDelta.then(() => "text" as const),
		chatTask.then(() => "done" as const),
	])

	return settled.then(async (winner): Promise<AttemptOutcome> => {
		// Completed with no delta at all (neither answer nor reasoning streamed):
		// emit the final answer as a single assistant turn.
		if (winner === "done" && pending.length === 0) {
			const text = await chatTask
			persistSticky(run)
			void recordChatHubMetering(run.sticky.channelId, throttling)
			const body = new ReadableStream<Uint8Array>({
				start(streamController) {
					const encoder2 = new TextEncoder()
					streamController.enqueue(
						encoder2.encode(
							chunk(id, run.model, { role: "assistant", content: text }, null),
						),
					)
					streamController.enqueue(
						encoder2.encode(
							chunk(
								id,
								run.model,
								{},
								"stop",
								chatName ? { conversation_title: chatName } : undefined,
							),
						),
					)
					streamController.enqueue(encoder2.encode("data: [DONE]\n\n"))
					streamController.close()
				},
			})
			return {
				kind: "success",
				response: new Response(body, {
					headers: {
						"content-type": "text/event-stream; charset=utf-8",
						...stickyHeaders(run),
					},
				}),
				target: "openai.chat",
				stream: true,
				framing: "sse-single-line",
			}
		}
		const body = new ReadableStream<Uint8Array>({
			start(streamController) {
				controller = streamController
				for (const delta of pending.splice(0)) {
					streamController.enqueue(encoder.encode(chunk(id, run.model, delta, null)))
				}
			},
		})
		void chatTask.then(
			(text) => {
				if (!controller) return
				persistSticky(run)
				void recordChatHubMetering(run.sticky.channelId, throttling)
				// The authoritative final answer may hold a tail the update frames
				// never showed; the accumulator returns only that unsent suffix.
				const rest = contentAcc.update(text)
				if (rest) {
					controller.enqueue(
						encoder.encode(chunk(id, run.model, { content: rest }, null)),
					)
				}
				controller.enqueue(
					encoder.encode(
						chunk(
							id,
							run.model,
							{},
							"stop",
							chatName ? { conversation_title: chatName } : undefined,
						),
					),
				)
				controller.enqueue(encoder.encode("data: [DONE]\n\n"))
				controller.close()
			},
			(error) => {
				if (!controller) return
				// Content already streamed: the failure can only be reported in-band.
				controller.enqueue(encoder.encode(
					sseData({
						error: {
							message: `ChatHub request failed: ${String(error)}`,
							code: "upstream_error",
						},
					}),
				))
				controller.enqueue(encoder.encode("data: [DONE]\n\n"))
				controller.close()
			},
		)
		return {
			kind: "success",
			response: new Response(body, {
				headers: {
					"content-type": "text/event-stream; charset=utf-8",
					...stickyHeaders(run),
				},
			}),
			target: "openai.chat",
			stream: true,
			framing: "sse-single-line",
		}
	})
}

/**
 * ChatHub is a WebSocket protocol and cannot be capability-probed through the
 * ordinary HTTP `/v1/*` checks. Its configuration supplies a bounded model
 * list; synthesize the one endpoint it implements so save-time validation and
 * routing remain deterministic without touching Microsoft.
 */
export function probeChatHubCapabilities(channel: Channel): ChannelCapabilities | null {
	if (!isChatHubChannel(channel)) return null
	const rawModels = channel.pluginExtra?.models ?? channel.bindings?.source?.config?.models
	const models = Array.isArray(rawModels)
		? normalizeModelIds(rawModels)
		: typeof rawModels === "string"
		? normalizeModelIds(rawModels.split(/[\s,]+/g))
		: normalizeModelIds(channel.compat.openai?.models ?? [])
	return {
		probedAt: Date.now(),
		openai: {
			reachable: true,
			endpoints: { chat: true, models: models.length > 0 },
			models,
		},
	}
}

/**
 * Save-time validation for ChatHub channels. Non-Chathub channels defer to the
 * kernel's generic protocol rules by returning null.
 */
export function validateChatHubChannel(
	channel: Channel,
	capabilities?: ChannelCapabilities,
): string[] | null {
	if (!isChatHubChannel(channel)) return null
	if (!isServable(channel.compat.openai)) {
		return ["ChatHub source requires an OpenAI-compatible baseUrl"]
	}
	if (!isEnumerable(channel, "openai", capabilities)) {
		return ["ChatHub source requires at least one model id"]
	}
	return []
}
