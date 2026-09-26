/**
 * Static/source-level checks for the shipped chat UI WebSocket state machine.
 * Mid-stream disconnects must keep the composer gated while the server run is
 * detached; pre-open failures still reject the current connection attempt so a
 * user-initiated send can use its bounded retries.
 */
import { assert, assertEquals, assertStringIncludes } from "@std/assert"

Deno.test({
	name: "ui/chat.js separates retryable pre-open failure from a detached live run",
	fn: async () => {
		const source = await Deno.readTextFile(new URL("../../ui/chat.js", import.meta.url))
		const oncloseIdx = source.indexOf("this.ws.onclose")
		assert(oncloseIdx >= 0, "expected this.ws.onclose in ui/chat.js")
		// connectSocket body window (onclose handler + settle branches).
		const window = source.slice(oncloseIdx, oncloseIdx + 400)
		assert(
			/if\s*\(!settled\)\s*settleFail/.test(window),
			"a pre-open close must reject connectSocket so sendToCurrent can retry",
		)
		assert(
			!/else[\s\S]*?this\.streaming\s*=\s*false/.test(window),
			`an opened socket close must not unlock a still-running server task; got:\n${window}`,
		)
		assertStringIncludes(source, "this.detachedRun = true")
		assertStringIncludes(source, "this.streaming = true")
	},
})

Deno.test({
	name: "ui/chat.js: a failed connection preserves only a detached server run's gate",
	fn: async () => {
		const source = await Deno.readTextFile(new URL("../../ui/chat.js", import.meta.url))
		const settleFailIdx = source.indexOf("const settleFail")
		assert(settleFailIdx >= 0, "expected const settleFail in connectSocket")
		const settleOpenHandlerIdx = source.indexOf("this.ws.onopen", settleFailIdx)
		assert(
			settleOpenHandlerIdx > settleFailIdx,
			"expected settleFail before websocket handlers",
		)
		const body = source.slice(settleFailIdx, settleOpenHandlerIdx)
		// A fresh send has detachedRun=false and therefore unlocks; a replacement
		// connection for a known server run stays gated while the caller retries.
		assert(
			body.includes("this.streaming = this.detachedRun") && body.includes("reject("),
			`settleFail must project detached state and reject the attempt; got:\n${body}`,
		)
	},
})

Deno.test({
	name: "ui/chat.js: onerror rejects the current attempt via settleFail",
	fn: async () => {
		const source = await Deno.readTextFile(new URL("../../ui/chat.js", import.meta.url))
		const onerrorIdx = source.indexOf("this.ws.onerror")
		assert(onerrorIdx >= 0, "expected this.ws.onerror in ui/chat.js")
		const body = source.slice(onerrorIdx, onerrorIdx + 200)
		assert(
			body.includes("settleFail"),
			`onerror must reject the opening attempt through settleFail; got:\n${body}`,
		)
	},
})

Deno.test({
	name: "ui/chat.js: reconnect resync restores and clears the detached-run controls",
	fn: async () => {
		const source = await Deno.readTextFile(new URL("../../ui/chat.js", import.meta.url))
		const resyncIdx = source.indexOf("async resyncCurrentConversation()")
		const applyIdx = source.indexOf("applyRemoteConversation(conv)", resyncIdx)
		assert(resyncIdx >= 0 && applyIdx > resyncIdx, "expected the resync state machine")
		const body = source.slice(resyncIdx, applyIdx)

		assertStringIncludes(body, "const stillActive = this.applyRemoteConversation")
		assertStringIncludes(body, "this.streaming = true")
		assertStringIncludes(body, "this.detachedRun = true")
		assertStringIncludes(body, "this.streaming = false")
		assertStringIncludes(body, "this.detachedRun = false")
		assertStringIncludes(body, 'this.setConnection("failed"')
		assertStringIncludes(body, 'this.connection = "idle"')
		assertStringIncludes(body, "if (this.streaming && !this.detachedRun) return")

		const stopIdx = source.indexOf("\n\t\tstopStream() {")
		assert(stopIdx >= 0, "expected stopStream in ui/chat.js")
		const stopBody = source.slice(stopIdx, stopIdx + 1800)
		assertStringIncludes(stopBody, "this.detachedStopRequested = true")
		assertStringIncludes(stopBody, "正在重新连接以停止生成")
		assertStringIncludes(stopBody, "this.sendDetachedStop()")
		assertStringIncludes(stopBody, "void this.resyncCurrentConversation()")
	},
})

