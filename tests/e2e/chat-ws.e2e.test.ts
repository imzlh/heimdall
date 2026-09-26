/**
 * End-to-end coverage for the chat WebSocket at `WS /api/chat/message`.
 *
 * The unit suite exercises `ChatWsSession` with an injected sender and asserts
 * the browser client's behaviour by inspecting `ui/chat.js` as text. Neither
 * approach performs an HTTP Upgrade, so nothing proves that the route actually
 * completes a handshake, that frames survive the real socket, that generations
 * are persisted where a reload can find them, or that a dying upstream and a
 * vanishing client leave the process healthy. These tests drive a spawned
 * gateway and a real upstream over real sockets to cover exactly that.
 *
 * Wire protocol, as implemented by `chat-ws-session.ts` and `orchestrator.ts`:
 *   inbound  {type:"send", model, conversationId?, text?, systemPrompt?,
 *             assetIds?, mode?, imageModel?}
 *            {type:"stop", conversationId?, runId?}
 *   outbound {type:"conversation"|"message"|"delta"|"asset"|"done"|"stopped"|"error"}
 */
import { assert, assertEquals } from "@std/assert"
import type { ChatServerEvent } from "../../src/types/chat.ts"
import {
	configureChannel,
	type Gateway,
	scratchDir,
	startFakeUpstream,
	startGateway,
	type UpstreamMode,
	waitFor,
} from "./harness.ts"

/** Text the fake upstream streams across its five SSE content frames. */
const STREAMED_TEXT = "Hello from a real socket"

/**
 * Fail a test fast instead of letting a stalled socket hold the whole suite.
 *
 * The abandoned body keeps running after the deadline fires, so its eventual
 * rejection is swallowed deliberately: without that, a late failure would
 * surface as an unhandled rejection against an unrelated test.
 */
function withDeadline<T>(ms: number, what: string, body: () => Promise<T>): Promise<T> {
	const running = body()
	running.catch(() => {})
	let timer: ReturnType<typeof setTimeout> | undefined
	const guard = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`${what} exceeded ${ms}ms`)), ms)
	})
	return Promise.race([running, guard]).finally(() => {
		if (timer !== undefined) clearTimeout(timer)
	}) as Promise<T>
}

/** A client socket that records every server event in arrival order. */
class ChatSocket {
	readonly events: ChatServerEvent[] = []
	/** Frames that were not valid `ChatServerEvent` JSON, which must never happen. */
	readonly undecodable: string[] = []
	#socket: WebSocket
	#opened = false
	#failed = false
	#closed = false

	constructor(gatewayUrl: string) {
		this.#socket = new WebSocket(`${gatewayUrl.replace(/^http/, "ws")}/api/chat/message`)
		this.#socket.onopen = () => {
			this.#opened = true
		}
		this.#socket.onerror = () => {
			this.#failed = true
		}
		this.#socket.onclose = () => {
			this.#closed = true
		}
		this.#socket.onmessage = (event) => {
			if (typeof event.data !== "string") {
				this.undecodable.push(String(event.data))
				return
			}
			try {
				this.events.push(JSON.parse(event.data) as ChatServerEvent)
			} catch {
				this.undecodable.push(event.data)
			}
		}
	}

	get isOpen(): boolean {
		return this.#socket.readyState === WebSocket.OPEN
	}

	get sawError(): boolean {
		return this.#failed
	}

	/** Resolve once the upgrade completed; throw if the handshake failed. */
	async waitOpen(timeoutMs = 10_000): Promise<void> {
		await waitFor(() => {
			if (this.#failed || this.#closed) throw new Error("websocket closed before it opened")
			return this.#opened
		}, { timeoutMs, intervalMs: 25, what: "websocket upgrade" })
	}

	send(payload: unknown): void {
		this.#socket.send(typeof payload === "string" ? payload : JSON.stringify(payload))
	}

	/** Wait for the first event matching `match`, then return it. */
	async waitEvent<T extends ChatServerEvent["type"]>(
		type: T,
		timeoutMs = 20_000,
	): Promise<Extract<ChatServerEvent, { type: T }>> {
		let found: Extract<ChatServerEvent, { type: T }> | undefined
		await waitFor(() => {
			found = this.events.find((e): e is Extract<ChatServerEvent, { type: T }> =>
				e.type === type
			)
			return found !== undefined
		}, { timeoutMs, intervalMs: 25, what: `websocket ${type} event` })
		return found!
	}

	/** Wait for any terminal event, so a failed run does not wait out the timeout. */
	async waitTerminal(timeoutMs = 20_000): Promise<ChatServerEvent> {
		let found: ChatServerEvent | undefined
		await waitFor(() => {
			found = this.events.find((e) =>
				e.type === "done" || e.type === "stopped" || e.type === "error"
			)
			return found !== undefined
		}, { timeoutMs, intervalMs: 25, what: "terminal websocket event" })
		return found!
	}

	deltaText(messageId?: string): string {
		return this.events
			.filter((e): e is Extract<ChatServerEvent, { type: "delta" }> => e.type === "delta")
			.filter((e) => messageId === undefined || e.messageId === messageId)
			.map((e) => e.text)
			.join("")
	}

	/** Close and wait for the close to land, so no socket outlives its test. */
	async close(): Promise<void> {
		try {
			if (this.#socket.readyState <= WebSocket.OPEN) this.#socket.close()
		} catch {
			// Already closing or closed.
		}
		await waitFor(() => this.#closed || this.#socket.readyState === WebSocket.CLOSED, {
			timeoutMs: 5_000,
			intervalMs: 25,
			what: "websocket close",
		}).catch(() => {})
	}
}

