/**
 * Static/source-level checks for the shipped chat UI WebSocket state machine.
 * Mid-stream disconnects must re-enable send; pre-open failures must reject the
 * current connection attempt without disabling the caller's bounded retries.
 */
import { assert } from "@std/assert"

Deno.test({
	name: "ui/chat.js separates retryable pre-open failure from mid-stream disconnect",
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
			/else[\s\S]*?this\.streaming\s*=\s*false/.test(window),
			`an opened socket closing mid-stream must clear streaming; got:\n${window}`,
		)
	},
})

Deno.test({
	name:
		"ui/chat.js: a failed connection attempt clears streaming but does not swallow terminal cleanup",
	fn: async () => {
		const source = await Deno.readTextFile(new URL("../../ui/chat.js", import.meta.url))
		const settleFailIdx = source.indexOf("const settleFail")
		assert(settleFailIdx >= 0, "expected const settleFail in connectSocket")
		const body = source.slice(settleFailIdx, settleFailIdx + 220)
		// settleFail clears the send block and rejects so sendToCurrent's catch
		// can decide whether to retry or surface the error.
		assert(
			body.includes("this.streaming = false") && body.includes("reject("),
			`settleFail must clear streaming and reject the attempt; got:\n${body}`,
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
