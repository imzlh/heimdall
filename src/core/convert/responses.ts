import type {
	OAIChatRequest,
	OAIChatResponse,
	OAIContentPart,
	OAIMessage,
	StreamConverter,
} from "./types.ts"
import type { SseEvent } from "../../types/sse.ts"
import { encodeSseData, providerErrorFromSseEvent, SSE_DONE } from "../../streaming/sse.ts"

export type UploadResponseImage = (part: {
	mime: string
	bytes: Uint8Array
	name: string
}) => Promise<string>

function decodeDataUrl(
	raw: string,
	index: number,
): { mime: string; bytes: Uint8Array; name: string } {
	const match = /^data:([^;,]+);base64,(.*)$/is.exec(raw)
	if (!match) throw new Error("Responses image input must be a base64 data URL")
	const mime = match[1].toLowerCase()
	if (!mime.startsWith("image/")) {
		throw new Error("Responses image input must use an image/* MIME type")
	}
	if (!match[2].trim()) throw new Error("Responses image input contains empty base64 data")
	let binary: string
	try {
		binary = atob(match[2])
	} catch {
		throw new Error("Responses image input contains invalid base64")
	}
	const bytes = new Uint8Array(binary.length)
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
	const extension = mime === "image/jpeg"
		? "jpg"
		: mime.startsWith("image/")
		? mime.slice(6)
		: "bin"
	return { mime, bytes, name: `image-${index + 1}.${extension}` }
}

async function responseContent(
	content: OAIMessage["content"],
	upload: UploadResponseImage,
): Promise<string | Array<Record<string, unknown>>> {
	if (typeof content === "string") return content
	if (!content) return ""
	const out: Array<Record<string, unknown>> = []
	let imageIndex = 0
	for (const part of content as OAIContentPart[]) {
		if (part.type === "text") {
			out.push({ type: "input_text", text: part.text })
			continue
		}
		const imageUrl = part.image_url.url.trim()
		const detail = part.image_url.detail ? { detail: part.image_url.detail } : {}
		if (imageUrl.toLowerCase().startsWith("data:")) {
			const decoded = decodeDataUrl(imageUrl, imageIndex++)
			out.push({ type: "input_image", file_id: await upload(decoded), ...detail })
			continue
		}
		let protocol: string
		try {
			protocol = new URL(imageUrl).protocol
		} catch {
			throw new Error("Responses image input must be an absolute http(s) URL or data URL")
		}
		if (protocol !== "http:" && protocol !== "https:") {
			throw new Error("Responses image input URL must use http or https")
		}
		// Responses accepts remote images directly. Uploading only data URLs keeps
		// binary inputs compatible with relays that require file ids without turning
		// a valid remote URL into an unnecessary file-service dependency.
		out.push({ type: "input_image", image_url: imageUrl, ...detail })
	}
	return out
}

/** Convert a Chat Completions request into an OpenAI Responses request. */
export async function chatRequestToResponses(
	body: OAIChatRequest,
	upload: UploadResponseImage,
): Promise<Record<string, unknown>> {
	const input: Array<Record<string, unknown>> = []
	for (const message of body.messages) {
		if (message.role === "tool") {
			input.push({
				type: "function_call_output",
				call_id: message.tool_call_id ?? "",
				output: typeof message.content === "string"
					? message.content
					: JSON.stringify(message.content),
			})
			continue
		}
		const content = await responseContent(message.content, upload)
		if (
			(typeof content === "string" && content) || (Array.isArray(content) && content.length > 0)
		) {
			input.push({ type: "message", role: message.role, content })
		}
		for (const call of message.tool_calls ?? []) {
			input.push({
				type: "function_call",
				call_id: call.id,
				name: call.function.name,
				arguments: call.function.arguments,
			})
		}
	}
	const tools = body.tools?.map((tool) => ({
		type: "function",
		name: tool.function.name,
		...(tool.function.description ? { description: tool.function.description } : {}),
		parameters: tool.function.parameters ?? {},
	}))
	const toolChoice = typeof body.tool_choice === "object" &&
			body.tool_choice?.type === "function"
		? { type: "function", name: body.tool_choice.function.name }
		: body.tool_choice
	return {
		model: body.model,
		input,
		stream: body.stream === true,
		...(body.max_completion_tokens ?? body.max_tokens
			? { max_output_tokens: body.max_completion_tokens ?? body.max_tokens }
			: {}),
		...(typeof body.reasoning_effort === "string"
			? { reasoning: { effort: body.reasoning_effort } }
			: {}),
		...(tools?.length ? { tools } : {}),
		...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
	}
}

function responseText(output: unknown): string {
	if (!Array.isArray(output)) return ""
	const chunks: string[] = []
	for (const item of output) {
		const record = item as Record<string, unknown>
		if (record.type !== "message" || !Array.isArray(record.content)) continue
		for (const part of record.content) {
			const value = part as Record<string, unknown>
			if (value.type === "output_text" && typeof value.text === "string") chunks.push(value.text)
		}
	}
	return chunks.join("")
}

