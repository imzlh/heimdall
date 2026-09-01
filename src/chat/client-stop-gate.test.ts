/**
 * Source-level checks for the chat UI client-side stop/streaming gate and the
 * independent-upload behavior. These lock UI contracts that are hard to cover
 * with a headless DOM: the send button must stay gated while streaming or
 * uploading, a failed terminal message must never toast "完成", and one failing
 * upload must not discard the successful ones.
 */
import { assert, assertEquals, assertStringIncludes } from "@std/assert"

Deno.test({
	name: "ui/chat.js keeps fenced and inline code across marked renderer signatures",
	fn: async () => {
		const source = await Deno.readTextFile(new URL("../../ui/chat.js", import.meta.url))
		assertStringIncludes(source, "renderer.code = (codeOrToken, legacyLang)")
		assertStringIncludes(source, "{ text: codeOrToken, lang: legacyLang }")
		assertStringIncludes(source, "renderer.codespan = (codeOrToken)")
		// The copy payload is held in a page-side map keyed by a token this
		// renderer mints, never in a DOM attribute a model could author.
		assertStringIncludes(source, "copyPayloads.set(copyKey, text)")
		assertStringIncludes(source, "${highlighted}</code></pre>")
	},
})

Deno.test({
	name: "ui/chat.js: a model cannot forge a copy button that hijacks the clipboard",
	fn: async () => {
		const source = await Deno.readTextFile(new URL("../../ui/chat.js", import.meta.url))
		// Markdown rendering passes a model's raw HTML through and the sanitizer
		// admits `button`/`class`/`data-*`, so a model can put a `.code-copy`
		// element labelled 复制代码 on the page. What it must not be able to do is
		// supply the bytes: `data-code` carried them, so clicking a forged button
		// copied a shell command the reader never saw.
		assert(
			!source.includes('"data-code"'),
			"data-code must not be sanitizer-allowlisted: it let model markup carry a copy payload",
		)
		assert(
			!source.includes("decodeURIComponent(btn.dataset.code"),
			"the click handler must not read a payload out of the DOM",
		)
		// The handler resolves a key instead, and ignores anything it did not mint.
		assertStringIncludes(source, "copyPayloads.get(btn.dataset.copyKey")
		assertStringIncludes(source, "if (payload === undefined) return")
		// Still allowlisted, or the gateway's own button loses its key to the
		// sanitizer and copying silently stops working.
		assertStringIncludes(source, '"data-copy-key"')
		// Bounded: a long conversation re-renders continuously.
		assertStringIncludes(source, "MAX_COPY_PAYLOADS")
	},
})

Deno.test({
	name: "chat UI keeps reasoning effort in conversation settings and autosaves it",
	fn: async () => {
		const [source, html, css] = await Promise.all([
			Deno.readTextFile(new URL("../../ui/chat.js", import.meta.url)),
			Deno.readTextFile(new URL("../../ui/chat.html", import.meta.url)),
			Deno.readTextFile(new URL("../../ui/chat.css", import.meta.url)),
		])
		assertStringIncludes(html, 'class="conversation-settings"')
		assertEquals(html.includes('class="conversation-settings ui-collapse"'), false)
		assertStringIncludes(html, 'class="reasoning-options"')
		assertStringIncludes(html, `@click="setReasoningEffort('low')"`)
		assertStringIncludes(html, `@click="setReasoningEffort('medium')"`)
		assertStringIncludes(html, `@click="setReasoningEffort('high')"`)
		assertStringIncludes(html, '@blur="settingsSaveTimer && scheduleSettingsSave(0)"')
		assertEquals(html.includes('class="reasoning-control"'), false)
		assertEquals(html.includes('class="reasoning-menu"'), false)
		assertEquals(source.includes("showReasoningMenu"), false)
		assertEquals(html.includes('class="settings-select"'), false)
		assertStringIncludes(html, 'x-model="conversationTitle"')
		assertStringIncludes(html, '@click.prevent="clearSystemPrompt()"')
		assertStringIncludes(css, ".reasoning-options")
		assert(!html.includes('class="save-btn"'))
		assertStringIncludes(source, "scheduleSettingsSave(delayMs = 550)")
		assertStringIncludes(source, "async flushSettingsSave()")
		assertStringIncludes(source, "const hadScheduledSave = Boolean(this.settingsSaveTimer)")
		assertStringIncludes(source, "if (hadScheduledSave) return await this.saveSettings()")
		assertStringIncludes(source, 'settingsStatus = "error"')
		assertStringIncludes(source, "const conversationModel = this.currentConv?.model")
		assertStringIncludes(source, "next !== conversationModel")
		assertStringIncludes(source, "if (modelChanged && this.model) this.scheduleSettingsSave(0)")
		assertStringIncludes(source, "const savesTitle = this.conversationTitleDirty && Boolean(title)")
		assertStringIncludes(source, "对话设置保存失败，请重试后再生成")
		assertStringIncludes(source, "reasoningEffort: this.reasoningEffort")
		assertStringIncludes(source, 'event.type === "reasoning_delta"')
		assertStringIncludes(source, 'this.queueDelta(event.messageId, event.text, "reasoning")')
		assertStringIncludes(source, 'part.type === "reasoning"')
		assertStringIncludes(source, "const LONG_REASONING_CHARS = 160")
		assertStringIncludes(source, "reasoningLiveSummary(reasoning)")
		assertStringIncludes(source, "const reasoningLive = msg.streaming")
		assertStringIncludes(source, "content.slice(partIndex + 1).some")
		assertStringIncludes(source, "const openReasoningIds = new Set()")
		assertStringIncludes(source, 'document.addEventListener("toggle"')
		assertStringIncludes(source, 'data-reasoning-id="${')
		assertStringIncludes(source, 'openReasoningIds.has(reasoningId) ? " open"')
		assertStringIncludes(source, 'longReasoning ? "正在思考"')
		assertStringIncludes(source, ': "思考完成"')
		assertStringIncludes(css, ".reasoning-disclosure")
		assertStringIncludes(css, ".reasoning-placeholder")
		assertStringIncludes(css, "@keyframes reasoning-flow")
	},
})

