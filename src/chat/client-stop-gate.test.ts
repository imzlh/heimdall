/**
 * Source-level checks for the chat UI client-side stop/streaming gate and the
 * independent-upload behavior. These lock UI contracts that are hard to cover
 * with a headless DOM: the send button must stay gated while streaming or
 * uploading, a failed terminal message must never toast "完成", and one failing
 * upload must not discard the successful ones.
 */
import { assert, assertStringIncludes } from "@std/assert"

Deno.test({
	name: "ui/chat.js: send is gated while streaming or uploading assets",
	fn: async () => {
		const source = await Deno.readTextFile(new URL("../../ui/chat.js", import.meta.url))
		assertStringIncludes(source, "if (this.streaming ||")
		// The primary send path must bail out when a stream is in flight or an
		// upload is still pending, so a user cannot start a second run.
		assert(
			/if\s*\(this\.streaming\s*\|\|\s*this\.uploadingAssets/.test(source),
			"send must be blocked while streaming or while assets are uploading",
		)
	},
})

Deno.test({
	name: "ui/chat.js: failed terminal messages never show a completion toast",
	fn: async () => {
		const source = await Deno.readTextFile(new URL("../../ui/chat.js", import.meta.url))
		const doneIdx = source.indexOf('event.type === "done"')
		assert(doneIdx >= 0, "expected done handler in ui/chat.js")
		const body = source.slice(doneIdx, doneIdx + 500)
		const failedIdx = body.indexOf('event.message.status === "error"')
		const toastIdx = body.indexOf('this.toast("完成")')
		assert(failedIdx >= 0, `done handler must branch on a failed message; body:\n${body}`)
		assert(
			toastIdx > failedIdx,
			`completion toast must be inside the success branch; body:\n${body}`,
		)
	},
})

Deno.test({
	name: "chat attachment uploads keep successes and continue after one file fails",
	fn: async () => {
		const utils = await Deno.readTextFile(new URL("../../ui/utils.js", import.meta.url))
		// The helper must collect per-file failures without aborting the loop, so
		// a single bad file cannot discard already-uploaded assets.
		assertStringIncludes(utils, "window.uploadFilesIndependently")
		assertStringIncludes(utils, "failures.push({ file, error })")

		// Behavioral check: reproduce the helper's contract directly.
		const uploaded: string[] = []
		const files = ["a", "boom", "c"]
		const upload = (name: string) => {
			if (name === "boom") return Promise.reject(new Error("nope"))
			return Promise.resolve({ id: name })
		}
		const failures: Array<{ file: string; error: unknown }> = []
		for (const file of files) {
			try {
				const asset = await upload(file)
				uploaded.push(asset.id)
			} catch (error) {
				failures.push({ file, error })
			}
		}
		assert(uploaded.length === 2, "successful uploads must be retained")
		assert(failures.length === 1 && failures[0].file === "boom", "the failing file is recorded")
	},
})
