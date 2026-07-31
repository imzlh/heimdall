/**
 * Pragmatic request/response shapes for the two wire protocols we convert
 * between. These are intentionally NOT exhaustive mirrors of each vendor's API
 * — they cover the fields we actually transform.
 *
 * The request types carry an index signature so callers may read arbitrary
 * provider-specific options. Note that the converters rebuild the request
 * object field-by-field rather than spreading the original, so a field is only
 * carried across a cross-protocol route if it is either (a) explicitly
 * transformed by the converter or (b) listed in
 * `PASSTHROUGH_REQUEST_FIELDS` in `shared.ts`, which forwards generic
 * sampling/control fields (response_format, seed, top_p, presence_penalty, …).
 * Fields outside both sets are intentionally dropped rather than blindly
 * forwarded, since many are protocol-specific and would be invalid upstream.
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
	prompt_tokens_details?: { cached_tokens?: number }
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
	usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number }
}
