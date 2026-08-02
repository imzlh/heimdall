import type { ChatServerEvent, ChatWsClientEvent } from "../types/chat.ts"
import type { EmitChatEvent, SendChatInput } from "../chat/orchestrator.ts"
import { MAX_CHAT_ASSETS_PER_MESSAGE, MAX_CHAT_WS_MESSAGE_CHARS } from "../config/constants.ts"
import { normalizeModelId } from "../core/models/normalize.ts"

export type ChatWsSendFn = (
	input: SendChatInput,
	emit: EmitChatEvent,
	options: { signal: AbortSignal },
) => Promise<void>

export type ChatWsEmitFn = (event: ChatServerEvent) => void

function optionalString(
	payload: Record<string, unknown>,
	key: string,
): string | undefined {
	const value = payload[key]
	if (value === undefined) return undefined
	if (typeof value !== "string") throw new Error(`${key} must be a string`)
	return value
}

export function validateChatWsClientEvent(payload: unknown): ChatWsClientEvent {
	if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
		throw new Error("websocket event must be an object")
	}
	const record = payload as Record<string, unknown>
	if (record.type === "stop") {
		return {
			type: "stop",
			runId: optionalString(record, "runId"),
			conversationId: optionalString(record, "conversationId"),
		}
	}
	if (record.type !== "send") throw new Error("unsupported websocket event")
	const model = normalizeModelId(record.model)
	if (!model) {
		throw new Error("model is required and must be at most 512 characters")
	}
	if (record.imageModel !== undefined && !normalizeModelId(record.imageModel)) {
		throw new Error("imageModel must be at most 512 characters")
	}
	const assetIds = record.assetIds
	if (assetIds !== undefined) {
		if (
			!Array.isArray(assetIds) || assetIds.length > MAX_CHAT_ASSETS_PER_MESSAGE ||
			assetIds.some((id) => typeof id !== "string" || !id)
		) {
			throw new Error(`assetIds must contain at most ${MAX_CHAT_ASSETS_PER_MESSAGE} ids`)
		}
	}
	const mode = record.mode
	if (mode !== undefined && mode !== "text" && mode !== "image") {
		throw new Error("mode must be 'text' or 'image'")
	}
	return {
		type: "send",
		model,
		conversationId: optionalString(record, "conversationId"),
		systemPrompt: optionalString(record, "systemPrompt"),
		text: optionalString(record, "text"),
		assetIds: assetIds as string[] | undefined,
		mode,
		imageModel: optionalString(record, "imageModel"),
	}
}

/**
 * Per-connection WebSocket frame owner for chat `/message`.
 *
 * - `stop` and a superseding `send` abort the in-flight controller **immediately**
 *   (must not wait for the prior run to finish before canceling the body).
 * - Actual `sendChatMessage` work is chained so a new send only starts after the
 *   previous run has fully settled (including abort → `stopped` finalize).
 * - Terminal `stopped` remains single-writer in the orchestrator.
 */
export class ChatWsSession {
	#active: AbortController | null = null
	#chain: Promise<void> = Promise.resolve()
	#send: ChatWsSendFn
	#emit: ChatWsEmitFn
	/**
	 * Conversations this socket has actually sent to.
	 *
	 * `activeConversationRuns` is process-wide and keyed only by conversation id,
	 * so aborting straight from it let any connected client cancel any other
	 * client's generation just by naming a conversation — and ids are handed out
	 * in plaintext by `GET /api/chat/conversations`. A `stop` may only reach a
	 * conversation this socket itself started.
	 */
	#owned = new Set<string>()

	constructor(send: ChatWsSendFn, emit: ChatWsEmitFn) {
		this.#send = send
		this.#emit = emit
	}

	/**
	 * Handle one client frame. Concurrent calls are safe: abort is immediate;
	 * send bodies run strictly one-at-a-time on an internal chain.
	 */
	handleFrame(raw: unknown): Promise<void> {
		if (typeof raw !== "string" || raw.length > MAX_CHAT_WS_MESSAGE_CHARS) {
			this.#emit({ type: "error", message: "websocket frame too large or invalid" })
			return Promise.resolve()
		}
		let payload: ChatWsClientEvent
		try {
			payload = validateChatWsClientEvent(JSON.parse(raw))
		} catch (err) {
			this.#emit({
				type: "error",
				message: err instanceof SyntaxError
					? "invalid JSON websocket frame"
					: err instanceof Error
					? err.message
					: "invalid websocket frame",
			})
			return Promise.resolve()
		}
		if (payload.type === "stop") {
			// Immediate abort; do not queue behind the in-flight send.
			const target = payload.conversationId?.trim()
			if (target && this.#owned.has(target)) {
				activeConversationRuns.get(target)?.controller.abort()
			}
			this.#active?.abort()
			return Promise.resolve()
		}
		// Supersede any in-flight run immediately, then enqueue the new send so
		// it only starts after the prior run (and its abort finalize) finishes.
		// The conversation registry extends that ordering across a reconnected
		// WebSocket, while allowing a detached run to finish in the background.
		this.#active?.abort()
		const conversationId = payload.conversationId?.trim() || undefined
		// Hand the orchestrator the same normalized id the registry is keyed on.
		// An id with surrounding whitespace used to key the registry trimmed while
		// the orchestrator looked up the raw string, found nothing, and silently
		// created a second conversation — forking the history and bypassing the
		// single-run-per-conversation ordering the registry exists to provide.
		payload = { ...payload, conversationId }
		const priorConversationRun = conversationId
			? activeConversationRuns.get(conversationId)
			: undefined
		priorConversationRun?.controller.abort()
		const controller = new AbortController()
		this.#active = controller
		const predecessors = [this.#chain]
		if (priorConversationRun && priorConversationRun.settled !== this.#chain) {
			predecessors.push(priorConversationRun.settled)
		}
		const run = Promise.all(predecessors.map((pending) => pending.catch(() => {}))).then(
			async () => {
				// Clean up even when the run is aborted before it starts: returning
				// early used to skip the `finally`, leaving `#active` set forever and a
				// dead controller pinned in the process-wide registry.
				try {
					if (controller.signal.aborted) return
					await this.#send(payload, this.#emit, { signal: controller.signal })
				} catch (err) {
					this.#emit({
						type: "error",
						message: err instanceof Error ? err.message : String(err),
					})
				} finally {
					if (this.#active === controller) this.#active = null
					if (
						conversationId &&
						activeConversationRuns.get(conversationId)?.controller === controller
					) {
						activeConversationRuns.delete(conversationId)
					}
				}
			},
		)
		this.#chain = run.catch(() => {})
		if (conversationId) {
			this.#owned.add(conversationId)
			activeConversationRuns.set(conversationId, {
				controller,
				settled: this.#chain,
			})
		}
		return run
	}

	/**
	 * Detach the socket without aborting accepted work. The orchestrator persists
	 * deltas and completion, so a browser can reconnect or poll the conversation
	 * without losing a generation because of a transient network break.
	 */
	close(): void {
		// Explicit `stop` remains the cancellation path.
	}

	get hasActiveRun(): boolean {
		return this.#active !== null
	}
}

interface ActiveConversationRun {
	controller: AbortController
	settled: Promise<void>
}

const activeConversationRuns = new Map<string, ActiveConversationRun>()

/** Test-only cleanup for detached runs that intentionally outlive their socket. */
export function resetActiveChatWsRunsForTesting(): void {
	for (const run of activeConversationRuns.values()) run.controller.abort()
	activeConversationRuns.clear()
}
