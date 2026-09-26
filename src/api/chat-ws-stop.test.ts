import { assert, assertEquals, assertStringIncludes } from "@std/assert"
import type { ChatServerEvent } from "../types/chat.ts"

/**
 * Structural + behavioral coverage for WebSocket stop ownership.
 *
 * Runtime WS upgrade is Deno-host specific; the shipped contract is:
 * - API `stop` only aborts the active controller
 * - orchestrator abort path is the sole `stopped` emitter (with message)
 *
 * This file locks the API source contract; orchestrator tests drive the
 * abort→single stopped→persisted complete path end-to-end.
 */
Deno.test({
	name: "chat WS stop: API only aborts and does not emit an early empty stopped",
	fn: async () => {
		const sessionSrc = await Deno.readTextFile(new URL("./chat-ws-session.ts", import.meta.url))
		const apiSrc = await Deno.readTextFile(new URL("./chat.ts", import.meta.url))
		// Stop ownership lives on ChatWsSession (used by /message).
		const stopIdx = sessionSrc.indexOf('payload.type === "stop"')
		assert(stopIdx >= 0, "expected stop handler in ChatWsSession")
		const afterStop = sessionSrc.slice(stopIdx, stopIdx + 350)
		assertStringIncludes(afterStop, "this.#active?.abort()")
		assert(
			!/type:\s*"stopped"/.test(afterStop),
			"stop branch must not emit stopped; orchestrator owns the terminal event",
		)
		assertStringIncludes(apiSrc, "ChatWsSession")
		assertStringIncludes(apiSrc, "sendChatMessage")
		assertStringIncludes(sessionSrc, "signal: controller.signal")
	},
})
Deno.test({
	name: "chat WS stop: abort signal path emits one stopped with partial (API ownership model)",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("../chat/orchestrator.ts")
		const {
			getChatConversationDetail,
			initChatStore,
			resetChatStoreForTesting,
		} = await import("../store/chat.ts")
		const { setKvForTesting } = await import("../store/kv.ts")
		const { clearRecentRequests } = await import("../services/logger.ts")
		resetChatStoreForTesting()
		const dir = await Deno.makeTempDir()
		await initChatStore({ dbPath: `${dir}/chat.sqlite3`, filesDir: `${dir}/files` })
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		clearRecentRequests()
		try {
			// Mirrors createChatApi: stop ⇒ controller.abort() only; collect emits.
			// Hang after first chunk so stop fires while parseOpenAIStream is blocked on
			// reader.read(); cancel must yield stopped (not clean done+complete).
			const active = new AbortController()
			const events: ChatServerEvent[] = []
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(
						new TextEncoder().encode(
							`data: ${
								JSON.stringify({ choices: [{ delta: { content: "half" } }] })
							}\n\n`,
						),
					)
					// Leave stream open so the next read stays pending.
				},
				cancel() {},
			})
			const orchestrator = new ChatOrchestrator(async () =>
				new Response(stream, { headers: { "content-type": "text/event-stream" } })
			)

			await orchestrator.send(
				{ model: "m", text: "hi" },
				(event) => {
					events.push(event)
					// Defer abort past the delta callback so the next read is pending.
					if (event.type === "delta") setTimeout(() => active.abort(), 5)
				},
				{ signal: active.signal },
			)

			const stopped = events.filter((e): e is Extract<ChatServerEvent, { type: "stopped" }> =>
				e.type === "stopped"
			)
			assertEquals(stopped.length, 1)
			assertEquals(stopped[0].message?.status, "complete")
			assertEquals(stopped[0].message?.content, [{ type: "text", text: "half" }])
			assertEquals(events.filter((e) => e.type === "done").length, 0)

			const convEvent = events.find((
				e,
			): e is Extract<ChatServerEvent, { type: "conversation" }> => e.type === "conversation")
			assert(convEvent?.conversation?.id)
			const detail = getChatConversationDetail(convEvent.conversation.id)
			const assistant = detail?.messages.find((m) => m.role === "assistant")
			assertEquals(assistant?.status, "complete")
			assert(assistant?.status !== "streaming")
			assertEquals(assistant?.content, [{ type: "text", text: "half" }])
		} finally {
			resetChatStoreForTesting()
			kv.close()
			await Deno.remove(dir, { recursive: true })
		}
	},
})