Deno.test({
	name: "ui/chat.js: detached resync locks while active and unlocks on completion",
	fn: async () => {
		const source = await Deno.readTextFile(new URL("../../ui/chat.js", import.meta.url))
		const start = source.indexOf("\t\tasync resyncCurrentConversation() {")
		const end = source.indexOf("\n\t\t/**\n\t\t * Merge server-owned conversation", start)
		assert(start >= 0 && end > start, "expected extractable resyncCurrentConversation method")

		// Execute the shipped method itself with deterministic REST snapshots. This
		// catches state-ordering regressions that source-presence assertions cannot:
		// the first snapshot is still streaming, the second is terminal.
		const methodSource = source.slice(start, end).trim()
		const responses = [{ active: true }, { active: false }]
		const observed: Array<{ streaming: boolean; detachedRun: boolean }> = []
		const api = async () => ({ conversation: responses.shift() })
		const wait = async () => {
			observed.push({ streaming: state.streaming, detachedRun: state.detachedRun })
		}
		const methods = new Function(
			"apiChat",
			"delay",
			"isAbortError",
			"RESYNC_MAX_POLLS",
			"RESYNC_POLL_INTERVAL_MS",
			`return ({${methodSource}})`,
		)(api, wait, () => false, 20, 0) as { resyncCurrentConversation(): Promise<void> }
		const state: Record<string, unknown> & { streaming: boolean; detachedRun: boolean } = {
			...methods,
			currentId: "conversation-1",
			resyncing: false,
			convGeneration: 1,
			pendingComposer: null,
			connection: "online",
			streaming: false,
			detachedRun: true,
			applyRemoteConversation: (conversation: { active: boolean }) => conversation.active,
			setNotice: () => {},
			restorePendingComposer: () => {},
		}

		await methods.resyncCurrentConversation.call(state)
		assertEquals(observed, [{ streaming: true, detachedRun: true }])
		assertEquals(state.streaming, false)
		assertEquals(state.detachedRun, false)
		assertEquals(state.resyncing, false)
	},
})

Deno.test({
	name: "ui/chat.js: stopping while detached queues and later sends the stop frame",
	fn: async () => {
		const source = await Deno.readTextFile(new URL("../../ui/chat.js", import.meta.url))
		const start = source.indexOf("\t\tstopStream() {")
		const end = source.indexOf("\n\t\tasync retryLastMessage()", start)
		assert(start >= 0 && end > start, "expected extractable stop methods")
		const methods = new Function(`return ({${source.slice(start, end).trim()}})`)() as {
			stopStream(): void
			sendDetachedStop(): boolean
		}
		const notices: string[] = []
		let reconnects = 0
		const state = {
			...methods,
			sendSeq: 0,
			currentId: "conversation-1",
			ws: null as { readyState: number; send(value: string): void } | null,
			wsIntentionalClose: false,
			detachedRun: true,
			detachedStopRequested: false,
			streaming: true,
			connection: "reconnecting",
			pendingComposer: null,
			cancelReconnect: () => {},
			setConnection(value: string, notice: string) {
				this.connection = value
				notices.push(notice)
			},
			setNotice: (notice: string) => notices.push(notice),
			runReconnect: () => {
				reconnects++
			},
			resyncCurrentConversation: () => {},
		}

		methods.stopStream.call(state)
		assertEquals(state.detachedStopRequested, true)
		assertEquals(state.streaming, true)
		assertEquals(reconnects, 1)
		assertStringIncludes(notices.join(" "), "正在重新连接以停止生成")

		const sent: string[] = []
		state.ws = { readyState: WebSocket.OPEN, send: (value) => sent.push(value) }
		assertEquals(methods.sendDetachedStop.call(state), true)
		assertEquals(state.detachedStopRequested, false)
		assertEquals(JSON.parse(sent[0]), { type: "stop", conversationId: "conversation-1" })
		assertStringIncludes(notices.join(" "), "正在停止生成")
	},
})
