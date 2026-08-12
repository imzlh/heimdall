export type ChatRole = "system" | "user" | "assistant"

export type ChatAssetKind = "image" | "file" | "generated_image"

export interface ChatTextPart {
	type: "text"
	text: string
}

/** Reasoning text explicitly exposed by the upstream, kept separate from the answer. */
export interface ChatReasoningPart {
	type: "reasoning"
	text: string
}

export interface ChatAssetPart {
	type: "asset"
	assetId: string
	kind: ChatAssetKind
	mime: string
	name?: string
	url: string
	/**
	 * For a generated image, the prompt that produced it.
	 *
	 * Carried on the part rather than looked up so rebuilding a turn for the next
	 * request needs no extra read per image. Without it a model reviewing its own
	 * illustrated answer sees only that some image existed, with no way to know
	 * what it depicted — so asked to revise, it has nothing to revise from.
	 */
	prompt?: string
	/**
	 * For a generated image, whether it was produced by editing an existing image.
	 *
	 * Set only on `generated_image` parts. It separates "here is a new picture of
	 * X" from "here is the previous picture changed into X", which the prompt alone
	 * does not convey: an edit prompt describes the finished image, so replayed
	 * without this a model reads its own edit as an unrelated new drawing and
	 * offers to apply the change it already made.
	 */
	editing?: boolean
}

export interface ChatErrorPart {
	type: "error"
	message: string
	/** Machine-readable recovery class; absent on legacy and non-retryable errors. */
	code?: "rate_limit" | "unavailable"
}

/** Durable inline state for a server-owned image tool call. */
export interface ChatImageGenerationPart {
	type: "image_generation"
	generationId: string
	prompt: string
	status: "generating" | "failed"
	message?: string
	/**
	 * Whether the call was editing an existing image rather than drawing a new one.
	 *
	 * Only affects wording — the placeholder while it runs, and the marker a later
	 * request replays — but that wording is the only thing distinguishing "drawing
	 * this" from "changing the one above", which is otherwise invisible both to the
	 * reader watching and to the model reviewing its own answer.
	 */
	editing?: boolean
}

/** Durable, user-visible progress for a non-interrupting server tool call. */
export interface ChatToolActivityPart {
	type: "tool_activity"
	callId: string
	/** Stable server tool name; the UI maps it to a localized label and icon. */
	name: "web_search" | "fetch_url" | "remember" | "forget" | "current_time"
	status: "running" | "success" | "error"
	/** A bounded, safe-to-display description such as a query, URL, or note. */
	detail?: string
	/** Present only for a failed call; never contains credentials or raw response bodies. */
	message?: string
}

export interface ChatAskUserOption {
	label: string
	description: string
}

export interface ChatAskUserQuestion {
	id: string
	header: string
	question: string
	/**
	 * Preset choices, or empty for an open question answered only by typing.
	 *
	 * Empty is a first-class case rather than a degenerate one: some questions have
	 * no enumerable answer set (a name, a port, a path), and forcing two choices
	 * onto one makes the model invent a pair of guesses that are usually both wrong.
	 * The card renders its free-text input either way, so an option-less question
	 * is a text box with a prompt above it.
	 */
	options: ChatAskUserOption[]
	/**
	 * Whether several options may be chosen at once.
	 *
	 * Absent means single-choice, which keeps every question stored before this
	 * field existed reading correctly. It changes only how the card behaves and how
	 * many labels end up joined into `ChatAskUserAnswer.value`; the server treats
	 * the answer as free text in both cases, because the user may always type one
	 * instead of picking.
	 */
	multiSelect?: boolean
}

export interface ChatAskUserAnswer {
	questionId: string
	/**
	 * The answer as the user left it: one label, several labels joined by `, `, or
	 * text they typed themselves.
	 *
	 * Deliberately one string rather than a string array. The value is replayed to
	 * the model as prose inside a tool result, so it has to collapse to text at
	 * some point regardless; doing it here keeps one shape for every question kind
	 * and leaves the stored `ask_user` part readable without a schema migration.
	 */
	value: string
}

/** A durable pause created when the conversational model asks the user a question. */
export interface ChatAskUserPart {
	type: "ask_user"
	requestId: string
	toolCallId: string
	questions: ChatAskUserQuestion[]
	status: "pending" | "answered"
	answers?: ChatAskUserAnswer[]
}

export type ChatContentPart =
	| ChatTextPart
	| ChatReasoningPart
	| ChatAssetPart
	| ChatErrorPart
	| ChatImageGenerationPart
	| ChatToolActivityPart
	| ChatAskUserPart

export interface ChatConversation {
	id: string
	title: string
	model: string
	systemPrompt: string
	/** Conversation-level reasoning effort forwarded to compatible models. */
	reasoningEffort: "low" | "medium" | "high"
	/**
	 * Whether the title is still server-derived and may be replaced by a better
	 * one. Cleared the moment a title is chosen deliberately — by the operator
	 * renaming the conversation, by a caller creating it with a title, or by the
	 * summary written once the opening exchange is known.
	 */
	titleAuto: boolean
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
	/**
	 * The message this one replies to, or null when it opens the conversation.
	 *
	 * A conversation is a tree: editing a message or regenerating an answer adds a
	 * sibling under the same parent rather than replacing anything, and the reader
	 * pages between them. Only one path through the tree is returned at a time.
	 */
	parentId?: string | null
	/** 1-based position of this message among its siblings, for the `< 1/3 >` control. */
	branchIndex?: number
	/** How many variants share this message's parent. 1 means there is nothing to page. */
	branchCount?: number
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
	/** Provenance for a generated image: the prompt it was produced from. */
	prompt?: string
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
		reasoningEffort?: "low" | "medium" | "high"
		/** Offer and require web search for this one run only. */
		webSearch?: boolean
		text?: string
		assetIds?: string[]
		mode?: "text" | "image"
		imageModel?: string
		askResponse?: { requestId: string; answers: ChatAskUserAnswer[] }
		/**
		 * Rewrite this user message instead of appending a new one. The turn is
		 * stored as its sibling, so the wording it replaces stays available behind
		 * the branch control rather than being overwritten or copied into a
		 * separate conversation.
		 */
		editMessageId?: string
	}
	| {
		/**
		 * Answer a question again. A new empty assistant sibling is created beside
		 * `messageId` and streamed into, leaving the previous answer in place.
		 */
		type: "regenerate"
		conversationId: string
		messageId: string
		model: string
		systemPrompt?: string
		reasoningEffort?: "low" | "medium" | "high"
		/** Offer and require web search for this regenerated answer only. */
		webSearch?: boolean
	}
	| {
		/** Resume an assistant reply that was interrupted by a rate limit. */
		type: "continue"
		conversationId: string
		messageId: string
		model: string
		systemPrompt?: string
		reasoningEffort?: "low" | "medium" | "high"
	}
	| { type: "stop"; runId?: string; conversationId?: string }

export type ChatServerEvent =
	| { type: "conversation"; conversation: ChatConversationDetail }
	| { type: "message"; message: ChatMessage }
	| { type: "delta"; messageId: string; text: string }
	| { type: "reasoning_delta"; messageId: string; text: string }
	| { type: "asset"; asset: ChatAsset; messageId?: string; generationId?: string }
	| { type: "done"; runId: string; message: ChatMessage }
	| { type: "stopped"; runId?: string; message?: ChatMessage }
	| { type: "error"; message: string; runId?: string; messageId?: string }
