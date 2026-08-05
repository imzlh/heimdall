import { assertEquals, assertStringIncludes } from "@std/assert"
import { createStaticApp } from "./static.ts"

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
	assertStringIncludes(html, "/ui/chat.css?v=20260805-13")
	assertStringIncludes(html, "/ui/refresh.css?v=20260805-13")
	assertStringIncludes(html, "/ui/chat.js?v=20260805-13")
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
	assertStringIncludes(html, "/ui/style.css?v=20260804-8")
	assertStringIncludes(html, "/ui/refresh.css?v=20260804-8")
	assertStringIncludes(html, "/ui/app.js?v=20260804-8")
	assertEquals(html.match(/channel-connection-field/g)?.length, 3)
	assertStringIncludes(style, ".channel-manual-panel > .channel-connection-field,")
	assertStringIncludes(style, ".settings-switch {")
	assertStringIncludes(style, "height: 40px")
	assertStringIncludes(components, "justify-self: end")
	assertStringIncludes(components, "margin-top: 0")
	assertEquals(components.includes("margin-top: -30px"), false)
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
	assertStringIncludes(html, "item.type === 'ask_user' && item.status === 'answered'")

	// Questions are asked one at a time, and the composer below is the only place
	// text is ever typed. That pairing is the whole design: with exactly one question
	// outstanding, whatever the user writes unambiguously answers *it*, so the dock
	// needs no input of its own and the composer never has to be disabled.
	assertStringIncludes(html, "'is-' + askQuestionState(pendingAskPart, question)")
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
	assertStringIncludes(html, "reopenAskQuestion(pendingAskPart, question)")
	assertStringIncludes(css, ".ask-user-recap")
	assertStringIncludes(js, 'this.setAskAnswer(part, question.id, "")')

	assertStringIncludes(css, ".ask-user-options")
	assertStringIncludes(css, ".ask-user-dock .ask-user-options")
	assertStringIncludes(css, "grid-template-columns: minmax(0, 1fr)")
	assertEquals(css.includes("grid-template-columns: repeat(2, minmax(0, 1fr))"), false)
	assertStringIncludes(css, ".composer-island.is-asking")
	// The width steps are deliberately far apart: 480 resting → 720 focused → 860 with
	// a question open. Earlier steps of ~70px were too small to read as movement at
	// all, which is why the expansion looked like it was not happening. `refresh.css`
	// owns all three, since it loads last at equal specificity.
	assertStringIncludes(refresh, "width: min(480px, 100%)")
	assertStringIncludes(refresh, "width: min(720px, 100%)")
	assertStringIncludes(refresh, "width: min(860px, 100%)")
	const askingWidthRule =
		cssNoComments.match(/\n\.input-area \.composer-island\.is-asking \{([^}]*)\}/)?.[1] ?? ""
	assertEquals(askingWidthRule.includes("width"), false)
	assertStringIncludes(refresh, "scrollbar-width: none !important")
	assertStringIncludes(refresh, "@keyframes chat-message-in")
	assertStringIncludes(refresh, ".msg-row.is-latest")
	assertStringIncludes(html, "'is-latest': i === currentMessages.length - 1")
	assertStringIncludes(refresh, "@keyframes composer-send-ready")
	assertStringIncludes(refresh, "@keyframes composer-asset-in")
	assertStringIncludes(html, 'class="reference-strip"')
	assertStringIncludes(html, "removeSelectedAsset(asset.id)")
	assertStringIncludes(html, 'class="composer-action-slot"')
	assertStringIncludes(html, 'x-transition:enter="composer-action-enter"')
	assertStringIncludes(html, 'x-transition:enter="ui-collapse-enter"')
	assertStringIncludes(html, 'x-transition:enter="toast-motion-enter"')
	assertStringIncludes(refresh, ".ui-collapse-enter")
	assertStringIncludes(refresh, ".composer-action-enter-start")
	assertStringIncludes(refresh, ".toast-motion-enter-start")
	assertStringIncludes(html, "'is-conversation-loading': conversationLoading")
	assertStringIncludes(html, 'x-transition:enter="empty-state-enter"')
	assertStringIncludes(css, ".messages.is-conversation-loading")
	assertStringIncludes(js, "await nextPaint()")
	assertStringIncludes(js, "shouldAnimateSwap ? waitForConversationExit()")
	assertStringIncludes(css, ".toggle-icon-enter-start")
	assertStringIncludes(css, ".level-icon-enter-start")
	assertStringIncludes(css, ".editor-primary-label")
	assertStringIncludes(css, ".cursor::after")
	assertStringIncludes(css, "animation: cursorBreathe")
	const shortcutRule = refresh.match(/\.input-area \.composer-shortcuts\s*\{([^}]*)\}/)?.[1] ?? ""
	assertStringIncludes(shortcutRule, "display: none !important")
	// One timeline, one curve. The dock used to run a keyframe entrance while the
	// height ran as a transition — two independent timelines, so the panel grew as an
	// empty box and its contents arrived a beat later.
	assertStringIncludes(css, "--island-duration:")
	assertStringIncludes(css, "--island-ease:")
	assertEquals(css.includes("@keyframes ask-user-rise"), false)
	// Height animates on the composer's grid row, not via max-height/clip-path on
	// the dock: those force layout and paint per frame, and a max-height on the
	// animated box makes a short question animate as though it were full height.
	// The grid row is also what gives answering a question a transition at all —
	// collapsing a full question into a one-line recap used to snap.
	assertStringIncludes(css, "grid-template-rows: 0fr auto")
	assertStringIncludes(css, "grid-template-rows: 1fr auto")
	assertStringIncludes(html, 'class="ask-user-dock-slot"')
	assertStringIncludes(css, ".composer-island > .ask-user-dock-slot")
	assertEquals(css.includes("clip-path: inset(100% 0 0 round 24px)"), false)
	// The scroll ceiling sits on the dock, never on the animated row. `overflow-y:
	// auto` on that row makes it a scroll container, which gives it a definite block
	// size — and a definite size is exactly what stops a `0fr → 1fr` row from
	// interpolating, so the panel jumped to full height however the transition was
	// declared. This was the actual reason the expansion never animated.
	const slotRule =
		cssNoComments.match(/\n\.composer-island > \.ask-user-dock-slot \{([^}]*)\}/)?.[1] ?? ""
	assertStringIncludes(slotRule, "overflow: clip")
	assertEquals(/overflow-y:\s*auto/.test(slotRule), false)
	assertEquals(slotRule.includes("max-height"), false)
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
	// `refresh.css` loads after `chat.css` at higher specificity, so it owns the
	// composer's transition list. `grid-template-rows` must appear *there*: declared
	// only in `chat.css` it was replaced wholesale by this shorthand, and the question
	// panel's height snapped open instead of growing.
	const islandRule = refresh.match(/\n\.input-area \.composer-island \{([^}]*)\}/)?.[1] ?? ""
	assertStringIncludes(islandRule, "grid-template-rows")
	assertStringIncludes(islandRule, "width var(--island-duration")
	// The textarea's height is written in pixels by autoResize on every keystroke, so
	// it needs its own transition or each new line is an instant jump.
	assertStringIncludes(refresh, "transition: height var(--island-duration")
	assertStringIncludes(js, 'el.style.transition = "none"')
	assertStringIncludes(js, "const measured = el.scrollHeight")
	// Focus must not shrink the island back to its narrow width while a question is
	// open, so the focus width rule stays scoped away from `.is-asking`.
	assertStringIncludes(refresh, ".input-area .composer-island:not(.is-asking):focus-within")
	assertStringIncludes(refresh, ".input-area .composer-island.is-asking:focus-within")
	// The island must NOT clip its overflow. The reasoning-effort menu is absolutely
	// positioned above the composer, so `overflow: hidden` here silently cut it off
	// entirely — the button toggled its state and nothing was ever painted. The dock's
	// slot does the clipping the height animation actually needs.
	const composerIslandRule = cssNoComments.match(/\n\.composer-island \{([^}]*)\}/)?.[1] ?? ""
	assertStringIncludes(composerIslandRule, "grid-template-rows")
	assertEquals(/\boverflow[^;]*:\s*hidden/.test(composerIslandRule), false)
	assertStringIncludes(slotRule, "border-radius: 24px 24px 0 0")
	assertStringIncludes(css, ".reasoning-menu")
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
	assertStringIncludes(js, "askStoredAnswer(part, questionId)")
	const inputAreaAt = html.indexOf('<div class="input-area">')
	const islandAt = html.indexOf('class="composer-island"', inputAreaAt)
	const dockAt = html.indexOf('class="ask-user-dock"', inputAreaAt)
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
	assertStringIncludes(html, 'x-show="!isAskResponseMessage(msg)"')
	assertStringIncludes(js, "isAskResponseMessage(message)")
	assertStringIncludes(js, "message?.metadata?.askUserResponse")

	// The answered trace is one quiet inline line, not a second card competing with
	// the conversation: the reply itself is already visible in the next turn.
	assertStringIncludes(html, 'class="ask-user-answered"')
	assertStringIncludes(css, ".ask-user-answered-item")
	assertEquals(css.includes(".ask-user-card.is-answered"), false)
	assertEquals(css.includes(".ask-user-summary-row"), false)
	assertEquals(html.includes('class="ask-user-card is-answered"'), false)

	// Retry resends the last message the user actually composed. An ask-response is
	// stored like a user turn but was never typed, so retrying it would resend the
	// joined answer labels as fresh prose, forked from a turn the reader cannot see.
	assertStringIncludes(js, 'message.role === "user" && !this.isAskResponseMessage(message)')
})