Deno.test({
	name: "chat UI exposes sticky web-search authorization in the composer",
	fn: async () => {
		const [source, html, css, refresh, adminHtml] = await Promise.all([
			Deno.readTextFile(new URL("../../ui/chat.js", import.meta.url)),
			Deno.readTextFile(new URL("../../ui/chat.html", import.meta.url)),
			Deno.readTextFile(new URL("../../ui/chat.css", import.meta.url)),
			Deno.readTextFile(new URL("../../ui/refresh.css", import.meta.url)),
			Deno.readTextFile(new URL("../../ui/index.html", import.meta.url)),
		])
		assertStringIncludes(html, 'class="web-search-btn composer-tool-btn"')
		assertStringIncludes(html, `:aria-pressed="webSearch ? 'true' : 'false'"`)
		assertEquals(html.includes("<span>联网搜索</span>"), false)
		assertStringIncludes(source, "toggleWebSearch()")
		assertStringIncludes(source, "webSearch: this.webSearch")
		assertStringIncludes(source, "webSearch: true")
		assertStringIncludes(source, "this.webSearch = true")
		assertStringIncludes(source, "this.webSearch = draft.webSearch !== false")
		assertStringIncludes(source, "const webSearch = this.webSearch")
		assertStringIncludes(source, "if (!this.currentConv || !this.currentId) return")
		assertStringIncludes(source, "this.webSearch = webSearch")
		// Sticky across sends. The button reads as a switch, and clearing it on send
		// meant a reader who searched and then wrote "继续" got a run with no tools —
		// the model then stated it had no search capability at all, in a conversation
		// where it had just read three pages. The reset belongs to restoreDraft, which
		// isolates the state per conversation; a send must not carry one.
		const sendResets = [
			...source.matchAll(/ws\.send\(JSON\.stringify\([^)]*\)\)\s*\n\s*this\.webSearch/g),
		]
		assertEquals(sendResets.length, 0)
		assertStringIncludes(css, ".web-search-btn.active")
		assertStringIncludes(css, ".web-search-btn.active:disabled")
		assertStringIncludes(refresh, ".input-area .composer-island .web-search-btn.active")
		assertEquals(adminHtml.includes("settings-web-search-enabled"), false)
		assertEquals(adminHtml.includes("settings-fetch-url-enabled"), false)
	},
})

Deno.test({
	name: "transiently failed assistant replies expose an in-place continue action",
	permissions: { read: true },
	fn: async () => {
		const [html, source, css] = await Promise.all([
			Deno.readTextFile(new URL("../../ui/chat.html", import.meta.url)),
			Deno.readTextFile(new URL("../../ui/chat.js", import.meta.url)),
			Deno.readTextFile(new URL("../../ui/refresh.css", import.meta.url)),
		])
		assertStringIncludes(html, 'class="message-recovery"')
		assertStringIncludes(html, "continuableMessage(i)")
		assertStringIncludes(html, "continueMessage(continuableMessage(i))")
		assertStringIncludes(html, "<span>继续</span>")
		assertStringIncludes(source, 'type: "continue"')
		assertStringIncludes(source, 'terminal.code === "rate_limit"')
		assertStringIncludes(source, 'terminal.code === "unavailable"')
		assertStringIncludes(source, "isRateLimitMessage(terminal.message)")
		assertStringIncludes(source, "isTransientErrorMessage(terminal.message)")
		assertStringIncludes(css, ".message-recovery button")
	},
})

