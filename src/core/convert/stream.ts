import type { EndpointKind } from "../../types/protocol.ts"
import type { SseEvent } from "../../types/sse.ts"
import type { StreamConverter } from "./types.ts"
import {
	encodeSseData,
	encodeSseEvent,
	providerErrorFromSseEvent,
	SSE_DONE,
} from "../../streaming/sse.ts"
import {
	anthropicStopToOpenAI,
	genId,
	oaiContentToText,
	openAIFinishToAnthropic,
} from "./shared.ts"
import { ResponsesToChatStream } from "./responses.ts"

/**
 * Streaming protocol conversion.
 *
 * Unlike the non-streaming converters in to-openai.ts / to-anthropic.ts, these
 * are stateful event machines: they consume parsed upstream SSE events and emit
 * already-encoded SSE frame strings for the client. Block indices and tool-call
 * indices must be tracked across events.
 *
 * The `StreamConverter` contract itself lives in `types/sse.ts`, re-exported
 * through types.ts — it is implemented in responses.ts as well, which this file
 * constructs from — and is re-exported here for callers that import the
 * converters and their interface together.
 */

export type { StreamConverter }

function parseData(event: SseEvent): unknown | undefined {
	const payload = event.data.trim()
	if (!payload || payload === "[DONE]") return undefined
	try {
		return JSON.parse(payload)
	} catch {
		return undefined
	}
}

function errorDetail(event: SseEvent): Record<string, unknown> {
	const detected = providerErrorFromSseEvent(event)!
	const raw = detected.payload.error
	const source = raw && typeof raw === "object" && !Array.isArray(raw)
		? raw as Record<string, unknown>
		: detected.payload
	return {
		type: typeof source.type === "string" ? source.type : "upstream_error",
		message: detected.providerMessage,
		...(typeof source.code === "string" ? { code: source.code } : {}),
	}
}

function tokenCount(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= 0
		? Math.trunc(value)
		: undefined
}

/**
 * Anthropic reports `cache_creation_input_tokens` / `cache_read_input_tokens`
 * independently of `input_tokens`; the billed input total is their sum. Returns
 * undefined only when the usage object carries none of the three fields, so a
 * caller can preserve a previously-seen value.
 */
function anthropicInputTokens(usage: Record<string, unknown> | undefined): number | undefined {
	if (!usage) return undefined
	const input = tokenCount(usage.input_tokens)
	const create = tokenCount(usage.cache_creation_input_tokens)
	const read = tokenCount(usage.cache_read_input_tokens)
	if (input === undefined && create === undefined && read === undefined) return undefined
	return (input ?? 0) + (create ?? 0) + (read ?? 0)
}

// ──────────────────────────────────────────────────────────
// OpenAI chat chunks  ->  Anthropic messages events
// ──────────────────────────────────────────────────────────

interface OAIDeltaToolCall {
	index?: number
	id?: string
	function?: { name?: string; arguments?: string }
}

class OpenAIToAnthropic implements StreamConverter {
	private started = false
	private finished = false
	private model = ""
	private msgId = ""
	private textIndex: number | null = null
	private textOpen = false
	private thinkingIndex: number | null = null
	private thinkingOpen = false
	private tools = new Map<number, { index: number; open: boolean }>()
	private nextIndex = 0
	/** Buffered OpenAI usage (often arrives on a late choices:[] chunk). */
	private promptTokens = 0
	private completionTokens = 0
	private cachedPromptTokens = 0
	private stopReason: string | null = null
	private pendingStop = false

	private ingestUsage(chunk: Record<string, unknown>): void {
		const usage = chunk.usage as Record<string, unknown> | undefined
		if (!usage || typeof usage !== "object") return
		this.promptTokens = tokenCount(usage.prompt_tokens) ??
			tokenCount(usage.input_tokens) ?? this.promptTokens
		this.completionTokens = tokenCount(usage.completion_tokens) ??
			tokenCount(usage.output_tokens) ?? this.completionTokens
		// The two protocols disagree on whether cached input is already counted, so
		// the cached figure has to be carried separately rather than folded in. See
		// `anthropicUsageFromOpenAI`, which the non-streaming path uses for this.
		const details = usage.prompt_tokens_details as Record<string, unknown> | undefined
		this.cachedPromptTokens = tokenCount(details?.cached_tokens) ??
			tokenCount(usage.cache_read_input_tokens) ?? this.cachedPromptTokens
	}

