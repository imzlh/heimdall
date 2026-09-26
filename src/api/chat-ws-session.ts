import type { ChatAskUserAnswer, ChatServerEvent, ChatWsClientEvent } from "../types/chat.ts"
import type { EmitChatEvent, SendChatInput } from "../chat/orchestrator.ts"
import {
	MAX_ASK_USER_ANSWER_CHARS,
	MAX_ASK_USER_QUESTION_ID_CHARS,
	MAX_ASK_USER_QUESTIONS,
	MAX_CHAT_ASSETS_PER_MESSAGE,
	MAX_CHAT_WS_MESSAGE_CHARS,
} from "../config/constants.ts"
import { normalizeModelId } from "../core/models/normalize.ts"

export type ChatWsSendFn = (
	input: SendChatInput,
	emit: EmitChatEvent,
	options: { signal: AbortSignal },
) => Promise<void>

export type ChatWsEmitFn = (event: ChatServerEvent) => void

/**
 * How many accepted runs may outlive their socket at once.
 *
 * `close()` deliberately does not abort accepted work so a browser that loses
 * its connection can reconnect without losing a generation. That grace is also
 * the cheapest denial-of-service in the service: opening a socket, sending one
 * frame and closing costs a client nothing while each surviving run holds a
 * funded upstream generation and a stream of database writes. Detaching is rare
 * and short-lived in normal use (a reconnect window measured in seconds), so a
 * small ceiling covers every honest reconnect while capping what a burst of
 * open-send-close sockets can leave running behind it. Runs on a live socket
 * are not counted here; they are bounded by the connection itself.
 */
const MAX_DETACHED_CHAT_RUNS = 8

function optionalString(
	payload: Record<string, unknown>,
	key: string,
): string | undefined {
	const value = payload[key]
	if (value === undefined) return undefined
	if (typeof value !== "string") throw new Error(`${key} must be a string`)
	return value
}

