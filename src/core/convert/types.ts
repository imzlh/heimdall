/**
 * Pragmatic request/response shapes for the two wire protocols we convert
 * between. These are intentionally NOT exhaustive mirrors of each vendor's API
 * — they cover the fields we actually transform. Unknown fields are preserved
 * via index signatures on the request types so we don't silently drop
 * provider-specific options on the request path.
 */

// ── OpenAI Chat Completions ────────────────────────────────────────────────

export interface OAITextPart {
	type: "text"
	text: string
}

export interface OAIImagePart {
	type: "image_url"
	image_url: { url: string; detail?: string }
}

export type OAIContentPart = OAITextPart | OAIImagePart

export interface OAIToolCall {
	id: string
	type: "function"
	function: { name: string; arguments: string }
}

export interface OAIMessage {
	role: "system" | "user" | "assistant" | "tool"
	content: string | OAIContentPart[] | null
	name?: string
	tool_calls?: OAIToolCall[]
	tool_call_id?: string
}

export interface OAITool {
	type: "function"
	function: { name: string; description?: string; parameters?: Record<string, unknown> }
}

export type OAIToolChoice =
	| "auto"
	| "none"
	| "required"
	| { type: "function"; function: { name: string } }

export interface OAIChatRequest {
	model: string
	messages: OAIMessage[]
	max_tokens?: number
	max_completion_tokens?: number
	temperature?: number
	top_p?: number
	stop?: string | string[]
	stream?: boolean
	tools?: OAITool[]
	tool_choice?: OAIToolChoice
	[k: string]: unknown
}

export interface OAIUsage {
	prompt_tokens: number
	completion_tokens: number
	total_tokens: number
}

export interface OAIChatResponse {
	id: string
	object: string
	created: number
	model: string
	choices: Array<{ index: number; message: OAIMessage; finish_reason: string | null }>
	usage?: OAIUsage
}

// ── Anthropic Messages ─────────────────────────────────────────────────────

export interface AntTextBlock {
	type: "text"
	text: string
}

export type AntImageSource =
	| { type: "base64"; media_type: string; data: string }
	| { type: "url"; url: string }

export interface AntImageBlock {
	type: "image"
	source: AntImageSource
}

export interface AntToolUseBlock {
	type: "tool_use"
	id: string
	name: string
	input: Record<string, unknown>
}

export interface AntToolResultBlock {
	type: "tool_result"
	tool_use_id: string
	content: string | AntContentBlock[]
	is_error?: boolean
}

export type AntContentBlock =
	| AntTextBlock
	| AntImageBlock
	| AntToolUseBlock
	| AntToolResultBlock

export interface AntMessage {
	role: "user" | "assistant"
	content: string | AntContentBlock[]
}

export interface AntTool {
	name: string
	description?: string
	input_schema: Record<string, unknown>
}

export type AntToolChoice =
	| { type: "auto" }
	| { type: "any" }
	| { type: "tool"; name: string }

export interface AntRequest {
	model: string
	max_tokens: number
	messages: AntMessage[]
	system?: string | AntTextBlock[]
	temperature?: number
	top_p?: number
	top_k?: number
	stop_sequences?: string[]
	stream?: boolean
	tools?: AntTool[]
	tool_choice?: AntToolChoice
	[k: string]: unknown
}

export interface AntResponse {
	id: string
	type: "message"
	role: "assistant"
	model: string
	content: AntContentBlock[]
	stop_reason: string | null
	stop_sequence: string | null
	usage: { input_tokens: number; output_tokens: number }
}
