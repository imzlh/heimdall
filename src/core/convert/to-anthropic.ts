import type {
	AntContentBlock,
	AntMessage,
	AntRequest,
	AntResponse,
	AntTool,
	AntToolChoice,
	OAIChatRequest,
	OAIChatResponse,
	OAIContentPart,
	OAITool,
	OAIToolChoice,
} from "./types.ts"
import {
	anthropicUsageFromOpenAI,
	convertReasoningRequest,
	copyPassthroughFields,
	DEFAULT_MAX_TOKENS,
	genId,
	oaiContentToText,
	openAIFinishToAnthropic,
	safeParseJson,
	urlToAntImageSource,
} from "./shared.ts"

/**
 * Produce Anthropic Messages shapes. Used for two flows:
 *   - openai.chat inbound -> anthropic.messages upstream   (request conversion)
 *   - anthropic.messages inbound served by openai upstream  (response conversion:
 *     upstream OpenAI response -> Anthropic response for the client)
 */

function oaiToolChoiceToAnthropic(choice: OAIToolChoice): AntToolChoice | undefined {
	if (choice === "auto") return { type: "auto" }
	if (choice === "required") return { type: "any" }
	if (choice === "none") return undefined // Anthropic has no explicit "none"
	if (typeof choice === "object" && choice.type === "function") {
		return { type: "tool", name: choice.function.name }
	}
	return undefined
}

function oaiToolsToAnthropic(tools: OAITool[]): AntTool[] {
	return tools.map((t) => ({
		name: t.function.name,
		description: t.function.description,
		input_schema: t.function.parameters ?? { type: "object", properties: {} },
	}))
}

function oaiContentToAntBlocks(content: string | OAIContentPart[] | null): AntContentBlock[] {
	if (!content) return []
	if (typeof content === "string") {
		return content.length > 0 ? [{ type: "text", text: content }] : []
	}
	const blocks: AntContentBlock[] = []
	for (const p of content) {
		if (p.type === "text") blocks.push({ type: "text", text: p.text })
		else if (p.type === "image_url") {
			blocks.push({ type: "image", source: urlToAntImageSource(p.image_url.url) })
		}
	}
	return blocks
}

function blocksOf(content: AntMessage["content"]): AntContentBlock[] {
	return typeof content === "string"
		? (content.length > 0 ? [{ type: "text", text: content }] : [])
		: content
}

/**
 * Anthropic requires strictly alternating user/assistant turns. OpenAI does
 * not, and tool results arrive as standalone `role:"tool"` messages. After
 * mapping each message we merge adjacent same-role messages by concatenating
 * their content blocks.
 */
function mergeConsecutive(messages: AntMessage[]): AntMessage[] {
	const out: AntMessage[] = []
	for (const m of messages) {
		const prev = out[out.length - 1]
		if (prev && prev.role === m.role) {
			prev.content = [...blocksOf(prev.content), ...blocksOf(m.content)]
		} else {
			out.push({ role: m.role, content: m.content })
		}
	}
	return out
}

export function openAIRequestToAnthropic(
	req: OAIChatRequest,
	defaultMaxTokens = DEFAULT_MAX_TOKENS,
): AntRequest {
	const systemParts: string[] = []
	const mapped: AntMessage[] = []

	for (const m of req.messages) {
		if (m.role === "system") {
			const t = oaiContentToText(m.content)
			if (t.length > 0) systemParts.push(t)
		} else if (m.role === "tool") {
			// tool result -> a user message carrying a tool_result block
			mapped.push({
				role: "user",
				content: [{
					type: "tool_result",
					tool_use_id: m.tool_call_id ?? "",
					content: oaiContentToText(m.content),
				}],
			})
		} else if (m.role === "assistant") {
			const blocks: AntContentBlock[] = []
			const text = oaiContentToText(m.content)
			if (text.length > 0) blocks.push({ type: "text", text })
			for (const tc of m.tool_calls ?? []) {
				blocks.push({
					type: "tool_use",
					id: tc.id,
					name: tc.function.name,
					input: safeParseJson(tc.function.arguments),
				})
			}
			mapped.push({ role: "assistant", content: blocks })
		} else {
			mapped.push({ role: "user", content: oaiContentToAntBlocks(m.content) })
		}
	}

	const out: AntRequest = {
		model: req.model,
		max_tokens: req.max_tokens ?? req.max_completion_tokens ?? defaultMaxTokens,
		messages: mergeConsecutive(mapped),
	}
	if (systemParts.length > 0) out.system = systemParts.join("\n\n")
	if (req.temperature !== undefined) out.temperature = req.temperature
	if (req.top_p !== undefined) out.top_p = req.top_p
	if (req.stop !== undefined) out.stop_sequences = Array.isArray(req.stop) ? req.stop : [req.stop]
	if (req.stream !== undefined) out.stream = req.stream
	// Anthropic has no explicit `none`: omitting only tool_choice would leave its
	// default `auto` behavior active, so omit the tool definitions as well.
	if (req.tools && req.tool_choice !== "none") out.tools = oaiToolsToAnthropic(req.tools)
	if (req.tool_choice) {
		const tc = oaiToolChoiceToAnthropic(req.tool_choice)
		if (tc) out.tool_choice = tc
	}
	// Forward the fields Anthropic also accepts, then translate the reasoning
	// request into the shape it actually understands. Fields that exist only in
	// the OpenAI dialect are deliberately not copied: Anthropic rejects unknown
	// top-level fields, so forwarding them 400s an otherwise valid request.
	copyPassthroughFields(req, out, "anthropic")
	convertReasoningRequest(req as Record<string, unknown>, out, "anthropic")
	return out
}

export function openAIResponseToAnthropic(resp: OAIChatResponse): AntResponse {
	const choice = resp.choices?.[0]
	const msg = choice?.message
	const blocks: AntContentBlock[] = []
	// Reasoning precedes the answer, matching how Anthropic orders a thinking
	// block ahead of its text. Providers disagree on the field name, so accept
	// either. Without this the model's visible thinking is dropped on conversion,
	// and for a reasoning model that can be most of what the user paid for.
	const reasoning = msg?.reasoning_content ?? msg?.reasoning
	if (typeof reasoning === "string" && reasoning.length > 0) {
		blocks.push({ type: "thinking", thinking: reasoning })
	}
	const text = oaiContentToText(msg?.content)
	if (text.length > 0) blocks.push({ type: "text", text })
	for (const tc of msg?.tool_calls ?? []) {
		blocks.push({
			type: "tool_use",
			id: tc.id,
			name: tc.function.name,
			input: safeParseJson(tc.function.arguments),
		})
	}
	return {
		id: resp.id || genId("msg"),
		type: "message",
		role: "assistant",
		model: resp.model,
		content: blocks,
		stop_reason: openAIFinishToAnthropic(
			choice?.finish_reason,
			(msg?.tool_calls?.length ?? 0) > 0,
		),
		stop_sequence: null,
		usage: anthropicUsageFromOpenAI(resp.usage),
	}
}