interface ChatEnv {
	gw: Gateway
	upstream: ReturnType<typeof startFakeUpstream>
}

/**
 * Run `body` against a freshly spawned gateway and upstream.
 *
 * Every case gets its own data directory and process so persistence assertions
 * cannot be satisfied by a previous test's rows, and so a leaked port or child
 * cannot break later files.
 */
async function withChat(
	label: string,
	mode: UpstreamMode,
	body: (env: ChatEnv) => Promise<void>,
): Promise<void> {
	const scratch = await scratchDir(label)
	const upstream = startFakeUpstream()
	const gw = await startGateway({ dataDir: `${scratch.path}/data` })
	try {
		// Discovery runs against the default "ok" mode so `/v1/models` answers
		// normally; only the inference behaviour is switched afterwards.
		await configureChannel(gw, { baseUrl: upstream.baseUrl })
		upstream.setMode(mode)
		upstream.resetCounters()
		await body({ gw, upstream })
	} finally {
		await gw.stop()
		await upstream.shutdown()
		await scratch.cleanup()
	}
}

async function getJson(url: string): Promise<{ status: number; body: unknown }> {
	const res = await fetch(url)
	return { status: res.status, body: await res.json() }
}

async function createConversation(gw: Gateway, model: string): Promise<string> {
	const res = await fetch(`${gw.url}/api/chat/conversations`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ model }),
	})
	const parsed = await res.json()
	assertEquals(res.status, 201, `conversation creation failed: ${JSON.stringify(parsed)}`)
	return parsed.conversation.id as string
}

interface StoredMessage {
	role: string
	status: string
	content: Array<{ type: string; text?: string; message?: string }>
}

async function storedMessages(gw: Gateway, conversationId: string): Promise<StoredMessage[]> {
	const { status, body } = await getJson(`${gw.url}/api/chat/conversations/${conversationId}`)
	assertEquals(status, 200)
	return (body as { conversation: { messages: StoredMessage[] } }).conversation.messages
}

function textOf(message: StoredMessage | undefined): string {
	return (message?.content ?? [])
		.filter((part) => part.type === "text")
		.map((part) => part.text ?? "")
		.join("")
}

/**
 * The handshake itself is the contract: chat is reachable without an admin
 * credential (deployment-level auth is assumed) and the route must not demand
 * an `Origin` header that a non-browser client would never send.
 */
Deno.test("chat ws: upgrade succeeds and the socket stays open", async () => {
	await withChat("ws-upgrade", "ok", ({ gw }) =>
		withDeadline(30_000, "upgrade", async () => {
			const socket = new ChatSocket(gw.url)
			try {
				await socket.waitOpen()
				assert(socket.isOpen, "socket should be OPEN after the upgrade")
				assert(!socket.sawError, "handshake must not raise an error event")
				// An idle socket must survive: the client opens it before it has
				// anything to send and reuses it for later turns.
				await new Promise((r) => setTimeout(r, 300))
				assert(socket.isOpen, "server must not close an idle chat socket")
				assertEquals(socket.events, [])
			} finally {
				await socket.close()
			}
		}))
})

