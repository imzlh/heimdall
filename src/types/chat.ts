export type ChatRole = "system" | "user" | "assistant"

export type ChatAssetKind = "image" | "file" | "generated_image"

export interface ChatTextPart {
	type: "text"
	text: string
}

export interface ChatAssetPart {
	type: "asset"
	assetId: string
	kind: ChatAssetKind
	mime: string
	name?: string
	url: string
}

export interface ChatErrorPart {
	type: "error"
	message: string
}

export type ChatContentPart = ChatTextPart | ChatAssetPart | ChatErrorPart

export interface ChatConversation {
	id: string
	title: string
	model: string
	systemPrompt: string
	mode: "text" | "image"
	imageModel: string
	createdAt: number
	updatedAt: number
}

export interface ChatConversationSummary extends ChatConversation {
	messageCount: number
	lastMessagePreview: string
}

export interface ChatMessage {
	id: string
	conversationId: string
	role: ChatRole
	content: ChatContentPart[]
	status: "complete" | "streaming" | "error"
	model?: string
	metadata?: Record<string, unknown>
	createdAt: number
	updatedAt: number
}

export interface ChatAsset {
	id: string
	kind: ChatAssetKind
	mime: string
	name: string
	size: number
	sha256: string
	path: string
	url: string
	createdAt: number
}

export interface ChatConversationDetail extends ChatConversation {
	messages: ChatMessage[]
}

export type ChatWsClientEvent =
	| {
		type: "send"
		conversationId?: string
		model: string
		systemPrompt?: string
		text?: string
		assetIds?: string[]
		mode?: "text" | "image"
		imageModel?: string
	}
	| { type: "stop"; runId?: string; conversationId?: string }

export type ChatServerEvent =
	| { type: "conversation"; conversation: ChatConversationDetail }
	| { type: "message"; message: ChatMessage }
	| { type: "delta"; messageId: string; text: string }
	| { type: "asset"; asset: ChatAsset; messageId?: string }
	| { type: "done"; runId: string; message: ChatMessage }
	| { type: "stopped"; runId?: string; message?: ChatMessage }
	| { type: "error"; message: string; runId?: string; messageId?: string }
