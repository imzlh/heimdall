import { assert, assertEquals, assertStringIncludes } from "@std/assert"
import { createStaticApp } from "./static.ts"

function contrastRatio(first: string, second: string): number {
	const luminance = (hex: string) => {
		const channels = hex.match(/[0-9a-f]{2}/gi)?.map((value) => parseInt(value, 16) / 255)
		assert(channels?.length === 3, `expected a six-digit hex color, got ${hex}`)
		const [red, green, blue] = channels.map((value) =>
			value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
		)
		return 0.2126 * red + 0.7152 * green + 0.0722 * blue
	}
	const lighter = Math.max(luminance(first), luminance(second))
	const darker = Math.min(luminance(first), luminance(second))
	return (lighter + 0.05) / (darker + 0.05)
}

Deno.test("static UI revalidates stable asset names and keeps browser hardening headers", async () => {
	const response = await createStaticApp().request("http://localhost/ui/chat.js")
	assertEquals(response.status, 200)
	assertEquals(response.headers.get("cache-control"), "no-cache")
	assertEquals(response.headers.get("x-content-type-options"), "nosniff")
	assertEquals(response.headers.get("referrer-policy"), "no-referrer")
	assertStringIncludes(response.headers.get("content-security-policy") ?? "", "default-src 'self'")
})

Deno.test("chat composer textarea stays borderless when focused", async () => {
	const cssResponse = await createStaticApp().request("http://localhost/ui/refresh.css")
	assertEquals(cssResponse.status, 200)
	const css = await cssResponse.text()
	assertStringIncludes(css, ".input-box textarea:focus,")
	assertStringIncludes(css, ".input-box textarea:focus-visible")
	const focusRule = css.match(
		/\.input-box textarea:focus,\s*\.input-box textarea:focus-visible\s*\{([^}]*)\}/,
	)?.[1] ?? ""
	assertStringIncludes(focusRule, "border: 0")
	assertStringIncludes(focusRule, "outline: 0")
	assertStringIncludes(focusRule, "box-shadow: none")

	const htmlResponse = await createStaticApp().request("http://localhost/ui/chat.html")
	assertEquals(htmlResponse.status, 200)
	const html = await htmlResponse.text()
	assertStringIncludes(html, "/ui/chat.css?v=20260819-2")
	assertStringIncludes(html, "/ui/refresh.css?v=20260819-1")
	assertStringIncludes(html, "/ui/chat.js?v=20260819-3")
	assertStringIncludes(html, "/ui/chat-boot.js?v=20260819-1")
	assertEquals(html.includes('x-init="init()"'), false)

	const orderedScripts = [
		"https://cdn.jsdelivr.net/npm/marked@12/lib/marked.umd.min.js",
		"/ui/utils.js?v=20260804-3",
		"/ui/chat.js?v=20260819-3",
		"https://cdn.jsdelivr.net/npm/alpinejs@3/dist/cdn.min.js",
	]
	let previous = -1
	for (const src of orderedScripts) {
		const at = html.indexOf(src)
		assert(at > previous, `${src} must preserve the deferred dependency order`)
		const tagStart = html.lastIndexOf("<script", at)
		const tagEnd = html.indexOf(">", at)
		assertStringIncludes(html.slice(tagStart, tagEnd + 1), "defer")
		previous = at
	}
	for (const runtime of ["highlight.min.js", "lucide@0.468.0"]) {
		const at = html.indexOf(runtime)
		const tagStart = html.lastIndexOf("<script", at)
		const tagEnd = html.indexOf(">", at)
		const tag = html.slice(tagStart, tagEnd + 1)
		assertStringIncludes(tag, "async")
		assertEquals(tag.includes("defer"), false)
	}
	assertEquals(/<link\b[^>]*href="https:\/\/[^>]*highlight/i.test(html), false)
	const chatCssResponse = await createStaticApp().request("http://localhost/ui/chat.css")
	const chatCss = await chatCssResponse.text()
	assertStringIncludes(chatCss, ".hljs-comment,")
	assertStringIncludes(chatCss, "color: var(--chat-teal)")
})