/**
 * The streaming path is what the UI renders token by token. If deltas stop
 * arriving incrementally, or no terminal `done` follows them, the browser shows
 * a reply that never finishes.
 */
Deno.test("chat ws: send streams deltas and finishes with done", async () => {
	await withChat(
		"ws-stream",
		"stream",
		({ gw, upstream }) =>
			withDeadline(45_000, "streamed generation", async () => {
				const socket = new ChatSocket(gw.url)
				try {
					await socket.waitOpen()
					socket.send({ type: "send", model: "e2e-stream", text: "hello" })

					// Ordering the client depends on: the conversation, then the user and
					// assistant rows, then deltas against the assistant message id.
					const conversation = await socket.waitEvent("conversation")
					await waitFor(
						() => socket.events.filter((e) => e.type === "message").length >= 2,
						{
							timeoutMs: 15_000,
							what: "user and assistant message events",
						},
					)
					// Wait for the right-hand side of the ordering assertion too. Immediately
					// after the two rows arrive, `findIndex(delta)` is legitimately -1; treating
					// that as "delta arrived first" makes a faster test runner fail the exact
					// healthy ordering it is meant to prove.
					await socket.waitEvent("delta")
					const messages = socket.events.filter((e) => e.type === "message")
					assertEquals(
						messages.length,
						2,
						"exactly the user and assistant rows are announced",
					)
					assert(
						socket.events.indexOf(messages[1]) <
							socket.events.findIndex((e) => e.type === "delta"),
						"both message rows must be announced before any delta",
					)

					const terminal = await socket.waitTerminal()
					assertEquals(
						terminal.type,
						"done",
						`unexpected terminal event: ${terminal.type}`,
					)
					assert(terminal.type === "done")
					assertEquals(terminal.message.status, "complete")
					assertEquals(
						textOf(terminal.message as unknown as StoredMessage),
						STREAMED_TEXT,
					)
					assert(terminal.runId.length > 0, "done must carry the run id")

					const deltas = socket.events.filter((e) => e.type === "delta")
					assert(
						deltas.length > 1,
						`expected incremental deltas, got ${deltas.length}`,
					)
					assertEquals(socket.deltaText(terminal.message.id), STREAMED_TEXT)
					assertEquals(socket.undecodable, [])
					assertEquals(conversation.conversation.id, terminal.message.conversationId)
					assert(upstream.hits > 0, "the generation must have reached the upstream")
				} finally {
					await socket.close()
				}
			}),
	)
})

/**
 * Events on the wire are not enough: the reply has to be durable. A reload or a
 * second browser tab reads the conversation over HTTP, so a generation that only
 * ever existed as frames would appear to vanish.
 */
Deno.test("chat ws: the streamed reply is persisted and readable over HTTP", async () => {
	await withChat(
		"ws-persist",
		"stream",
		({ gw }) =>
			withDeadline(45_000, "persisted generation", async () => {
				const socket = new ChatSocket(gw.url)
				try {
					await socket.waitOpen()
					socket.send({ type: "send", model: "e2e-stream", text: "remember this" })
					const done = await socket.waitEvent("done")
					const conversationId = done.message.conversationId

					const messages = await storedMessages(gw, conversationId)
					const user = messages.find((m) => m.role === "user")
					const assistant = messages.find((m) => m.role === "assistant")
					assertEquals(textOf(user), "remember this")
					assert(assistant, "the assistant message must be stored")
					assertEquals(assistant.status, "complete")
					assertEquals(textOf(assistant), STREAMED_TEXT)

					// The list view is a separate query path; the sidebar reads it.
					const list = await getJson(`${gw.url}/api/chat/conversations`)
					assertEquals(list.status, 200)
					const summaries = (list.body as {
						conversations: Array<
							{ id: string; messageCount: number; lastMessagePreview: string }
						>
					}).conversations
					const summary = summaries.find((c) => c.id === conversationId)
					assert(summary, "the conversation must appear in the list")
					assertEquals(summary.messageCount, 2)
					assert(
						summary.lastMessagePreview.includes("Hello"),
						`preview should show the reply, got ${
							JSON.stringify(summary.lastMessagePreview)
						}`,
					)
				} finally {
					await socket.close()
				}
			}),
	)
})