/** Convert a complete Responses body back to Chat Completions. */
export function responsesResponseToChat(body: Record<string, unknown>): OAIChatResponse {
	const output = Array.isArray(body.output) ? body.output as Array<Record<string, unknown>> : []
	const calls = output.filter((item) => item.type === "function_call").map((item) => ({
		id: typeof item.call_id === "string" ? item.call_id : String(item.id ?? ""),
		type: "function" as const,
		function: {
			name: typeof item.name === "string" ? item.name : "",
			arguments: typeof item.arguments === "string" ? item.arguments : "",
		},
	}))
	const usage = body.usage as Record<string, unknown> | undefined
	const prompt = Number(usage?.input_tokens ?? 0)
	const completion = Number(usage?.output_tokens ?? 0)
	return {
		id: typeof body.id === "string" ? body.id : "",
		object: "chat.completion",
		created: typeof body.created_at === "number" ? body.created_at : 0,
		model: typeof body.model === "string" ? body.model : "",
		choices: [{
			index: 0,
			message: {
				role: "assistant",
				content: responseText(output),
				...(calls.length ? { tool_calls: calls } : {}),
			},
			finish_reason: calls.length ? "tool_calls" : "stop",
		}],
		usage: {
			prompt_tokens: prompt,
			completion_tokens: completion,
			total_tokens: prompt + completion,
		},
	}
}

/** Responses SSE -> Chat Completions SSE. */
export class ResponsesToChatStream implements StreamConverter {
	private id = ""
	private model = ""
	private created = Math.floor(Date.now() / 1000)
	private done = false
	private calls = new Map<string, { index: number; emitted: string }>()
	private callsByOutputIndex = new Map<number, { index: number; emitted: string }>()

	private chunk(delta: Record<string, unknown>, finish_reason: string | null = null): string {
		return encodeSseData({
			id: this.id,
			object: "chat.completion.chunk",
			created: this.created,
			model: this.model,
			choices: [{ index: 0, delta, finish_reason }],
		})
	}

	transform(event: SseEvent): string[] {
		if (this.done) return []
		const providerError = providerErrorFromSseEvent(event)
		if (providerError) {
			this.done = true
			return [
				encodeSseData({
					error: { message: providerError.providerMessage, type: "upstream_error" },
				}),
			]
		}
		let data: Record<string, unknown>
		try {
			data = JSON.parse(event.data)
		} catch {
			return []
		}
		const type = typeof data.type === "string" ? data.type : event.event
		if (type === "response.created") {
			const response = data.response as Record<string, unknown> | undefined
			this.id = typeof response?.id === "string" ? response.id : ""
			this.model = typeof response?.model === "string" ? response.model : ""
			this.created = typeof response?.created_at === "number" ? response.created_at : this.created
			return [this.chunk({ role: "assistant", content: "" })]
		}
		if (type === "response.output_text.delta" && typeof data.delta === "string") {
			return [this.chunk({ content: data.delta })]
		}
		if (
			(type === "response.reasoning_text.delta" ||
				type === "response.reasoning_summary_text.delta") && typeof data.delta === "string"
		) {
			return [this.chunk({ reasoning_content: data.delta })]
		}
		if (type === "response.output_item.added") {
			const item = data.item as Record<string, unknown> | undefined
			if (item?.type !== "function_call") return []
			const callId = typeof item.call_id === "string" ? item.call_id : String(item.id ?? "")
			const index = this.calls.size
			const entry = { index, emitted: "" }
			this.calls.set(callId, entry)
			if (typeof data.output_index === "number") {
				this.callsByOutputIndex.set(data.output_index, entry)
			}
			return [
				this.chunk({
					tool_calls: [{
						index,
						id: callId,
						type: "function",
						function: { name: item.name ?? "", arguments: "" },
					}],
				}),
			]
		}
		if (type === "response.function_call_arguments.delta" && typeof data.delta === "string") {
			const callId = typeof data.call_id === "string" ? data.call_id : ""
			const entry = this.calls.get(callId) ??
				(typeof data.output_index === "number"
					? this.callsByOutputIndex.get(data.output_index)
					: undefined)
			if (!entry) return []
			entry.emitted += data.delta
			return [
				this.chunk({ tool_calls: [{ index: entry.index, function: { arguments: data.delta } }] }),
			]
		}
		if (type === "response.completed" || type === "response.incomplete") {
			this.done = true
			const response = data.response as Record<string, unknown> | undefined
			const usage = response?.usage as Record<string, unknown> | undefined
			const prompt = Number(usage?.input_tokens ?? 0)
			const completion = Number(usage?.output_tokens ?? 0)
			return [
				this.chunk(
					{},
					this.calls.size ? "tool_calls" : type === "response.incomplete" ? "length" : "stop",
				),
				encodeSseData({
					id: this.id,
					object: "chat.completion.chunk",
					created: this.created,
					model: this.model,
					choices: [],
					usage: {
						prompt_tokens: prompt,
						completion_tokens: completion,
						total_tokens: prompt + completion,
					},
				}),
				SSE_DONE,
			]
		}
		return []
	}

	flush(): string[] {
		if (this.done) return []
		this.done = true
		throw new Error("Responses stream ended before a terminal event")
	}
}