	/**
	 * Anthropic usage for the terminal frame.
	 *
	 * OpenAI's `prompt_tokens` **includes** cached input; Anthropic's
	 * `input_tokens` **excludes** it and is summed with the cache fields to get
	 * billed input. Emitting `prompt_tokens` unchanged kept the total right by
	 * accident while destroying the breakdown, so a client applying Anthropic's
	 * cache-read discount priced every cached token at the full rate. Mirrors the
	 * non-streaming `anthropicUsageFromOpenAI`, including the clamp for an upstream
	 * that reports more cached tokens than it has input.
	 */
	private anthropicUsage(): Record<string, number> {
		const cached = Math.min(this.cachedPromptTokens, this.promptTokens)
		return {
			input_tokens: Math.max(0, this.promptTokens - cached),
			output_tokens: this.completionTokens,
			...(cached > 0 ? { cache_read_input_tokens: cached } : {}),
		}
	}

	private ensureStart(chunk: Record<string, unknown>): string[] {
		if (this.started) return []
		this.started = true
		this.msgId = typeof chunk.id === "string" ? chunk.id : genId("msg")
		this.model = typeof chunk.model === "string" ? chunk.model : ""
		this.ingestUsage(chunk)
		return [encodeSseEvent("message_start", {
			type: "message_start",
			message: {
				id: this.msgId,
				type: "message",
				role: "assistant",
				model: this.model,
				content: [],
				stop_reason: null,
				stop_sequence: null,
				// Prompt tokens may still arrive on a later usage-only chunk; emit
				// what we have and refresh via message_delta when finish/usage lands.
				usage: this.anthropicUsage(),
			},
		})]
	}

	private closeBlocks(): string[] {
		const out: string[] = []
		// Thinking opens before text and must close before it, so the block order a
		// client sees matches the order Anthropic itself emits.
		if (this.thinkingOpen && this.thinkingIndex !== null) {
			out.push(
				encodeSseEvent("content_block_stop", {
					type: "content_block_stop",
					index: this.thinkingIndex,
				}),
			)
			this.thinkingOpen = false
		}
		if (this.textOpen && this.textIndex !== null) {
			out.push(
				encodeSseEvent("content_block_stop", { type: "content_block_stop", index: this.textIndex }),
			)
			this.textOpen = false
		}
		for (const entry of this.tools.values()) {
			if (entry.open) {
				out.push(
					encodeSseEvent("content_block_stop", { type: "content_block_stop", index: entry.index }),
				)
				entry.open = false
			}
		}
		return out
	}

	private emitTerminal(): string[] {
		if (this.finished) return []
		this.finished = true
		const out = this.closeBlocks()
		out.push(encodeSseEvent("message_delta", {
			type: "message_delta",
			delta: {
				stop_reason: this.stopReason ?? "end_turn",
				stop_sequence: null,
			},
			usage: this.anthropicUsage(),
		}))
		out.push(encodeSseEvent("message_stop", { type: "message_stop" }))
		return out
	}