function optionalAskResponse(
	record: Record<string, unknown>,
): { requestId: string; answers: ChatAskUserAnswer[] } | undefined {
	const raw = record.askResponse
	if (raw === undefined) return undefined
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error("askResponse must be an object")
	}
	const response = raw as Record<string, unknown>
	const requestId = optionalString(response, "requestId")?.trim()
	if (!requestId || requestId.length > 200) throw new Error("askResponse.requestId is invalid")
	if (
		!Array.isArray(response.answers) || response.answers.length < 1 ||
		response.answers.length > MAX_ASK_USER_QUESTIONS
	) {
		throw new Error(
			`askResponse.answers must contain one to ${MAX_ASK_USER_QUESTIONS} answers`,
		)
	}
	const answers = response.answers.map((rawAnswer) => {
		if (!rawAnswer || typeof rawAnswer !== "object" || Array.isArray(rawAnswer)) {
			throw new Error("askResponse answer is invalid")
		}
		const answer = rawAnswer as Record<string, unknown>
		const questionId = optionalString(answer, "questionId")?.trim()
		const value = optionalString(answer, "value")?.trim()
		if (
			!questionId || questionId.length > MAX_ASK_USER_QUESTION_ID_CHARS || !value ||
			value.length > MAX_ASK_USER_ANSWER_CHARS
		) {
			throw new Error("askResponse answer is invalid")
		}
		return { questionId, value }
	})
	return { requestId, answers }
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
	if (record.type === "regenerate" || record.type === "continue") {
		const model = normalizeModelId(record.model)
		if (!model) {
			throw new Error("model is required and must be at most 512 characters")
		}
		const conversationId = optionalString(record, "conversationId")?.trim()
		if (!conversationId) throw new Error("conversationId is required")
		const messageId = optionalString(record, "messageId")?.trim()
		if (!messageId) throw new Error("messageId is required")
		const effort = optionalString(record, "reasoningEffort")
		if (effort !== undefined && !["low", "medium", "high"].includes(effort)) {
			throw new Error("reasoningEffort must be low, medium, or high")
		}
		if (record.webSearch !== undefined && typeof record.webSearch !== "boolean") {
			throw new Error("webSearch must be a boolean")
		}
		return {
			type: record.type,
			conversationId,
			messageId,
			model,
			systemPrompt: optionalString(record, "systemPrompt"),
			reasoningEffort: effort as "low" | "medium" | "high" | undefined,
			...(record.type === "regenerate"
				? { webSearch: record.webSearch as boolean | undefined }
				: {}),
		}
	}
	if (record.type !== "send") throw new Error("unsupported websocket event")
	const model = normalizeModelId(record.model)
	if (!model) {
		throw new Error("model is required and must be at most 512 characters")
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
	const reasoningEffort = optionalString(record, "reasoningEffort")
	if (reasoningEffort !== undefined && !["low", "medium", "high"].includes(reasoningEffort)) {
		throw new Error("reasoningEffort must be low, medium, or high")
	}
	if (record.webSearch !== undefined && typeof record.webSearch !== "boolean") {
		throw new Error("webSearch must be a boolean")
	}
	const editMessageId = optionalString(record, "editMessageId")?.trim()
	if (editMessageId !== undefined && (!editMessageId || editMessageId.length > 200)) {
		throw new Error("editMessageId is invalid")
	}
	return {
		type: "send",
		model,
		conversationId: optionalString(record, "conversationId"),
		systemPrompt: optionalString(record, "systemPrompt"),
		reasoningEffort: reasoningEffort as "low" | "medium" | "high" | undefined,
		webSearch: record.webSearch as boolean | undefined,
		text: optionalString(record, "text"),
		assetIds: assetIds as string[] | undefined,
		askResponse: optionalAskResponse(record),
		...(editMessageId ? { editMessageId } : {}),
		// `mode` and `imageModel` belonged to the removed direct-image UI. Ignore
		// them even when an old cached page still sends them: every web-chat turn
		// is a text-model turn, and image generation is reached only when that
		// model calls the server-owned generate_image tool.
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
	 * Registry entries for runs this socket started that have not settled yet,
	 * including one whose conversation id is still unknown. `close()` needs to
	 * hand exactly these to the detached-run budget.
	 *
	 * A run adopted via `#mayControl` joins this set too: adoption transfers
	 * responsibility for the run, and that includes handing it to the budget if
	 * this socket also goes away.
	 */
	#live = new Set<ActiveConversationRun>()
	#closed = false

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
			if (target && this.#mayControl(target)) {
				activeConversationRuns.get(target)?.controller.abort()
			}
			this.#active?.abort()
			return Promise.resolve()
		}
		if (this.#closed) {
			// Frames after a close would create runs no socket can ever observe or
			// stop, sidestepping the detached-run budget entirely.
			this.#emit({ type: "error", message: "websocket session is closed" })
			return Promise.resolve()
		}
		const conversationId = payload.conversationId?.trim() || undefined
		// Hand the orchestrator the same normalized id the registry is keyed on.
		// An id with surrounding whitespace used to key the registry trimmed while
		// the orchestrator looked up the raw string, found nothing, and silently
		// created a second conversation — forking the history and bypassing the
		// single-run-per-conversation ordering the registry exists to provide.
		//
		// `regenerate` becomes an ordinary run input carrying the message to answer
		// again, so branch creation inherits the whole ownership, superseding and
		// detached-run protocol below rather than needing a second copy of it.
		const input: SendChatInput = payload.type === "regenerate"
			? {
				conversationId,
				model: payload.model,
				systemPrompt: payload.systemPrompt,
				reasoningEffort: payload.reasoningEffort,
				webSearch: payload.webSearch,
				regenerateMessageId: payload.messageId,
			}
			: payload.type === "continue"
			? {
				conversationId,
				model: payload.model,
				systemPrompt: payload.systemPrompt,
				reasoningEffort: payload.reasoningEffort,
				continueMessageId: payload.messageId,
			}
			: { ...payload, conversationId }
		const priorConversationRun = conversationId
			? activeConversationRuns.get(conversationId)
			: undefined
		// A send to a conversation whose run belongs to another live socket is
		// refused outright, before anything observable happens.
		//
		// Superseding is a cancellation, so it needs the same ownership test `stop`
		// uses: aborting straight from the registry let any connected client kill
		// another client's generation just by naming a conversation id, and ids are
		// public. Declining only the abort is not enough — the new run would still
		// register itself under that id and evict the victim's entry, leaving that
		// generation unreachable by its own socket's `stop` and by shutdown drain,
		// and it would still append a message to a conversation the sender does not
		// own. Refusing is also the honest answer to the client: one conversation
		// carries one run at a time, so there is nothing to queue for.
		if (conversationId && priorConversationRun && !this.#mayControl(conversationId)) {
			this.#emit({
				type: "error",
				message: "this conversation already has a run in progress",
			})
			return Promise.resolve()
		}
		// Supersede any in-flight run immediately, then enqueue the new send so
		// it only starts after the prior run (and its abort finalize) finishes.
		// The conversation registry extends that ordering across a reconnected
		// WebSocket, while allowing a detached run to finish in the background.
		this.#active?.abort()
		priorConversationRun?.controller.abort()
		const controller = new AbortController()
		this.#active = controller
		// One mutable entry shared with the registry: `settled` is filled in below,
		// and the same object is re-registered under the conversation id the
		// orchestrator creates, so a later reader always sees the current promise.
		const entry: ActiveConversationRun = {
			controller,
			settled: Promise.resolve(),
			owner: this,
			detached: false,
			finished: false,
		}
		this.#live.add(entry)
		const keys = new Set<string>()
		const register = (id: string) => {
			keys.add(id)
			activeConversationRuns.set(id, entry)
		}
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
					await this.#send(input, this.#emitFor(register), { signal: controller.signal })
				} catch (err) {
					this.#emit({
						type: "error",
						message: err instanceof Error ? err.message : String(err),
					})
				} finally {
					if (this.#active === controller) this.#active = null
					entry.finished = true
					// Release from whoever owns the entry *now*, not just from the
					// session that started it. Adoption (`#mayControl`) moves the entry
					// into the adopter's `#live`, so deleting only from `this` left a
					// settled run pinned in the adopter's set; that socket's `close()`
					// then charged the detached budget for a run whose release had
					// already run, leaking a slot permanently. Both deletes are kept:
					// ownership may have moved, and a `Set.delete` of an absent member
					// is a no-op.
					this.#live.delete(entry)
					const owner = entry.owner
					if (owner) owner.#live.delete(entry)
					if (entry.detached) {
						entry.detached = false
						detachedChatRuns--
					}
					for (const key of keys) {
						if (activeConversationRuns.get(key) === entry) {
							activeConversationRuns.delete(key)
						}
					}
				}
			},
		)
		this.#chain = run.catch(() => {})
		entry.settled = this.#chain
		if (conversationId) register(conversationId)
		return run
	}

	/**
	 * Wrap `emit` so the conversation the orchestrator creates for a send that
	 * omitted `conversationId` — every first message — is registered as it is
	 * announced. Without this the run is addressable by nothing once the socket
	 * closes: a reconnecting client cannot stop it and shutdown cannot reach it,
	 * because the only id that identifies it never left the orchestrator.
	 */
	#emitFor(register: (id: string) => void): ChatWsEmitFn {
		return (event) => {
			if (event.type === "conversation" && event.conversation.id) {
				register(event.conversation.id)
			}
			this.#emit(event)
		}
	}

	/**
	 * May this socket cancel the run on `conversationId`?
	 *
	 * True for a run this socket started, or one whose socket has since gone away.
	 * The second case is what lets a reconnected browser cancel the generation it
	 * detached from; adopting it also transfers responsibility, so the run stops
	 * counting against the detached budget.
	 *
	 * Both cancellation paths — `stop` and a superseding `send` — must go through
	 * here. `activeConversationRuns` is process-wide and keyed only by conversation
	 * id, and ids are handed out in plaintext by `GET /api/chat/conversations`, so
	 * aborting straight from it lets any connected client cancel any other client's
	 * generation just by naming a conversation.
	 */
	#mayControl(conversationId: string): boolean {
		const entry = activeConversationRuns.get(conversationId)
		if (!entry) return false
		if (entry.owner === this) return true
		if (entry.owner !== null) return false
		entry.owner = this
		if (entry.detached) {
			entry.detached = false
			detachedChatRuns--
		}
		this.#live.add(entry)
		return true
	}

	/**
	 * Detach the socket without aborting accepted work. The orchestrator persists
	 * deltas and completion, so a browser can reconnect or poll the conversation
	 * without losing a generation because of a transient network break.
	 *
	 * Only `MAX_DETACHED_CHAT_RUNS` runs may be waiting for a reconnect at once.
	 * Past that the grace is what an attacker is spending, so the excess run is
	 * aborted rather than left to burn an upstream generation for nobody.
	 */
	close(): void {
		// Explicit `stop` remains the cancellation path.
		this.#closed = true
		for (const entry of this.#live) {
			// A run that already settled has nothing left to detach, and its release
			// has already run: counting it would hand the budget a slot that can
			// never come back. Adopted-then-finished entries are exactly this case.
			if (entry.finished) continue
			entry.owner = null
			if (detachedChatRuns >= MAX_DETACHED_CHAT_RUNS) {
				entry.controller.abort()
				continue
			}
			entry.detached = true
			detachedChatRuns++
		}
		this.#live.clear()
		this.#active = null
	}

	get hasActiveRun(): boolean {
		return this.#active !== null
	}
}