/**
 * Stop must cancel the upstream request, not merely stop forwarding frames.
 * If the gateway kept reading, a stopped generation would still burn provider
 * tokens and hold a connection for its full length.
 */
Deno.test("chat ws: stop aborts the run and cancels the upstream stream", async () => {
	await withChat(
		"ws-stop",
		"stream-slow",
		({ gw, upstream }) =>
			withDeadline(45_000, "stop", async () => {
				const socket = new ChatSocket(gw.url)
				try {
					await socket.waitOpen()
					// A known conversation id exercises the registry path in
					// ChatWsSession, which is how a reconnected client stops a run it
					// did not start on this socket.
					const conversationId = await createConversation(gw, "e2e-stream")
					socket.send({
						type: "send",
						model: "e2e-stream",
						text: "count slowly",
						conversationId,
					})

					// Stop only after generation is demonstrably in flight, otherwise the
					// abort could land before there is anything to cancel.
					await socket.waitEvent("delta")
					socket.send({ type: "stop", conversationId })

					const stopped = await socket.waitEvent("stopped")
					assert(stopped.message, "stopped should carry the partial assistant message")
					// `stopped` has no top-level conversationId; it travels on the message.
					assertEquals(stopped.message.conversationId, conversationId)
					assertEquals(stopped.message.status, "complete")

					await waitFor(() => upstream.cancels > 0, {
						timeoutMs: 15_000,
						what: "upstream stream cancellation",
					})

					// Partial text is kept rather than discarded, and the row is terminal
					// so a reload does not show a generation that never ends.
					const messages = await storedMessages(gw, conversationId)
					const assistant = messages.find((m) => m.role === "assistant")
					assert(assistant, "the partial assistant message must be stored")
					assertEquals(assistant.status, "complete")
					assert(
						STREAMED_TEXT.startsWith(textOf(assistant)),
						`partial text should be a prefix of the full reply, got ${
							JSON.stringify(textOf(assistant))
						}`,
					)
					assert(
						!socket.events.some((e) => e.type === "done"),
						"a stopped run must not also report done",
					)
				} finally {
					await socket.close()
				}
			}),
	)
})

/**
 * An upstream that dies mid-stream is the common production failure. The client
 * must be told, because it clears its "streaming" gate on a terminal event; a
 * silent hang leaves the composer disabled forever.
 */
Deno.test("chat ws: an upstream failure mid-stream surfaces an error event", async () => {
	await withChat(
		"ws-upstream-die",
		"stream-abrupt-close",
		({ gw }) =>
			withDeadline(45_000, "mid-stream failure", async () => {
				const socket = new ChatSocket(gw.url)
				try {
					await socket.waitOpen()
					socket.send({ type: "send", model: "e2e-stream", text: "this will break" })

					const error = await socket.waitEvent("error")
					assert(error.message.length > 0, "the error event must explain the failure")
					assert(error.messageId, "the error must identify the assistant message")

					// The failure is also persisted as a terminal error row, so a reload
					// shows the failed turn instead of a perpetually streaming one.
					await waitFor(() => socket.events.some((e) => e.type === "done"), {
						timeoutMs: 15_000,
						what: "terminal done after error",
					})
					const done = socket.events.find((e) => e.type === "done")
					assert(done?.type === "done")
					assertEquals(done.message.status, "error")

					const messages = await storedMessages(gw, done.message.conversationId)
					const assistant = messages.find((m) => m.role === "assistant")
					assertEquals(assistant?.status, "error")

					// A broken upstream must never take the gateway with it.
					const health = await fetch(`${gw.url}/health`)
					await health.body?.cancel()
					assertEquals(health.status, 200)
				} finally {
					await socket.close()
				}
			}),
	)
})

/**
 * A closed socket must not cancel accepted work. `ChatWsSession.close()` is
 * deliberately a no-op so a transient network break does not destroy a
 * generation: the orchestrator keeps persisting, and the client recovers the
 * result by re-reading the conversation.
 */
