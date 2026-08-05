import type {
	AntContentBlock,
	AntRequest,
	AntResponse,
	AntToolChoice,
	OAIChatRequest,
	OAIChatResponse,
	OAIContentPart,
	OAIMessage,
	OAIToolCall,
	OAIToolChoice,
} from "./types.ts"
import {
	anthropicStopToOpenAI,
	antImageSourceToUrl,
	antToolResultToText,
	convertReasoningRequest,
	copyPassthroughFields,
	genId,
	openAIUsageFromAnthropic,
} from "./shared.ts"

/**
 * Produce OpenAI Chat shapes. Used for two flows:
 *   - anthropic.messages inbound -> openai.chat upstream  (request conversion)
 *   - openai.chat inbound served by anthropic upstream     (response conversion:
 *     upstream Anthropic response -> OpenAI response for the client)
 */

function systemToText(system: AntRequest["system"]): string {
	if (!system) return ""
	if (typeof system === "string") return system
	return system.map((b) => b.type === "text" ? b.text : "").join("")
}

function antToolChoiceToOpenAI(choice: AntToolChoice): OAIToolChoice {
	switch (choice.type) {
		case "auto":
			return "auto"
		case "any":
			return "required"
		case "tool":
			return { type: "function", function: { name: choice.name } }
	}
}

function assistantBlocksToMessage(blocks: AntContentBlock[]): OAIMessage {
	let text = ""
	const toolCalls: OAIToolCall[] = []
	for (const b of blocks) {
		if (b.type === "text") text += b.text
		else if (b.type === "tool_use") {
			toolCalls.push({
				id: b.id,
				type: "function",
				function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
			})
		}
	}
	const msg: OAIMessage = { role: "assistant", content: text.length > 0 ? text : null }
	if (toolCalls.length > 0) msg.tool_calls = toolCalls
	return msg
}

/**
 * A user-role Anthropic message can carry text, images, AND tool_result blocks.
 * OpenAI represents tool results as separate `role:"tool"` messages that must
 * precede any follow-up user content, so we split them out (preserving order).
 */
function userBlocksToMessages(blocks: AntContentBlock[]): OAIMessage[] {
	const out: OAIMessage[] = []
	const parts: OAIContentPart[] = []
	for (const b of blocks) {
		if (b.type === "tool_result") {
			out.push({
				role: "tool",
				tool_call_id: b.tool_use_id,
				content: antToolResultToText(b.content),
			})
		} else if (b.type === "text") {
			parts.push({ type: "text", text: b.text })
		} else if (b.type === "image") {
			parts.push({ type: "image_url", image_url: { url: antImageSourceToUrl(b.source) } })
		}
	}
	if (parts.length === 1 && parts[0].type === "text") {
		out.push({ role: "user", content: parts[0].text })
	} else if (parts.length > 0) {
		out.push({ role: "user", content: parts })
	}
	return out
}

export function anthropicRequestToOpenAI(req: AntRequest): OAIChatRequest {
	const messages: OAIMessage[] = []
	const sys = systemToText(req.system)
	if (sys.length > 0) messages.push({ role: "system", content: sys })

	for (const m of req.messages) {
		if (typeof m.content === "string") {
			messages.push({ role: m.role, content: m.content })
		} else if (m.role === "assistant") {
			messages.push(assistantBlocksToMessage(m.content))
		} else {
			for (const msg of userBlocksToMessages(m.content)) messages.push(msg)
		}
	}

	const out: OAIChatRequest = { model: req.model, messages, max_tokens: req.max_tokens }
	if (req.temperature !== undefined) out.temperature = req.temperature
	if (req.top_p !== undefined) out.top_p = req.top_p
	if (req.stop_sequences && req.stop_sequences.length > 0) out.stop = req.stop_sequences
	if (req.stream !== undefined) out.stream = req.stream
	if (req.tools) {
		out.tools = req.tools.map((t) => ({
			type: "function",
			function: { name: t.name, description: t.description, parameters: t.input_schema },
		}))
	}
	if (req.tool_choice) out.tool_choice = antToolChoiceToOpenAI(req.tool_choice)
	// Note: Anthropic top_k has no OpenAI equivalent and is intentionally dropped.
	// Forward generic sampling/control fields (response_format, seed, …) that the
	// field-by-field mapping above would otherwise silently discard, then turn an
	// extended-thinking request into the label OpenAI models take — dropping it
	// left the client unable to tell a declined thought from a discarded request.
	copyPassthroughFields(req, out, "openai")
	convertReasoningRequest(req as Record<string, unknown>, out, "openai")
	return out
}

export function anthropicResponseToOpenAI(resp: AntResponse): OAIChatResponse {
	let text = ""
	let thinking = ""
	const toolCalls: OAIToolCall[] = []
	for (const b of resp.content ?? []) {
		if (b.type === "text") text += b.text
		else if (b.type === "thinking") thinking += b.thinking
		else if (b.type === "tool_use") {
			toolCalls.push({
				id: b.id,
				type: "function",
				function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
			})
		}
	}
	const message: OAIMessage = { role: "assistant", content: text.length > 0 ? text : null }
	// Surface extended thinking under the field name OpenAI-compatible reasoning
	// models use, rather than folding it into `content` (which would corrupt the
	// answer) or discarding it.
	if (thinking.length > 0) message.reasoning_content = thinking
	if (toolCalls.length > 0) message.tool_calls = toolCalls

	return {
		id: resp.id || genId("chatcmpl"),
		object: "chat.completion",
		created: Math.floor(Date.now() / 1000),
		model: resp.model,
		choices: [{
			index: 0,
			message,
			finish_reason: anthropicStopToOpenAI(resp.stop_reason, toolCalls.length > 0),
		}],
		usage: resp.usage ? openAIUsageFromAnthropic(resp.usage) : undefined,
	}
}