Deno.test("light-theme error surfaces meet normal-text contrast", async () => {
	const response = await createStaticApp().request("http://localhost/ui/variables.css")
	assertEquals(response.status, 200)
	const css = await response.text()
	const lightTheme = css.match(/\[data-theme="light"\]\s*\{([^}]*)\}/)?.[1] ?? ""
	const background = lightTheme.match(/--error-bg:\s*(#[0-9a-f]{6})/i)?.[1]
	const foreground = lightTheme.match(/--error-text:\s*(#[0-9a-f]{6})/i)?.[1]
	assert(background, "light theme must define an opaque error background")
	assert(foreground, "light theme must define an error foreground")
	assert(
		contrastRatio(foreground, background) >= 4.5,
		"light-theme error text must meet WCAG AA normal-text contrast",
	)
})

Deno.test("admin channel layout keeps long fields full-width and mobile controls in flow", async () => {
	const [htmlResponse, styleResponse, componentsResponse] = await Promise.all([
		createStaticApp().request("http://localhost/ui/index.html"),
		createStaticApp().request("http://localhost/ui/style.css"),
		createStaticApp().request("http://localhost/ui/components.css"),
	])
	const [html, style, components] = await Promise.all([
		htmlResponse.text(),
		styleResponse.text(),
		componentsResponse.text(),
	])
	assertStringIncludes(html, "/ui/style.css?v=20260805-25")
	assertStringIncludes(html, "/ui/refresh.css?v=20260804-8")
	assertStringIncludes(html, "/ui/app.js?v=20260819-2")
	assertEquals(html.includes('x-init="init()"'), false)
	assertEquals(html.match(/channel-connection-field/g)?.length, 3)
	assertStringIncludes(style, ".channel-manual-panel > .channel-connection-field,")
	assertStringIncludes(style, ".settings-switch {")
	assertStringIncludes(style, "height: 40px")
	assertStringIncludes(components, "justify-self: end")
	assertStringIncludes(components, "margin-top: 0")
	assertEquals(components.includes("margin-top: -30px"), false)
})

Deno.test("admin UI exposes a recoverable shell when its runtime does not start", async () => {
	const [htmlResponse, bootResponse, appResponse, styleResponse] = await Promise.all([
		createStaticApp().request("http://localhost/ui/index.html"),
		createStaticApp().request("http://localhost/ui/admin-boot.js"),
		createStaticApp().request("http://localhost/ui/app.js"),
		createStaticApp().request("http://localhost/ui/style.css"),
	])
	assertEquals(htmlResponse.status, 200)
	assertEquals(bootResponse.status, 200)
	assertEquals(appResponse.status, 200)
	assertEquals(styleResponse.status, 200)

	const [html, boot, app, style] = await Promise.all([
		htmlResponse.text(),
		bootResponse.text(),
		appResponse.text(),
		styleResponse.text(),
	])
	assertStringIncludes(html, "/ui/admin-boot.js?v=20260819-1")
	assertEquals(html.indexOf("/ui/admin-boot.js") < html.indexOf("https://"), true)
	const chartAt = html.indexOf("https://cdn.jsdelivr.net/npm/chart.js")
	const alpineAt = html.indexOf("https://cdn.jsdelivr.net/npm/alpinejs")
	assertEquals(chartAt >= 0, true)
	assertEquals(chartAt < alpineAt, true)
	for (const runtime of ["lucide@0.468.0", "chart.js@4.4.3"]) {
		const at = html.indexOf(runtime)
		const tag = html.slice(html.lastIndexOf("<script", at), html.indexOf(">", at) + 1)
		assertStringIncludes(tag, "async")
	}
	const alpineTag = html.slice(
		html.lastIndexOf("<script", alpineAt),
		html.indexOf(">", alpineAt) + 1,
	)
	assertStringIncludes(alpineTag, "defer")
	assertStringIncludes(html, 'class="admin-runtime-gate"')
	assertStringIncludes(html, 'class="admin-runtime-failure"')
	assertStringIncludes(html, "<noscript>")
	assertStringIncludes(html, "管理面板未能启动")
	assertStringIncludes(boot, "8000")
	assertStringIncludes(boot, '"pagehide"')
	assertStringIncludes(boot, "clearTimeout(timeout)")
	assertStringIncludes(app, 'dataset.adminRuntime = "ready"')
	assertStringIncludes(app, "bindOptionalRuntimes()")
	assertStringIncludes(style, 'html:not([data-admin-runtime="ready"])')
	assertStringIncludes(style, ".admin-runtime-failed .admin-runtime-failure")
})

Deno.test("model call ranking uses request counts and renders visible fills", async () => {
	const [htmlResponse, styleResponse, appResponse] = await Promise.all([
		createStaticApp().request("http://localhost/ui/index.html"),
		createStaticApp().request("http://localhost/ui/style.css"),
		createStaticApp().request("http://localhost/ui/app.js"),
	])
	const [html, style, app] = await Promise.all([
		htmlResponse.text(),
		styleResponse.text(),
		appResponse.text(),
	])

	assertStringIncludes(
		html,
		"usageBarPct(item.requestCount, rankedModels()[0]?.requestCount)",
	)
	assertStringIncludes(html, "这里会按调用次数排行")
	const fillRule = style.match(/\.rank-bar-fill\s*\{([^}]*)\}/)?.[1] ?? ""
	assertStringIncludes(fillRule, "height: 100%")
	assertStringIncludes(
		app,
		"(b?.requestCount ?? 0) - (a?.requestCount ?? 0) ||",
	)
	// A trend needs more than today's single bucket. Dates remain dates all the
	// way into the chart instead of being relabelled as the meaningless 00:00.
	assertEquals(app.match(/\/stats\/range\?days=7/g)?.length, 2)
	assertStringIncludes(app, "date: s.date ??")
	assertStringIncludes(app, "this.shortDate(item.date)")
	assertStringIncludes(app, "pointRadius: history.length === 1 ? 4 : 2")
	assertEquals(app.includes("this.shortHour(item.hour)"), false)
	assertStringIncludes(html, "近 7 天用量趋势")
})

Deno.test("chat UI renders a compact durable ask-user interaction", async () => {
	const [htmlResponse, cssResponse, refreshResponse, jsResponse] = await Promise.all([
		createStaticApp().request("http://localhost/ui/chat.html"),
		createStaticApp().request("http://localhost/ui/chat.css"),
		createStaticApp().request("http://localhost/ui/refresh.css"),
		createStaticApp().request("http://localhost/ui/chat.js"),
	])
	const [html, css, refresh, js] = await Promise.all([
		htmlResponse.text(),
		cssResponse.text(),
		refreshResponse.text(),
		jsResponse.text(),
	])
	// Several assertions below check that a specific declaration is *absent* from a
	// rule. Comments have to go first or the prose explaining why something was
	// removed matches as though it were still there.
	const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, "")
	assertStringIncludes(html, 'class="ask-user-card"')
	assertStringIncludes(html, 'class="ask-user-dock"')
	assertStringIncludes(html, 'class="composer-island"')
	assertEquals(html.includes('class="ask-user-inline-slot"'), false)
	assertEquals(js.includes("messageOwnsAskPresentation(message)"), false)

	// Questions are asked one at a time, and the composer below is the only place
	// text is ever typed. That pairing is the whole design: with exactly one question
	// outstanding, whatever the user writes unambiguously answers *it*, so the dock
	// needs no input of its own and the composer never has to be disabled.
	assertStringIncludes(html, "'is-' + askQuestionState(askPresentationPart, question)")
	assertStringIncludes(js, "syncAskPresentation(part)")
	assertStringIncludes(js, "get activeAskQuestion() {")
	assertStringIncludes(js, "answerActiveFromComposer()")
	assertStringIncludes(js, "if (this.answerActiveFromComposer()) return")
	assertStringIncludes(css, ".ask-user-step.is-upcoming")
	// A dedicated second textarea inside the dock, and a submit bar that replaced the
	// composer, are both gone: that is what made the tool read as a modal dialog.
	assertEquals(html.includes('class="ask-user-custom"'), false)
	assertEquals(html.includes('class="ask-user-base"'), false)
	assertEquals(css.includes(".ask-user-custom"), false)
	assertEquals(css.includes(".ask-user-base"), false)
	assertEquals(css.includes(":not(.ask-user-base)"), false)
	// The composer textarea must not be disabled while a question is pending.
	assertEquals(html.includes(':disabled="Boolean(pendingAskPart)"'), false)
	assertStringIncludes(html, 'x-ref="inputEl"')
	assertStringIncludes(html, ':disabled="composerDisabled"')
	assertStringIncludes(html, '@click="composerSubmit()"')

	// An answered step collapses to a recap line that can be clicked to revise it.
	// Reopening works by clearing the draft, because the active question is derived
	// from the drafts rather than tracked as a separate cursor that could desync.
	assertStringIncludes(html, "reopenAskQuestion(askPresentationPart, question)")
	assertStringIncludes(css, ".ask-user-recap")
	assertStringIncludes(js, 'this.setAskAnswer(part, question.id, "")')

	assertStringIncludes(css, ".ask-user-options")
	assertStringIncludes(css, ".ask-user-dock .ask-user-options")
	assertStringIncludes(css, "grid-template-columns: minmax(0, 1fr)")
	assertEquals(css.includes("grid-template-columns: repeat(2, minmax(0, 1fr))"), false)
	assertStringIncludes(css, ".composer-island.is-asking")
	assertStringIncludes(html, 'class="ask-user-dock-slot"')
	assertStringIncludes(html, "'is-asking': askPresentationVisible")
	assertStringIncludes(cssNoComments, ".composer-island.is-asking")
	// Preserve the deliberately compact resting field and its smooth expansion.
	// Floating secondary surfaces must not flatten these three visual states.
	assertStringIncludes(refresh, "width: min(480px, 100%)")
	assertStringIncludes(refresh, "width: min(720px, 100%)")
	assertStringIncludes(refresh, "width: min(860px, 100%)")
	assertStringIncludes(
		refresh,
		"width var(--island-duration, 420ms) var(--island-ease, cubic-bezier(0.32, 0.72, 0, 1))",
	)
	assertStringIncludes(
		refresh,
		"transition: height var(--island-duration, 420ms)",
	)
	assertStringIncludes(refresh, "width: 28px")
	assertStringIncludes(refresh, "width: 34px")
	assertStringIncludes(html, 'class="sidebar-scrim"')
	assertStringIncludes(js, 'if (this.modelsFailed) return "模型加载失败"')
	assertStringIncludes(js, "async reloadModels()")
	assertStringIncludes(js, "closeMobileSidebar")
	assertStringIncludes(html, 'class="runtime-fallback"')
	assertStringIncludes(js, 'dataset.chatRuntime = "ready"')
	assertStringIncludes(refresh, "scrollbar-width: none !important")
	assertStringIncludes(refresh, "@keyframes chat-message-in")
	assertStringIncludes(refresh, ".msg-row.is-latest")
	assertStringIncludes(html, "'is-latest': isPresentationLatest(i)")
	assertStringIncludes(html, "!isAskContinuationMessage(msg, i)")
	assertStringIncludes(html, "renderMessageInto($el, presentationMessage(msg, i))")
	assertStringIncludes(js, "presentationMessage(message, index)")
	assertStringIncludes(js, "presentationTailIndex(index)")
	assertStringIncludes(js, "isAskContinuationMessage(message, index)")
	assertStringIncludes(js, 'part.type === "tool_activity"')
	for (const tool of ["web_search", "fetch_url", "remember", "forget", "current_time"]) {
		assertStringIncludes(js, `${tool}: {`)
		assertStringIncludes(js, `${tool}: "`)
	}
	assertStringIncludes(js, 'part.type === "image_generation"')
	assertStringIncludes(js, 'part.type === "ask_user"')
	assertStringIncludes(css, ".tool-status-line")
	assertStringIncludes(js, 'class="tool-status-line is-${')
	assertStringIncludes(js, 'class="tool-status-icon is-${')
	assertStringIncludes(js, "toolActivityDisplayDetail(part)")
	assertStringIncludes(js, 'case "web_search":')
	assertStringIncludes(js, 'case "fetch_url":')
	assertStringIncludes(js, "url.host")
	assertStringIncludes(js, "url.pathname")
	assertEquals(js.includes("url.searchParams"), false)
	assertStringIncludes(js, 'class="tool-status-detail"')
	assertStringIncludes(css, ".tool-status-detail")
	assertStringIncludes(css, "text-overflow: ellipsis")
	assertEquals(js.includes('class="tool-activity is-${'), false)
	assertStringIncludes(css, ".tool-activity-copy {")
	assertStringIncludes(css, "display: contents")
	assertStringIncludes(css, ".tool-activity-detail,")
	assertStringIncludes(css, ".tool-activity-error")
	assertStringIncludes(css, "display: none")
	for (const selector of ["tool-status-line", "tool-activity"]) {
		const rule = cssNoComments.match(new RegExp(`\\.${selector}\\s*\\{([^}]*)\\}`))?.[1] ?? ""
		assertEquals(Boolean(rule), true, `${selector} must have an explicit compact rule`)
		for (const cardProperty of ["background:", "border:", "padding:", "box-shadow:"]) {
			assertEquals(rule.includes(cardProperty), false, `${selector} must not render as a card`)
		}
	}
	assertStringIncludes(js, "openImagePreview(assetId")
	assertStringIncludes(js, "if (seen.has(part.assetId)) return false")
	assertStringIncludes(js, "if (this.imagePreview.open) this.closeImagePreview()")
	assertStringIncludes(js, "window.trapFocus(event, this.$refs.imagePreviewDialog)")
	assertStringIncludes(js, "`/api/chat/assets/${encodeURIComponent(part.assetId)}`")
	assertStringIncludes(js, 'data-preview-asset-id="${')
	assertStringIncludes(js, '"data-preview-asset-id"')
	assertStringIncludes(html, 'class="image-preview-backdrop"')
	assertStringIncludes(html, 'x-ref="imagePreviewDialog"')
	assertStringIncludes(html, "@keydown.arrow-left.window")
	assertStringIncludes(html, "@keydown.arrow-right.window")
	assertStringIncludes(css, ".asset-preview-trigger")
	assertStringIncludes(css, ".image-preview-stage img")
	assertStringIncludes(refresh, "@keyframes composer-send-ready")
	assertStringIncludes(refresh, "@keyframes composer-asset-in")
	assertEquals(html.includes('class="reference-strip"'), false)
	assertEquals(html.includes('class="reference-strip-slot"'), false)
	assertStringIncludes(html, 'class="composer-assets-popover"')
	assertStringIncludes(html, "removeSelectedAsset(asset.id, $el.closest('.asset-chip'))")
	assertStringIncludes(html, 'class="composer-action-slot"')
	assertStringIncludes(html, 'x-transition:enter="composer-action-enter"')
	assertStringIncludes(html, 'x-transition:enter="ui-collapse-enter"')
	assertStringIncludes(html, 'x-transition:enter="toast-motion-enter"')
	assertStringIncludes(html, 'x-transition:enter="loading-overlay-enter"')
	assertStringIncludes(html, 'class="settings-status"')
	assertStringIncludes(html, 'class="reasoning-options"')
	assertStringIncludes(html, 'x-transition:enter="editor-modal-enter"')
	assertEquals(html.includes('class="composer-status-slot"'), false)
	assertEquals(html.includes('class="input-hint composer-shortcuts"'), false)
	assertStringIncludes(html, 'class="attach-icon-slot"')
	assertStringIncludes(refresh, ".ui-collapse-enter")
	assertStringIncludes(refresh, ".composer-action-enter-start")
	assertStringIncludes(refresh, ".toast-motion-enter-start")
	assertStringIncludes(html, "'is-conversation-loading': conversationLoading")
	assertStringIncludes(html, 'x-transition:enter="empty-state-enter"')
	assertStringIncludes(css, ".messages.is-conversation-loading")
	assertStringIncludes(js, "await nextPaint()")
	assertStringIncludes(js, "shouldAnimateSwap ? waitForConversationExit()")
	assertStringIncludes(css, ".toggle-icon-enter-start")
	assertStringIncludes(css, ".attach-icon-enter-start")
	assertStringIncludes(css, ".editor-primary-label")
	assertStringIncludes(css, ".cursor::after")
	assertStringIncludes(css, "animation: cursorBreathe")
	assertStringIncludes(js, "messageVisualState(msg)")
	assertStringIncludes(css, ".message-content-outgoing")
	assertStringIncludes(js, "animateListRemoval(element, mutate)")
	assertStringIncludes(js, "textRenderTimers")
	assertStringIncludes(html, 'x-transition:enter="message-actions-enter"')
	assertStringIncludes(css, ".msg-actions.message-actions-enter-start")
	assertStringIncludes(html, 'x-ref="askDockSlot"')
	assertStringIncludes(js, "resizeAskDock(mutate)")
	assertStringIncludes(js, "askPresentationSlot()")
	assertStringIncludes(js, "this.$refs.askDockSlot || null")
	assertStringIncludes(css, ".ask-user-dock-slot.is-resizing")
	assertEquals(js.includes("ensureJumpButton()"), false)
	assertEquals(js.includes("syncJumpButton()"), false)
	// The question is a popover; it must never open a grid row in the composer.
	assertStringIncludes(css, "--island-duration:")
	assertStringIncludes(css, "--island-ease:")
	assertEquals(css.includes("@keyframes ask-user-rise"), false)
	assertStringIncludes(html, 'class="ask-user-dock-slot"')
	assertStringIncludes(css, ".composer-island > .ask-user-dock-slot")
	assertEquals(css.includes("clip-path: inset(100% 0 0 round 24px)"), false)
	const floatingSlotRule = refresh.match(
		/\.input-area \.composer-island > \.ask-user-dock-slot \{([^}]*)\}/,
	)?.[1] ?? ""
	assertStringIncludes(floatingSlotRule, "position: absolute")
	assertStringIncludes(floatingSlotRule, "bottom: calc(100% + 10px)")
	const dockRule = cssNoComments.match(/\n\.ask-user-dock \{([^}]*)\}/)?.[1] ?? ""
	assertStringIncludes(dockRule, "max-height: min(60dvh, 640px)")
	assertStringIncludes(dockRule, "overflow-y: auto")
	// `--option-index` is set per button in the markup; it was previously never read
	// by any rule, so the declared stagger did nothing.
	assertStringIncludes(css, "var(--option-index, 0)")
	assertStringIncludes(css, "@keyframes ask-user-option-in")
	assertStringIncludes(css, "@keyframes ask-user-step-in")
	assertStringIncludes(css, "@keyframes ask-user-recap-in")
	assertStringIncludes(css, ".ask-user-dock .ask-user-option strong")
	assertStringIncludes(css, "@media (prefers-reduced-motion: reduce)")
	// The dock slot owns vertical motion, while refresh.css only animates the shell's
	// width. Keeping the tracks separate prevents the input row stretching mid-flight.
	const islandRule = refresh.match(/\n\.input-area \.composer-island \{([^}]*)\}/)?.[1] ?? ""
	assertEquals(islandRule.includes("grid-template-rows"), false)
	assertStringIncludes(islandRule, "width var(--island-duration")
	// The textarea's height is written in pixels by autoResize on every keystroke, so
	// it needs its own transition or each new line is an instant jump.
	assertStringIncludes(refresh, "transition: height var(--island-duration")
	assertStringIncludes(js, 'el.style.transition = "none"')
	assertStringIncludes(js, "const measured = el.scrollHeight")
	assertStringIncludes(refresh, ".input-area .composer-island:not(.is-asking):focus-within")
	assertStringIncludes(refresh, ".input-area .composer-island.is-asking:focus-within")
	// The island must not clip the ask-user reveal or the composer's focus treatment.
	// The dock slot owns the clipping needed by its height animation.
	const composerIslandRule = cssNoComments.match(/\n\.composer-island \{([^}]*)\}/)?.[1] ?? ""
	assertEquals(composerIslandRule.includes("grid-template-rows"), false)
	assertEquals(/\boverflow[^;]*:\s*hidden/.test(composerIslandRule), false)
	assertEquals(html.includes('class="reasoning-control"'), false)
	assertEquals(html.includes('class="reasoning-menu"'), false)
	assertStringIncludes(html, 'class="web-search-btn composer-tool-btn"')
	assertStringIncludes(html, `:aria-pressed="webSearch ? 'true' : 'false'"`)
	assertStringIncludes(html, 'class="composer-assets-popover"')
	assertEquals(html.includes('id="reasoning-menu"'), false)
	assertEquals(html.includes('class="save-btn"'), false)
	for (
		const staleSelector of [
			".sys-toggle",
			".sys-panel",
			".save-btn",
		]
	) {
		assertEquals(css.includes(staleSelector), false)
		assertEquals(refresh.includes(staleSelector), false)
	}
	assertStringIncludes(css, ".settings-status.is-error")
	assertStringIncludes(css, ".conversation-settings")
	assertStringIncludes(css, ".reasoning-options")
	assertEquals(html.includes('class="topbar-model-select"'), false)
	assertStringIncludes(html, 'class="custom-combobox-trigger"')
	assertStringIncludes(html, 'role="combobox"')
	assertStringIncludes(html, 'x-model="conversationTitle"')
	assertEquals(html.includes('class="model-select"'), false)
	const assetsRule = cssNoComments.match(/\.composer-assets-popover \{([^}]*)\}/)?.[1] ?? ""
	assertStringIncludes(assetsRule, "position: absolute")
	assertStringIncludes(assetsRule, "bottom: calc(100% + 10px)")
	const errorRule = cssNoComments.match(/\.error-banner \{([^}]*)\}/)?.[1] ?? ""
	assertStringIncludes(errorRule, "position: fixed")
	const settingsRule = cssNoComments.match(/\.conversation-settings \{([^}]*)\}/)?.[1] ?? ""
	assertStringIncludes(settingsRule, "position: absolute")
	assertStringIncludes(settingsRule, "overflow-y: auto")
	assertEquals(settingsRule.includes("flex-shrink"), false)
	assertStringIncludes(html, 'class="settings-popover-control"')
	assertStringIncludes(html, 'x-transition:enter="settings-popover-enter"')
	assertStringIncludes(refresh, ".settings-status.is-idle")
	assertStringIncludes(refresh, 'content: "最近对话"')
	assertEquals(refresh.includes('content: "RECENT"'), false)
	assertEquals(css.includes("#8b5cf6"), false)
	assertStringIncludes(js, "scheduleSettingsSave(delayMs = 550)")
	assertStringIncludes(js, "async flushSettingsSave()")
	assertStringIncludes(js, "if (!(await this.flushSettingsSave()))")
	// A global `transition-duration: 0.01ms !important` for reduced motion flattened
	// every transition on the page, including the island's expansion — which is why no
	// amount of curve or duration tuning was visible on a machine with Windows
	// animations switched off. Essential shape changes and press feedback are carved
	// back out, the way Windows itself keeps a button's press response.
	const reducedBlock = css.match(
		/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}\n/g,
	)?.join("") ?? ""
	assertStringIncludes(reducedBlock, "transition-duration: 200ms !important")
	assertStringIncludes(reducedBlock, "ask-user-fade-in")
	assertStringIncludes(css, "@keyframes ask-user-fade-in")
	// Travel is the vestibular trigger, so translation is what actually goes.
	assertStringIncludes(reducedBlock, "transform: none")
	assertStringIncludes(css, ".ask-user-dock .ask-user-card")
	assertStringIncludes(js, "askResponse: { requestId: part.requestId, answers }")
	const inputAreaAt = html.indexOf('<div class="input-area">')
	const islandAt = html.indexOf('class="composer-island"', inputAreaAt)
	const dockAt = html.indexOf('class="ask-user-dock"', islandAt)
	const composerAt = html.indexOf('class="input-box"', inputAreaAt)
	assertEquals(
		inputAreaAt >= 0 && islandAt > inputAreaAt && dockAt > islandAt && composerAt > dockAt,
		true,
	)

	// An open question has no options to render, and one whose description the model
	// omitted must not keep the two-line height. Both containers are `x-if` rather
	// than `x-show` precisely so the `:has(small)` rule can see the difference —
	// `x-show` leaves the element in the DOM and the selector never matches.
	assertStringIncludes(html, `<template x-if="(question.options || []).length">`)
	assertStringIncludes(html, 'x-if="option.description"')
	assertStringIncludes(html, 'class="ask-user-question" tabindex="-1"')
	assertStringIncludes(
		js,
		'".ask-user-dock .ask-user-option, .ask-user-dock .ask-user-question"',
	)
	assertStringIncludes(css, ".ask-user-option:not(:has(small))")
	// The question is a <fieldset>: clearing only its border left the UA's default
	// min-inline-size and background, which drew a stray lighter rounded panel around
	// content already sitting on the card. `display: grid` also opts out of fieldset
	// layout, where a <legend> is placed in the border box and rode up against the
	// sticky header above it.
	const questionRule = css.match(/\n\.ask-user-question \{([^}]*)\}/)?.[1] ?? ""
	assertStringIncludes(questionRule, "display: grid")
	assertStringIncludes(questionRule, "min-inline-size: 0")
	assertStringIncludes(questionRule, "background: transparent")
	// The dock's option list is already bounded top and bottom; a rule on the hint
	// below it stacked three dividers in a row.
	const hintRule = css.match(/\n\.ask-user-typehint \{([^}]*)\}/)?.[1] ?? ""
	assertEquals(hintRule.includes("border-top"), false)
	// An open question points at the composer instead of rendering its own field.
	assertStringIncludes(html, 'class="ask-user-typehint"')
	assertStringIncludes(css, ".ask-user-typehint")

	// Multi-select is invisible until a second click reveals the first selection
	// stayed, by which point the user has assumed the question was single-choice.
	assertStringIncludes(html, `x-show="question.multiSelect"`)
	assertStringIncludes(css, ".ask-user-hint")
	assertStringIncludes(js, "toggleAskOption(part, question, label)")
	// Selection state is derived from the draft string rather than stored beside it,
	// so the highlighted buttons cannot disagree with the text actually sent.
	assertStringIncludes(js, "askSelected(part, question)")
	// The rendered card keys the cache on `questions`, not just the request id and
	// status, or a re-sent part with different options renders from a stale copy.
	assertStringIncludes(js, "JSON.stringify(part.questions || [])")

	// The answer must appear exactly once. It is stored as a real user message so the
	// model's transcript and a REST reader's history stay honest, but the reader never
	// typed it into the composer — rendering it as a user bubble showed the same
	// answer twice, once in this trace and again as prose the user appears to have
	// written.
	assertStringIncludes(
		html,
		'x-show="!isAskResponseMessage(msg) && !isAskContinuationMessage(msg, i)"',
	)
	assertStringIncludes(js, "isAskResponseMessage(message)")
	assertStringIncludes(js, "message?.metadata?.askUserResponse")

	// The answered trace and the continuation render in the original assistant row,
	// so the protocol's second assistant record never becomes a second Agent bubble.
	assertEquals(html.includes('class="ask-user-answered"'), false)
	assertEquals(html.includes("presentationMessage(msg, i).content || []).filter"), false)
	assertStringIncludes(js, 'part.type === "ask_user" && part.status === "answered"')
	assertStringIncludes(js, "renderAnsweredAskUser(part)")
	assertStringIncludes(js, 'class="ask-user-answered"')
	// A regenerated answer has a new id but the same parent. It replaces the
	// sibling on the active path instead of rendering as another chat bubble.
	assertStringIncludes(js, "mergeActivePathMessage(this.currentConv.messages, msg)")
	assertStringIncludes(js, "messages.splice(siblingIndex, Infinity, incoming)")
	assertStringIncludes(js, "message?.parentId === incoming.parentId")
	assertStringIncludes(css, ".ask-user-answered-item")
	assertEquals(css.includes(".ask-user-card.is-answered"), false)
	assertEquals(css.includes(".ask-user-summary-row"), false)
	assertEquals(html.includes('class="ask-user-card is-answered"'), false)

	// Retry resends the last message the user actually composed. An ask-response is
	// stored like a user turn but was never typed, so retrying it would resend the
	// joined answer labels as fresh prose, forked from a turn the reader cannot see.
	assertStringIncludes(js, 'message.role === "user" && !this.isAskResponseMessage(message)')
})