	transform(event: SseEvent): string[] {
		// A provider terminal is final. Direct converter users receive the same
		// idempotent behavior as convertStream and cannot leak late tail frames.
		if (this.finished) return []
		if (providerErrorFromSseEvent(event)) {
			this.finished = true
			return [encodeSseEvent("error", { type: "error", error: errorDetail(event) })]
		}
		if (event.data.trim() === "[DONE]") return this.flush()
		const chunk = parseData(event) as Record<string, unknown> | undefined
		if (!chunk) return []
		const out: string[] = []
		out.push(...this.ensureStart(chunk))
		this.ingestUsage(chunk)

		const choices = chunk.choices as Array<Record<string, unknown>> | undefined
		const choice = choices?.[0]
		// Late OpenAI usage frame often has choices: [] and only usage — if we
		// already saw finish_reason, emit the terminal Anthropic events now with
		// the complete token counts.
		if (this.pendingStop && (!choices || choices.length === 0) && chunk.usage) {
			out.push(...this.emitTerminal())
			return out
		}
		// A finish_reason closes all content blocks. Only a late usage-only frame
		// or the protocol's [DONE] marker may follow it; ignore malformed content
		// tails so they cannot appear after content_block_stop.
		if (this.pendingStop) return out

		const delta = (choice?.delta as Record<string, unknown> | undefined) ?? {}

		// Reasoning models stream their chain-of-thought outside `content`, under
		// `reasoning_content` (DeepSeek, GLM) or `reasoning` (SenseNova). Anthropic's
		// equivalent is a thinking block, so without this the visible thinking is
		// silently dropped on a converted stream — for these models that is most of
		// what was generated, and the non-streaming path already carries it, so the
		// same request would return reasoning or not depending only on `stream`.
		const reasoning = oaiContentToText(
			(delta.reasoning_content ?? delta.reasoning) as Parameters<typeof oaiContentToText>[0],
		)
		if (reasoning.length > 0) {
			if (this.thinkingIndex === null) {
				this.thinkingIndex = this.nextIndex++
				this.thinkingOpen = true
				out.push(encodeSseEvent("content_block_start", {
					type: "content_block_start",
					index: this.thinkingIndex,
					content_block: { type: "thinking", thinking: "" },
				}))
			}
			out.push(encodeSseEvent("content_block_delta", {
				type: "content_block_delta",
				index: this.thinkingIndex,
				delta: { type: "thinking_delta", thinking: reasoning },
			}))
		}

		// A relay may stream `content` as text parts rather than a bare string —
		// notably one that normalizes internally from Anthropic and converts back.
		// Read as a string only, those deltas were dropped and the client received a
		// well-formed stream carrying no text at all.
		const content = oaiContentToText(delta.content as Parameters<typeof oaiContentToText>[0])
		if (content.length > 0) {
			if (this.textIndex === null) {
				this.textIndex = this.nextIndex++
				this.textOpen = true
				out.push(encodeSseEvent("content_block_start", {
					type: "content_block_start",
					index: this.textIndex,
					content_block: { type: "text", text: "" },
				}))
			}
			out.push(encodeSseEvent("content_block_delta", {
				type: "content_block_delta",
				index: this.textIndex,
				delta: { type: "text_delta", text: content },
			}))
		}

		for (const tc of (delta.tool_calls as OAIDeltaToolCall[] | undefined) ?? []) {
			const oaiIdx = tc.index ?? 0
			let entry = this.tools.get(oaiIdx)
			if (!entry) {
				entry = { index: this.nextIndex++, open: true }
				this.tools.set(oaiIdx, entry)
				out.push(encodeSseEvent("content_block_start", {
					type: "content_block_start",
					index: entry.index,
					content_block: {
						type: "tool_use",
						id: tc.id || genId("toolu"),
						name: tc.function?.name ?? "",
						input: {},
					},
				}))
			}
			const args = tc.function?.arguments
			if (typeof args === "string" && args.length > 0) {
				out.push(encodeSseEvent("content_block_delta", {
					type: "content_block_delta",
					index: entry.index,
					delta: { type: "input_json_delta", partial_json: args },
				}))
			}
		}

		const finish = choice?.finish_reason
		if (typeof finish === "string" && finish.length > 0) {
			this.stopReason = openAIFinishToAnthropic(finish, this.tools.size > 0)
			// If this same frame already carries usage, finish now; otherwise wait
			// for a subsequent usage-only chunk (or flush / [DONE]).
			if (chunk.usage) {
				out.push(...this.emitTerminal())
			} else {
				this.pendingStop = true
				out.push(...this.closeBlocks())
			}
		}
		return out
	}

	flush(): string[] {
		if (this.finished || !this.started) return []
		if (this.pendingStop || this.stopReason === null) {
			this.stopReason = this.stopReason ?? "end_turn"
		}
		return this.emitTerminal()
	}
}

// ──────────────────────────────────────────────────────────
// Anthropic messages events  ->  OpenAI chat chunks
// ──────────────────────────────────────────────────────────

class AnthropicToOpenAI implements StreamConverter {
	private id = ""
	private model = ""
	private readonly created = Math.floor(Date.now() / 1000)
	private started = false
	private done = false
	private toolMap = new Map<number, number>() // anthropic block index -> openai tool index
	private nextToolIndex = 0
	private stopReason: string | null = null
	private promptTokens = 0
	private completionTokens = 0
	private cachedPromptTokens = 0

	private chunk(delta: Record<string, unknown>, finishReason: string | null = null): string {
		return encodeSseData({
			id: this.id || genId("chatcmpl"),
			object: "chat.completion.chunk",
			created: this.created,
			model: this.model,
			choices: [{ index: 0, delta, finish_reason: finishReason }],
		})
	}

