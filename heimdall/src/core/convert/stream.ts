import type { EndpointKind } from "../../types/protocol.ts"
import type { SseEvent } from "../../streaming/sse.ts"
import { encodeSseData, encodeSseEvent, SSE_DONE } from "../../streaming/sse.ts"
import { anthropicStopToOpenAI, genId, openAIFinishToAnthropic } from "./shared.ts"

/**
 * Streaming protocol conversion.
 *
 * Unlike the non-streaming converters in to-openai.ts / to-anthropic.ts, these
 * are stateful event machines: they consume parsed upstream SSE events and emit
 * already-encoded SSE frame strings for the client. Block indices and tool-call
 * indices must be tracked across events.
 */

export interface StreamConverter {
	/** Transform one upstream SSE event into zero or more client SSE frames. */
	transform(event: SseEvent): string[]
	/** Emit any closing frames if the upstream ended without a terminal event. */
	flush(): string[]
}

function parseData(event: SseEvent): unknown | undefined {
	const payload = event.data.trim()
	if (!payload || payload === "[DONE]") return undefined
	try {
		return JSON.parse(payload)
	} catch {
		return undefined
	}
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
	private tools = new Map<number, { index: number; open: boolean }>()
	private nextIndex = 0

	private ensureStart(chunk: Record<string, unknown>): string[] {
		if (this.started) return []
		this.started = true
		this.msgId = typeof chunk.id === "string" ? chunk.id : genId("msg")
		this.model = typeof chunk.model === "string" ? chunk.model : ""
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
				usage: { input_tokens: 0, output_tokens: 0 },
			},
		})]
	}

	private closeBlocks(): string[] {
		const out: string[] = []
		if (this.textOpen && this.textIndex !== null) {
			out.push(encodeSseEvent("content_block_stop", { type: "content_block_stop", index: this.textIndex }))
			this.textOpen = false
		}
		for (const entry of this.tools.values()) {
			if (entry.open) {
				out.push(encodeSseEvent("content_block_stop", { type: "content_block_stop", index: entry.index }))
				entry.open = false
			}
		}
		return out
	}

	transform(event: SseEvent): string[] {
		if (event.data.trim() === "[DONE]") return this.flush()
		const chunk = parseData(event) as Record<string, unknown> | undefined
		if (!chunk) return []
		const out: string[] = []
		out.push(...this.ensureStart(chunk))

		const choice = (chunk.choices as Array<Record<string, unknown>> | undefined)?.[0]
		const delta = (choice?.delta as Record<string, unknown> | undefined) ?? {}

		const content = delta.content
		if (typeof content === "string" && content.length > 0) {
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
			out.push(...this.closeBlocks())
			const usage = chunk.usage as Record<string, unknown> | undefined
			const outputTokens = typeof usage?.completion_tokens === "number" ? usage.completion_tokens : 0
			out.push(encodeSseEvent("message_delta", {
				type: "message_delta",
				delta: { stop_reason: openAIFinishToAnthropic(finish, this.tools.size > 0), stop_sequence: null },
				usage: { output_tokens: outputTokens },
			}))
			out.push(encodeSseEvent("message_stop", { type: "message_stop" }))
			this.finished = true
		}
		return out
	}

	flush(): string[] {
		if (this.finished || !this.started) return []
		this.finished = true
		const out = this.closeBlocks()
		out.push(encodeSseEvent("message_delta", {
			type: "message_delta",
			delta: { stop_reason: "end_turn", stop_sequence: null },
			usage: { output_tokens: 0 },
		}))
		out.push(encodeSseEvent("message_stop", { type: "message_stop" }))
		return out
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
		const data = parseData(event) as Record<string, unknown> | undefined
		if (!data) return []
		const type = (data.type as string | undefined) ?? event.event

		switch (type) {
			case "message_start": {
				const message = data.message as Record<string, unknown> | undefined
				this.id = typeof message?.id === "string" ? message.id : genId("chatcmpl")
				this.model = typeof message?.model === "string" ? message.model : ""
				const usage = message?.usage as Record<string, unknown> | undefined
				if (typeof usage?.input_tokens === "number") this.promptTokens = usage.input_tokens
				if (typeof usage?.output_tokens === "number") this.completionTokens = usage.output_tokens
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
				if (typeof usage?.output_tokens === "number") this.completionTokens = usage.output_tokens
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
	return null
}