Deno.test("chat ws: closing the socket mid-generation detaches instead of aborting", async () => {
	await withChat(
		"ws-detach",
		"stream-slow",
		({ gw, upstream }) =>
			withDeadline(60_000, "detached run", async () => {
				const socket = new ChatSocket(gw.url)
				let conversationId: string
				try {
					await socket.waitOpen()
					conversationId = await createConversation(gw, "e2e-stream")
					socket.send({
						type: "send",
						model: "e2e-stream",
						text: "keep going",
						conversationId,
					})
					// Disconnect only once the run is genuinely underway.
					await socket.waitEvent("delta")
				} finally {
					await socket.close()
				}

				// The run finishes in the background and lands in the store whole.
				await waitFor(async () => {
					const messages = await storedMessages(gw, conversationId)
					const assistant = messages.find((m) => m.role === "assistant")
					return assistant?.status === "complete" && textOf(assistant) === STREAMED_TEXT
				}, {
					timeoutMs: 30_000,
					intervalMs: 200,
					what: "detached run to complete and persist",
				})

				assertEquals(
					upstream.cancels,
					0,
					"a client disconnect must not cancel the upstream",
				)

				const health = await fetch(`${gw.url}/health`)
				await health.body?.cancel()
				assertEquals(health.status, 200)
			}),
	)
})

/**
 * Frame validation must reject without tearing down the connection. The browser
 * reuses one socket for every turn, so a single bad frame that closed it (or
 * that was silently ignored) would strand the user mid-conversation.
 */
Deno.test("chat ws: invalid frames are reported and the socket stays usable", async () => {
	await withChat(
		"ws-bad-frames",
		"stream",
		({ gw }) =>
			withDeadline(45_000, "invalid frames", async () => {
				const socket = new ChatSocket(gw.url)
				try {
					await socket.waitOpen()

					socket.send("{not json")
					await waitFor(() => socket.events.length >= 1, {
						timeoutMs: 10_000,
						what: "error for malformed JSON",
					})
					assertEquals(socket.events[0], {
						type: "error",
						message: "invalid JSON websocket frame",
					})

					socket.send({ type: "send" })
					await waitFor(() => socket.events.length >= 2, {
						timeoutMs: 10_000,
						what: "error for a send without a model",
					})
					assertEquals(socket.events[1], {
						type: "error",
						message: "model is required and must be at most 512 characters",
					})

					socket.send({ type: "wat" })
					await waitFor(() => socket.events.length >= 3, {
						timeoutMs: 10_000,
						what: "error for an unknown event type",
					})
					assertEquals(socket.events[2], {
						type: "error",
						message: "unsupported websocket event",
					})

					// Oversized frames are refused by length before being parsed, which is
					// what keeps a hostile client from forcing a huge JSON parse.
					socket.send(JSON.stringify({ type: "send", model: "x".repeat(300 * 1024) }))
					await waitFor(() => socket.events.length >= 4, {
						timeoutMs: 10_000,
						what: "error for an oversized frame",
					})
					assertEquals(socket.events[3], {
						type: "error",
						message: "websocket frame too large or invalid",
					})

					assert(socket.isOpen, "invalid frames must not close the socket")

					// The same socket still serves a real generation afterwards.
					socket.send({ type: "send", model: "e2e-stream", text: "still here?" })
					const done = await socket.waitEvent("done")
					assertEquals(done.message.status, "complete")
					assertEquals(textOf(done.message as unknown as StoredMessage), STREAMED_TEXT)
				} finally {
					await socket.close()
				}
			}),
	)
})

/**
 * A send with an unknown model must fail as a chat error rather than a transport
 * failure, so the UI can show the reason instead of a dead socket.
 */
Deno.test("chat ws: an unroutable model reports an error and keeps the socket open", async () => {
	await withChat(
		"ws-no-model",
		"stream",
		({ gw }) =>
			withDeadline(45_000, "unroutable model", async () => {
				const socket = new ChatSocket(gw.url)
				try {
					await socket.waitOpen()
					socket.send({ type: "send", model: "model-no-channel-serves", text: "hi" })
					const terminal = await socket.waitTerminal()
					assertEquals(
						terminal.type,
						"error",
						`unexpected terminal event: ${terminal.type}`,
					)
					assert(terminal.type === "error")
					assert(terminal.message.length > 0, "the failure must be explained")
					assert(socket.isOpen, "a failed run must leave the socket usable")
				} finally {
					await socket.close()
				}
			}),
	)
})