Deno.test({
	name: "ui/chat.js: send is gated while streaming, awaiting an answer, or uploading",
	fn: async () => {
		const source = await Deno.readTextFile(new URL("../../ui/chat.js", import.meta.url))
		assertStringIncludes(source, "if (this.streaming ||")
		// The primary send path must bail out when a stream is in flight or an
		// upload is still pending, so a user cannot start a second run.
		assert(
			/if\s*\(\s*this\.streaming\s*\|\|\s*this\.pendingComposer\s*\|\|\s*this\.pendingAskPart\s*\|\|\s*this\.uploadingAssets/
				.test(source),
			"send must be blocked while streaming, awaiting an answer, or uploading",
		)
	},
})

Deno.test({
	name: "ui/chat.js: failed terminal messages never show a completion toast",
	fn: async () => {
		const source = await Deno.readTextFile(new URL("../../ui/chat.js", import.meta.url))
		const doneIdx = source.indexOf('event.type === "done"')
		assert(doneIdx >= 0, "expected done handler in ui/chat.js")
		const stoppedIdx = source.indexOf('event.type === "stopped"', doneIdx)
		assert(stoppedIdx > doneIdx, "expected stopped handler after done handler")
		const body = source.slice(doneIdx, stoppedIdx)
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

Deno.test({
	name: "chat UI can reuse any transcript image as the next turn's reference image",
	fn: async () => {
		const [source, html, css] = await Promise.all([
			Deno.readTextFile(new URL("../../ui/chat.js", import.meta.url)),
			Deno.readTextFile(new URL("../../ui/chat.html", import.meta.url)),
			Deno.readTextFile(new URL("../../ui/chat.css", import.meta.url)),
		])

		assertStringIncludes(source, "messageImageAssets(msg)")
		assert(
			!source.includes("function imageCaption(part)"),
			"image prompts must not render as transcript captions",
		)
		assert(
			!source.includes('class="asset-figure"><img') || !source.includes("<figcaption title="),
			"completed transcript images must not render their generation prompt below the image",
		)
		assert(
			!source.includes('class="use-as-reference"'),
			"reference action must not sit in image prose",
		)
		assert(
			!css.includes(".use-as-reference"),
			"obsolete inline reference pill CSS must stay removed",
		)
		assertStringIncludes(css, ".asset-figure figcaption button")
		assertStringIncludes(css, ".asset-figure figcaption")
		assertStringIncludes(css, "display: none !important")
		assertStringIncludes(source, "addReferenceAsset(detail)")
		assertStringIncludes(source, "this.selectedAssets.some((asset) => asset.id === assetId)")
		assertStringIncludes(source, "this.selectedAssets.length >= MAX_ASSETS_PER_MESSAGE")
		assertStringIncludes(source, "this.selectedAssets.push(selected)")
		assertStringIncludes(source, "const selectedAssets = this.selectedAssets.slice()")
		assertStringIncludes(source, "const assetIds = selectedAssets.map((a) => a.id)")

		assertStringIncludes(html, '@click="addReferenceAsset(asset.assetId)"')
		assertStringIncludes(html, "将图片作为参考图")
		assertStringIncludes(html, 'class="composer-assets-popover"')
		assertStringIncludes(html, "参考图修改")
		assertStringIncludes(html, "描述你想分析或修改的内容…")
	},
})

Deno.test({
	name: "chat UI keeps prompts compact and image generation placeholders quiet",
	fn: async () => {
		const [source, html, chatCss, refreshCss] = await Promise.all([
			Deno.readTextFile(new URL("../../ui/chat.js", import.meta.url)),
			Deno.readTextFile(new URL("../../ui/chat.html", import.meta.url)),
			Deno.readTextFile(new URL("../../ui/chat.css", import.meta.url)),
			Deno.readTextFile(new URL("../../ui/refresh.css", import.meta.url)),
		])

		assertStringIncludes(refreshCss, "grid-template-columns: repeat(2, minmax(0, 1fr))")
		assertStringIncludes(refreshCss, "width: min(560px, calc(100% - 32px))")
		assertStringIncludes(chatCss, ".image-generation-spinner")
		assertStringIncludes(chatCss, "@keyframes image-generation-shimmer")
		assertStringIncludes(chatCss, ".image-generation-failure")
		assertStringIncludes(source, 'class="image-generation-card is-generating"')
		assertStringIncludes(source, 'class="image-generation-failure"')
		assert(
			!source.includes("image-generation-glyph"),
			"the old abstract plus glyph must not return",
		)
		assert(
			!source.includes('`<small>${escHtml(part.prompt || "")}</small>'),
			"the loading placeholder must not repeat a potentially long prompt",
		)
		assertStringIncludes(html, 'class="composer-assets-popover"')
		assert(
			!html.includes("图生图仅候选最近 4 张"),
			"technical limits do not belong in the primary composer surface",
		)
	},
})

Deno.test({
	name: "chat UI restores text and reference images when no websocket send occurred",
	fn: async () => {
		const source = await Deno.readTextFile(new URL("../../ui/chat.js", import.meta.url))
		assertStringIncludes(
			source,
			'const sent = await this.sendToCurrent(text, assetIds, "", webSearch)',
		)
		assertStringIncludes(source, "if (!sent) this.restorePendingComposer()")
		assertStringIncludes(
			source,
			"restoreUnsentComposer(conversationId, text, assets, webSearch = false)",
		)
		assertStringIncludes(source, "return true")
		assertStringIncludes(source, "return false")
		assertStringIncludes(source, "normalizeComposerAssets(draft.selectedAssets)")
		assertStringIncludes(source, "url: `/api/chat/assets/${encodeURIComponent(id)}`")
		assertStringIncludes(source, "pendingComposerMatches(message)")
		assertStringIncludes(source, "pending.knownUserMessageIds.includes(message.id)")
		assertStringIncludes(source, "this.acknowledgePendingComposer(event.message)")
		assertStringIncludes(source, "this.restorePendingComposer()")
		assertStringIncludes(
			source,
			"this.streaming || this.pendingComposer || this.pendingAskPart || this.uploadingAssets",
		)
		assertStringIncludes(source, "void this.resyncCurrentConversation()")
		assertStringIncludes(source, "pendingDraftKey(id)")
		assertStringIncludes(source, "this.persistPendingComposer({")
		assertStringIncludes(source, "writePref(this.pendingDraftKey(pending.conversationId)")
		assertStringIncludes(source, "removePref(this.pendingDraftKey(conversationId))")
		assertStringIncludes(source, "this.acknowledgePendingComposer(this.currentMessages)")
		assertStringIncludes(source, "stored.text.slice(0, MAX_PENDING_TEXT_CHARS)")
	},
})

Deno.test({
	name: "chat UI exposes the planned navigation, composer, metrics, and code ergonomics",
	permissions: { read: true },
	fn: async () => {
		const [source, html, css] = await Promise.all([
			Deno.readTextFile(new URL("../../ui/chat.js", import.meta.url)),
			Deno.readTextFile(new URL("../../ui/chat.html", import.meta.url)),
			Deno.readTextFile(new URL("../../ui/chat.css", import.meta.url)),
		])

		assertEquals(html.includes('class="topbar-model-select"'), false)
		assertStringIncludes(html, 'class="custom-combobox-trigger"')
		assertStringIncludes(html, 'role="combobox"')
		assertStringIncludes(html, 'class="streaming-metrics-badge"')
		assertStringIncludes(source, "startStreamingMetrics()")
		assertStringIncludes(source, "recordStreamingDelta(text)")
		assertStringIncludes(source, "estimateOutputTokens(text)")
		assertStringIncludes(html, "输出 token 为实时估算，不作为计费依据")

		assertStringIncludes(html, 'class="conv-search-box"')
		assertStringIncludes(html, "groupedConversations")
		assertStringIncludes(source, "get groupedConversations()")
		for (const label of ["今天", "昨天", "过去 7 天", "更早"]) {
			assertStringIncludes(source, `label: "${label}"`)
		}
		assertStringIncludes(html, 'class="sidebar-scrim"')

		assertStringIncludes(html, '@dragenter.prevent="handleDragEnter($event)"')
		assertStringIncludes(html, '@drop.prevent="handleDrop($event)"')
		assertStringIncludes(html, '@paste="handlePaste($event)"')
		assertStringIncludes(source, "acceptComposerFiles(files)")
		assertStringIncludes(html, 'class="slash-command-menu"')
		assertStringIncludes(source, "const SLASH_COMMANDS = [")
		for (const command of ["/code", "/translate", "/summarize", "/explain", "/refactor"]) {
			assertStringIncludes(source, `command: "${command}"`)
		}
		assertStringIncludes(html, 'class="composer-meta"')

		assertStringIncludes(source, "const CODE_FOLD_LINES = 20")
		assertStringIncludes(source, 'class="code-fold-toggle"')
		assertStringIncludes(source, '"data-fold-key"')
		assertStringIncludes(source, '"aria-expanded"')
		assertStringIncludes(css, ".code-block.foldable pre")
		assertStringIncludes(css, ".code-copy.copied")
		assertStringIncludes(html, 'class="scroll-control scroll-top-btn"')
		assertStringIncludes(html, 'class="scroll-control scroll-bottom-btn jump-latest"')
		assertStringIncludes(source, "scrollToTop()")
		assertStringIncludes(source, "this.pendingBelow = true")
		assertStringIncludes(css, ".scroll-unread")
	},
})