interface ActiveConversationRun {
	controller: AbortController
	settled: Promise<void>
	/**
	 * The session that started the run, or `null` once its socket has gone away.
	 *
	 * Ownership is what stops one client from cancelling another's generation by
	 * naming a conversation id. A detached run has no live owner left to protect,
	 * and only a client that already knows the id reaches it, so the first socket
	 * to name it may adopt and stop it — that is how a reconnecting browser
	 * regains control of the generation it left behind.
	 */
	owner: ChatWsSession | null
	/** True while this run is counted against `MAX_DETACHED_CHAT_RUNS`. */
	detached: boolean
	/**
	 * True once the run settled and released itself.
	 *
	 * `close()` needs this because an entry can still be sitting in a session's
	 * `#live` after it finished: a socket that adopted a run keeps the entry, and
	 * the release already ran. Charging such an entry to the detached budget would
	 * add a slot nothing can ever give back.
	 */
	finished: boolean
}

const activeConversationRuns = new Map<string, ActiveConversationRun>()

/** Runs that outlived their socket, counted against `MAX_DETACHED_CHAT_RUNS`. */
let detachedChatRuns = 0

/** Test-only cleanup for detached runs that intentionally outlive their socket. */
export function resetActiveChatWsRunsForTesting(): void {
	for (const run of activeConversationRuns.values()) {
		// Clear the flag first: each aborted run still runs its own release, which
		// would otherwise drive the counter negative and hand out extra budget.
		run.detached = false
		run.controller.abort()
	}
	activeConversationRuns.clear()
	detachedChatRuns = 0
}

/** Visible for tests and diagnostics: how many runs currently have no socket. */
export function detachedChatRunCountForTesting(): number {
	return detachedChatRuns
}