	transform(event: SseEvent): string[] {
		if (this.done) return []
		if (providerErrorFromSseEvent(event)) {
			this.done = true
			return [encodeSseData({ error: errorDetail(event) })]
		}
		const data = parseData(event) as Record<string, unknown> | undefined
		if (!data) return []
		const type = (data.type as string | undefined) ?? event.event

		switch (type) {
			case "message_start": {
				const message = data.message as Record<string, unknown> | undefined
				this.id = typeof message?.id === "string" ? message.id : genId("chatcmpl")
				this.model = typeof message?.model === "string" ? message.model : ""
				const usage = message?.usage as Record<string, unknown> | undefined
				this.promptTokens = anthropicInputTokens(usage) ?? this.promptTokens
				this.completionTokens = tokenCount(usage?.output_tokens) ?? this.completionTokens
				this.cachedPromptTokens = tokenCount(usage?.cache_read_input_tokens) ??
					this.cachedPromptTokens
				this.started = true
				return [this.chunk({ role: "assistant", content: "" })]
			}
			case "content_block_start": {
				const index = data.index as number
				const block = data.content_block as Record<string, unknown> | undefined
				if (block?.type === "tool_use") {
					const toolIndex = this.nextToolIndex++
					this.toolMap.set(index, toolIndex)
					return [this.chunk({
						tool_calls: [{
							index: toolIndex,
							id: block.id,
							type: "function",
							function: { name: block.name, arguments: "" },
						}],
					})]
				}
				return []
			}
			case "content_block_delta": {
				const index = data.index as number
				const delta = data.delta as Record<string, unknown> | undefined
				if (delta?.type === "text_delta") return [this.chunk({ content: delta.text })]
				// Extended thinking becomes the field OpenAI-compatible reasoning models
				// use, rather than being folded into `content` (which would corrupt the
				// answer) or dropped. The non-streaming converter does the same, so a
				// client sees reasoning either way.
				if (delta?.type === "thinking_delta") {
					return [this.chunk({ reasoning_content: delta.thinking })]
				}
				if (delta?.type === "input_json_delta") {
					const toolIndex = this.toolMap.get(index) ?? 0
					return [this.chunk({
						tool_calls: [{ index: toolIndex, function: { arguments: delta.partial_json } }],
					})]
				}
				return []
			}
			case "content_block_stop":
				return []
			case "message_delta": {
				const delta = data.delta as Record<string, unknown> | undefined
				if (typeof delta?.stop_reason === "string") this.stopReason = delta.stop_reason
				const usage = data.usage as Record<string, unknown> | undefined
				this.completionTokens = tokenCount(usage?.output_tokens) ?? this.completionTokens
				// Some Anthropic streams restate input/cache usage on message_delta.
				this.promptTokens = anthropicInputTokens(usage) ?? this.promptTokens
				this.cachedPromptTokens = tokenCount(usage?.cache_read_input_tokens) ??
					this.cachedPromptTokens
				return []
			}
			case "message_stop":
				return this.finishFrames()
			case "ping":
			default:
				return []
		}
	}

	private finishFrames(): string[] {
		if (this.done) return []
		this.done = true
		const out: string[] = []
		out.push(this.chunk({}, anthropicStopToOpenAI(this.stopReason, this.toolMap.size > 0)))
		out.push(encodeSseData({
			id: this.id || genId("chatcmpl"),
			object: "chat.completion.chunk",
			created: this.created,
			model: this.model,
			choices: [],
			usage: {
				prompt_tokens: this.promptTokens,
				completion_tokens: this.completionTokens,
				total_tokens: this.promptTokens + this.completionTokens,
				...(this.cachedPromptTokens > 0
					? { prompt_tokens_details: { cached_tokens: this.cachedPromptTokens } }
					: {}),
			},
		}))
		out.push(SSE_DONE)
		return out
	}

	flush(): string[] {
		if (!this.started || this.done) return []
		return this.finishFrames()
	}
}

/**
 * Resolve a streaming converter for an `inbound -> target` route. Returns null
 * for identity routes (passthrough; use relayWithUsage) and unsupported pairs.
 */
export function getStreamConverter(
	inbound: EndpointKind,
	target: EndpointKind,
): StreamConverter | null {
	if (inbound === target) return null
	if (inbound === "anthropic.messages" && target === "openai.chat") return new AnthropicToOpenAI()
	if (inbound === "openai.chat" && target === "anthropic.messages") return new OpenAIToAnthropic()
	if (inbound === "openai.responses" && target === "openai.chat") return new ResponsesToChatStream()
	return null
}
