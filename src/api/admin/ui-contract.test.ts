import { assertEquals } from "@std/assert"

interface AdminUiAdapters {
	adaptChannel(channel: Record<string, unknown>): Record<string, unknown>
	adaptHealth(
		health: Record<string, unknown> | undefined,
		cooldownMs?: number,
	): Record<string, unknown>
	adaptCheckinResult(response: Record<string, unknown>): { success: boolean; message: string }
	formatBalanceInfo(balance: Record<string, unknown>): string
	channelDataRequiresApiKey(channel: Record<string, unknown>): boolean
	flattenSettings(settings: Record<string, unknown>): Record<string, unknown>
	buildSettingsBody(settings: Record<string, unknown>): Record<string, unknown>
	buildChannelBody(
		data: Record<string, unknown>,
		mappingRows: Array<{ source: string; target: string }>,
	): Record<string, unknown>
	runIndependentLoads(
		loads: Array<{ label: string; run: () => Promise<unknown> }>,
	): Promise<Array<{ label: string; error: unknown }>>
}

async function loadAdapters(): Promise<AdminUiAdapters> {
	const source = await Deno.readTextFile(new URL("../../../ui/app.js", import.meta.url))
	const load = new Function(`
		const formatCooldownDuration = (value) => Number(value) === 0 ? "0" : ""
		const mappingRowsToObject = (rows) => Object.fromEntries(
			rows.filter((row) => row.source && row.target).map((row) => [row.source, row.target]),
		)
		${source}
			return {
				adaptChannel,
				adaptHealth,
				adaptCheckinResult,
					formatBalanceInfo,
					channelDataRequiresApiKey,
				flattenSettings,
					buildSettingsBody,
					buildChannelBody,
					runIndependentLoads,
				}
	`)
	return load() as AdminUiAdapters
}

Deno.test("admin UI preserves masked channel keys and sends trimmed notes", async () => {
	const { adaptChannel, buildChannelBody } = await loadAdapters()
	const channel = adaptChannel({
		id: "c1",
		name: "Example",
		notes: "existing note",
		enabled: true,
		priority: 50,
		hasApiKey: true,
		apiKeyMasked: "masked-secret",
		compat: { openai: { baseUrl: "https://example.com", models: ["m"] } },
	})

	assertEquals(channel.apiKey, "masked-secret")
	assertEquals(channel.notes, "existing note")

	const body = buildChannelBody({ ...channel, notes: "  updated note  " }, [])
	assertEquals(body.apiKey, "masked-secret")
	assertEquals(body.notes, "updated note")

	const cleared = buildChannelBody({
		...channel,
		notes: "  ",
		cooldownDuration: "",
		pluginId: "",
		pluginExtra: {},
	}, [])
	assertEquals(cleared.notes, "")
	assertEquals(cleared.cooldownMs, null)
	assertEquals(cleared.pluginId, "")
	assertEquals(cleared.pluginExtra, {})
})

Deno.test("admin UI preserves a zero cooldown and exposes the redemption action", async () => {
	const { adaptChannel, adaptHealth, buildChannelBody } = await loadAdapters()
	const channel = adaptChannel({
		id: "zero-cooldown",
		name: "Zero cooldown",
		enabled: true,
		priority: 1,
		cooldownMs: 0,
		compat: { openai: { baseUrl: "https://example.com", models: ["m"] } },
	})
	assertEquals(channel.cooldownDuration, "0")
	assertEquals(buildChannelBody(channel, []).cooldownMs, 0)
	assertEquals(
		adaptHealth({
			status: "cooldown",
			consecutiveFailures: 8,
			cooldownUntil: 123,
		}, 0),
		{
			status: "available",
			rawStatus: "cooldown",
			statusLabel: "可用 · 无限重试",
			cooldownUntil: 0,
			lastCheckinAt: null,
			rateLimit: undefined,
		},
	)
	assertEquals(
		adaptHealth({ status: "dead", consecutiveFailures: 2 }, 0),
		{
			status: "dead",
			rawStatus: "dead",
			statusLabel: "凭据异常 · 可赎回",
			cooldownUntil: 0,
			lastCheckinAt: null,
			rateLimit: undefined,
		},
	)

	const source = await Deno.readTextFile(new URL("../../../ui/index.html", import.meta.url))
	assertEquals(source.includes("赎回冷却账号"), true)
	assertEquals(source.includes("redeemChannel(ch.id)"), true)
	assertEquals(source.match(/redeemChannel\(ch\.id\)/g)?.length, 3)
})

Deno.test("admin UI preserves hidden protocol transport configuration", async () => {
	const { adaptChannel, buildChannelBody } = await loadAdapters()
	const transport = {
		style: "azure",
		apiVersion: "2025-04-01-preview",
		streamFormat: "sse-single-line",
		auth: { mode: "api-key" },
	}
	const channel = adaptChannel({
		name: "Azure",
		enabled: true,
		priority: 1,
		apiKeyMasked: "masked-secret",
		compat: {
			openai: {
				baseUrl: "https://resource.openai.azure.com",
				models: ["prod-gpt"],
				transport,
			},
		},
		modelMap: { "gpt-4o": "prod-gpt" },
	})
	const body = buildChannelBody(channel, [{ source: "gpt-4o", target: "prod-gpt" }])
	assertEquals(
		(body.compat as { openai: { transport: unknown } }).openai.transport,
		transport,
	)
})

Deno.test("admin UI permits an empty key only for all-none protocol auth", async () => {
	const { channelDataRequiresApiKey } = await loadAdapters()
	assertEquals(
		channelDataRequiresApiKey({
			type: "openai",
			openaiTransport: { auth: { mode: "none" } },
		}),
		false,
	)
	assertEquals(
		channelDataRequiresApiKey({
			type: "openai+claude",
			openaiTransport: { auth: { mode: "none" } },
			anthropicTransport: { auth: { mode: "x-api-key" } },
		}),
		true,
	)
})

Deno.test("admin UI preserves disabled compat siblings without treating them as active", async () => {
	const { adaptChannel, buildChannelBody, channelDataRequiresApiKey } = await loadAdapters()
	const disabledOpenAI = {
		baseUrl: "https://disabled-openai.example/v1",
		level: "none",
		models: ["legacy-openai"],
		transport: { auth: { mode: "api-key" }, style: "openai" },
	}
	const anthropic = adaptChannel({
		name: "Anthropic only",
		enabled: true,
		priority: 1,
		compat: {
			openai: disabledOpenAI,
			anthropic: {
				baseUrl: "https://anthropic.example/v1",
				level: "full",
				models: ["claude-active"],
				transport: { auth: { mode: "none" } },
			},
		},
	})
	assertEquals(anthropic.type, "claude")
	assertEquals(anthropic.baseUrl, "https://anthropic.example/v1")
	assertEquals(anthropic.manualModels, ["claude-active"])
	assertEquals(channelDataRequiresApiKey(anthropic), false)
	const anthropicBody = buildChannelBody(anthropic, [])
	assertEquals(
		(anthropicBody.compat as { openai: unknown }).openai,
		disabledOpenAI,
	)

	const disabledAnthropic = {
		baseUrl: "https://disabled-anthropic.example/v1",
		level: "none",
		models: ["legacy-anthropic"],
		transport: { auth: { mode: "x-api-key" } },
	}
	const openai = adaptChannel({
		name: "OpenAI only",
		enabled: true,
		priority: 1,
		compat: {
			openai: {
				baseUrl: "https://openai.example/v1",
				level: "full",
				models: ["openai-active"],
				transport: { auth: { mode: "none" } },
			},
			anthropic: disabledAnthropic,
		},
	})
	assertEquals(openai.type, "openai")
	assertEquals(openai.baseUrl, "https://openai.example/v1")
	assertEquals(openai.manualModels, ["openai-active"])
	assertEquals(channelDataRequiresApiKey(openai), false)
	const openaiBody = buildChannelBody(openai, [])
	assertEquals(
		(openaiBody.compat as { anthropic: unknown }).anthropic,
		disabledAnthropic,
	)
})

Deno.test("admin UI formats structured plugin results", async () => {
	const { adaptCheckinResult, formatBalanceInfo } = await loadAdapters()
	assertEquals(
		adaptCheckinResult({ result: { success: false, message: "already checked in" } }),
		{ success: false, message: "already checked in" },
	)
	assertEquals(
		adaptCheckinResult({ result: { success: true, message: "ok", reward: 5 } }),
		{ success: true, message: "ok · 奖励 5" },
	)
	assertEquals(
		formatBalanceInfo({ remaining: 3.5, total: 10, unit: "USD", summary: "$3.50 / $10.00" }),
		"$3.50 / $10.00",
	)
})

Deno.test("admin UI channel state retains the serialized check-in time", async () => {
	const source = await Deno.readTextFile(new URL("../../../ui/app.js", import.meta.url))
	assertEquals(source.includes("ch.lastCheckinAt ?? state.lastCheckinAt"), true)
	assertEquals(source.includes("lastCheckinAt: r.lastCheckinAt"), true)
})

Deno.test("admin UI renders plugin password fields as password controls", async () => {
	const source = await Deno.readTextFile(new URL("../../../ui/index.html", import.meta.url))
	assertEquals(source.includes("f.type === 'password' ? 'password'"), true)
	assertEquals(source.includes("f.secret ? 'password'"), false)
	assertEquals(source.includes("f.type === 'select'"), true)
	assertEquals(source.includes("f.type === 'boolean'"), true)
})

Deno.test("admin UI round-trips scheduler/runtime settings and can disable email", async () => {
	const { flattenSettings, buildSettingsBody } = await loadAdapters()
	const form = flattenSettings({
		email: { enabled: true, host: "smtp.example.com", port: 465, user: "u", pass: "masked" },
		checkinSchedulerEnabled: true,
		checkinHour: 19,
		rateLimitPerMin: 321,
		logMaxMb: 64,
		imageGenerationModel: "image-generator",
	})
	assertEquals(form.checkinCron, "0 19 * * *")
	assertEquals(form.proxyRateLimit, 321)
	assertEquals(form.logMaxMb, 64)
	assertEquals(form.imageGenerationModel, "image-generator")

	const enabled = buildSettingsBody(form)
	assertEquals(enabled.checkinSchedulerEnabled, true)
	assertEquals(enabled.checkinHour, 19)
	assertEquals(enabled.rateLimitPerMin, 321)
	assertEquals(enabled.logMaxMb, 64)
	assertEquals(enabled.imageGenerationModel, "image-generator")

	const disabled = buildSettingsBody({
		...form,
		smtpHost: "",
		smtpUser: "",
		checkinCron: "",
	})
	assertEquals(disabled.email, { enabled: false })
	assertEquals(disabled.checkinSchedulerEnabled, false)
})

Deno.test("admin UI leaves per-message web search to the chat composer", async () => {
	const { flattenSettings, buildSettingsBody } = await loadAdapters()
	const settings = flattenSettings({
		webSearchEffective: true,
		webSearchAutomatic: true,
		fetchUrlEnabled: true,
		memoryEnabled: false,
	})
	assertEquals(Object.hasOwn(settings, "webSearchEnabled"), false)
	assertEquals(Object.hasOwn(settings, "webSearchAutomatic"), false)
	assertEquals(Object.hasOwn(settings, "fetchUrlEnabled"), false)
	const body = buildSettingsBody({ ...settings, memoryEnabled: true })
	assertEquals(Object.hasOwn(body, "webSearchEnabled"), false)
	assertEquals(Object.hasOwn(body, "fetchUrlEnabled"), false)
	assertEquals(body.memoryEnabled, true)

	const html = await Deno.readTextFile(new URL("../../../ui/index.html", import.meta.url))
	assertEquals(html.includes('id="settings-web-search-enabled"'), false)
	assertEquals(html.includes('id="settings-fetch-url-enabled"'), false)
	assertEquals(html.includes('id="settings-memory-enabled"'), true)
	assertEquals(html.includes("网页搜索由聊天页按每条消息开启"), true)
})

Deno.test("the scraped-search cookie stays out of the settings form", async () => {
	const { flattenSettings, buildSettingsBody } = await loadAdapters()
	// What the server actually sends: a mask plus a presence flag, never the value.
	const settings = flattenSettings({
		searchCookie: "••••••••",
		searchCookieConfigured: true,
		memoryEnabled: false,
	})
	// Both must be stripped. Keeping the mask on the form would make an ordinary
	// save post it back as though it were the cookie, and the flag is server-derived
	// state that belongs on the component rather than in the edited record.
	assertEquals(Object.hasOwn(settings, "searchCookie"), false)
	assertEquals(Object.hasOwn(settings, "searchCookieConfigured"), false)
	const body = buildSettingsBody(settings)
	assertEquals(Object.hasOwn(body, "searchCookie"), false)

	const [html, js] = await Promise.all([
		Deno.readTextFile(new URL("../../../ui/index.html", import.meta.url)),
		Deno.readTextFile(new URL("../../../ui/app.js", import.meta.url)),
	])
	// Set through its own action rather than as a text field on the form.
	assertEquals(html.includes('id="settings-search-cookie-init"'), true)
	assertEquals(html.includes('id="search-cookie-input"'), true)
	assertEquals(js.includes("/settings/search-cookie"), true)
	// The console must never claim this improves result quality: it removes a floor.
	assertEquals(html.includes("不会</strong>提升排序质量"), true)
})

Deno.test("the public base URL round-trips through the settings form unmasked", async () => {
	const { flattenSettings, buildSettingsBody } = await loadAdapters()
	// Unlike the cookie, this is not a secret and the server sends it in full, so it
	// belongs on the form as an ordinary editable field.
	const settings = flattenSettings({ publicBaseUrl: "https://gw.example.com" })
	assertEquals(settings.publicBaseUrl, "https://gw.example.com")
	assertEquals(buildSettingsBody(settings).publicBaseUrl, "https://gw.example.com")

	// Absent on the wire must become an empty field rather than `undefined`, or the
	// input binds to nothing and the first keystroke is lost.
	assertEquals(flattenSettings({}).publicBaseUrl, "")
	// The empty string is how the operator switches the feature back off, so it has
	// to survive the round trip rather than being dropped as falsy.
	assertEquals(buildSettingsBody(flattenSettings({ publicBaseUrl: "" })).publicBaseUrl, "")
	// Trimmed on the way out: a pasted URL routinely carries whitespace, and the
	// server rejects what it cannot parse.
	assertEquals(
		buildSettingsBody(flattenSettings({ publicBaseUrl: "  https://gw.example.com  " }))
			.publicBaseUrl,
		"https://gw.example.com",
	)

	const html = await Deno.readTextFile(new URL("../../../ui/index.html", import.meta.url))
	assertEquals(html.includes('id="settings-public-base-url"'), true)
	// The console must not overstate what this does: the gateway cannot verify from
	// the inside that the name resolves to it, so the copy has to say so.
	assertEquals(html.includes("这只是运维声明"), true)
})

Deno.test("chat retention defaults to never and says what it deletes", async () => {
	const { flattenSettings, buildSettingsBody } = await loadAdapters()
	// Absent must become 0, not a fallback day count: any positive default here
	// would arm the one pass that deletes what the operator wrote.
	assertEquals(flattenSettings({}).chatRetentionDays, 0)
	assertEquals(buildSettingsBody(flattenSettings({})).chatRetentionDays, 0)
	assertEquals(
		buildSettingsBody(flattenSettings({ chatRetentionDays: 90 })).chatRetentionDays,
		90,
	)

	const html = await Deno.readTextFile(new URL("../../../ui/index.html", import.meta.url))
	assertEquals(html.includes('id="settings-chat-retention-days"'), true)
	// This is the only setting that removes authored content, so the console has to
	// say so plainly rather than reading like the other retention windows.
	assertEquals(html.includes("唯一会自动删除你自己写的内容的设置"), true)
})

Deno.test("admin UI lists and manages durable memory with complete states", async () => {
	const [html, js, css] = await Promise.all([
		Deno.readTextFile(new URL("../../../ui/index.html", import.meta.url)),
		Deno.readTextFile(new URL("../../../ui/app.js", import.meta.url)),
		Deno.readTextFile(new URL("../../../ui/style.css", import.meta.url)),
	])
	assertEquals(html.includes('aria-labelledby="memory-list-title"'), true)
	assertEquals(html.includes('x-for="note in memoryNotes"'), true)
	assertEquals(html.includes("memoryLoading && memoryNotes.length === 0"), true)
	assertEquals(html.includes("!hasLoadError('memory') && memoryNotes.length === 0"), true)
	assertEquals(html.includes('@click="deleteMemory(note)"'), true)
	assertEquals(html.includes('@click="clearMemory()"'), true)
	assertEquals(js.includes('api("/memory")'), true)
	assertEquals(js.includes("encodeURIComponent(note.id)"), true)
	assertEquals(js.includes('method: "DELETE"'), true)
	assertEquals(js.includes("确认删除 1 条长期记忆"), true)
	assertEquals(js.includes("note.content"), false)
	assertEquals(js.includes("result.deleted === true"), true)
	assertEquals(js.includes("Number.isFinite(result.deleted)"), true)
	assertEquals(js.includes("这些记忆将不再影响后续所有对话"), true)
	assertEquals(js.includes('setLoadError("memory"'), true)
	assertEquals(js.includes("memoryTimestamp(note)"), true)
	assertEquals(css.includes(".memory-list li"), true)
	assertEquals(css.includes("@keyframes memory-loading"), true)
	assertEquals(css.includes("@media (prefers-reduced-motion: reduce)"), true)
})

Deno.test("admin UI keyed action buttons start enabled", async () => {
	const html = await Deno.readTextFile(new URL("../../../ui/index.html", import.meta.url))

	// Alpine's boolean-attribute binding treats an undefined keyed lookup as a
	// present `disabled` attribute. These maps intentionally start empty, so every
	// lookup must be coerced to false until that row actually begins an action.
	assertEquals(
		/:disabled="(?![^"]*Boolean\()[^"]*(?:channelActionLoading|checkinLoading|memoryActionLoading)\[/
			.test(
				html,
			),
		false,
	)
	assertEquals(html.includes(':disabled="Boolean(channelActionLoading[ch.id])"'), true)
	assertEquals(html.includes(':disabled="Boolean(checkinLoading[ch.id])"'), true)
	assertEquals(
		html.includes(':disabled="Boolean(memoryClearing || memoryActionLoading[note.id])"'),
		true,
	)
})

Deno.test("admin UI owns image generation while chat exposes only conversational models", async () => {
	const [adminHtml, chatHtml, chatJs, css] = await Promise.all([
		Deno.readTextFile(new URL("../../../ui/index.html", import.meta.url)),
		Deno.readTextFile(new URL("../../../ui/chat.html", import.meta.url)),
		Deno.readTextFile(new URL("../../../ui/chat.js", import.meta.url)),
		Deno.readTextFile(new URL("../../../ui/style.css", import.meta.url)),
	])
	assertEquals(adminHtml.includes('id="settings-image-generation-model"'), true)
	assertEquals(adminHtml.includes("默认图片模型（可选）"), true)
	assertEquals(adminHtml.includes('type="search"'), true)
	assertEquals(adminHtml.includes('list="settings-image-generation-model-options"'), true)
	assertEquals(adminHtml.includes('value="">自动选择</option>'), true)
	assertEquals(adminHtml.includes('x-for="model in imageModelCandidates"'), true)
	assertEquals(adminHtml.includes('placeholder="自动选择（留空）"'), true)
	assertEquals(adminHtml.includes("可搜索后端能力目录中的候选"), true)
	assertEquals(adminHtml.includes("未验证的自定义值保存前会要求确认"), true)
	assertEquals(adminHtml.includes("运行时不可用仍会自动回退"), true)
	assertEquals(adminHtml.includes("聊天页不能指定图片模型"), true)
	assertEquals(adminHtml.includes("聊天页始终选择文本模型"), false)
	assertEquals(chatHtml.includes("image-model-select"), false)
	assertEquals(chatHtml.includes("setMode('image')"), false)
	assertEquals(chatJs.includes("imageModelList"), false)
	assertEquals(chatJs.includes("imageModel: this.imageModel"), false)
	assertEquals(chatHtml.includes('class="topbar-model-select"'), false)
	assertEquals(chatHtml.includes('role="combobox"'), true)
	assertEquals(chatHtml.includes('role="listbox"'), true)
	assertEquals(chatHtml.includes('role="option"'), true)
	assertEquals(chatHtml.includes('aria-controls="topbar-model-listbox"'), true)
	assertEquals(chatHtml.includes(':aria-expanded="modelPickerOpen'), true)
	assertEquals(chatHtml.includes(':aria-activedescendant="modelPickerOpen'), true)
	assertEquals(chatHtml.includes(':aria-selected="m.id === model'), true)
	assertEquals(chatHtml.includes('@click.outside="closeModelPicker()"'), true)
	assertEquals(chatHtml.includes('class="settings-label">模型'), false)
	assertEquals(chatJs.includes('case "ArrowDown"'), true)
	assertEquals(chatJs.includes('case "ArrowUp"'), true)
	assertEquals(chatJs.includes('case "Home"'), true)
	assertEquals(chatJs.includes('case "End"'), true)
	assertEquals(chatJs.includes('case "Enter"'), true)
	assertEquals(chatJs.includes('case "Escape"'), true)
	assertEquals(chatJs.includes('case "Tab"'), true)

	// Channel forms must fit their overlay instead of inheriting the narrow
	// generic modal width or allowing grid children to force horizontal overflow.
	assertEquals(css.includes("width: min(960px, calc(100vw - 48px))"), true)
	assertEquals(css.includes(".channel-modal > *"), true)
	// Matched without pinning indentation: the property under test is that the
	// narrow-viewport override exists, not how deeply the rule happens to be
	// indented, and an exact-whitespace match broke on a reformat that changed
	// nothing about the stylesheet's behaviour.
	assertEquals(
		/\.modal-overlay \.channel-modal\s*\{\s*width:\s*100%;/.test(css),
		true,
	)
})

Deno.test("chat markdown renderer supports the marked v12 callback shape", async () => {
	const source = await Deno.readTextFile(new URL("../../../ui/chat.js", import.meta.url))
	assertEquals(source.includes("renderer.code = (codeOrToken, legacyLang)"), true)
	assertEquals(source.includes("{ text: codeOrToken, lang: legacyLang }"), true)
	assertEquals(source.includes("renderer.codespan = (codeOrToken)"), true)
})

Deno.test("admin UI initial loads are isolated from sibling failures", async () => {
	const { runIndependentLoads } = await loadAdapters()
	const completed: string[] = []
	const failures = await runIndependentLoads([
		{ label: "渠道", run: () => Promise.reject(new Error("unavailable")) },
		{
			label: "设置",
			run: () => {
				completed.push("设置")
				return Promise.resolve()
			},
		},
	])

	assertEquals(completed, ["设置"])
	assertEquals(failures.map((failure) => failure.label), ["渠道"])
})

Deno.test("admin UI recovers cleanly when Alpine cannot take ownership", async () => {
	const [html, app, boot, css] = await Promise.all([
		Deno.readTextFile(new URL("../../../ui/index.html", import.meta.url)),
		Deno.readTextFile(new URL("../../../ui/app.js", import.meta.url)),
		Deno.readTextFile(new URL("../../../ui/admin-boot.js", import.meta.url)),
		Deno.readTextFile(new URL("../../../ui/style.css", import.meta.url)),
	])

	assertEquals(html.includes('class="admin-runtime-gate"'), true)
	assertEquals(html.includes('class="admin-runtime-failure" role="alert"'), true)
	assertEquals(html.includes("<noscript>"), true)
	assertEquals(html.includes('x-init="init()"'), false)
	assertEquals(html.indexOf("/ui/admin-boot.js") < html.indexOf("https://"), true)
	for (const runtime of ["lucide@0.468.0", "chart.js@4.4.3"]) {
		const at = html.indexOf(runtime)
		const tag = html.slice(html.lastIndexOf("<script", at), html.indexOf(">", at) + 1)
		assertEquals(tag.includes("async"), true)
		assertEquals(tag.includes("defer"), false)
	}
	assertEquals(boot.includes('root.classList.add("admin-runtime-failed")'), true)
	assertEquals(boot.includes('root.dataset.adminRuntime === "ready"'), true)
	assertEquals(boot.includes("globalThis.setTimeout"), true)
	assertEquals(boot.includes("8000"), true)
	assertEquals(boot.includes('"pagehide"'), true)

	const init = app.slice(app.indexOf("async init()"), app.indexOf("\n\t\tdestroy()"))
	const readyAt = init.indexOf('dataset.adminRuntime = "ready"')
	const firstLoadAt = init.indexOf("await runIndependentLoads")
	assertEquals(readyAt >= 0, true)
	assertEquals(firstLoadAt >= 0, true)
	assertEquals(readyAt < firstLoadAt, true)
	assertEquals(init.includes('classList.remove("admin-runtime-failed")'), true)

	assertEquals(
		/html:not\(\[data-admin-runtime="ready"\]\)[\s\S]*body\[x-data="app\(\)"\][\s\S]*visibility:\s*hidden/
			.test(
				css,
			),
		true,
	)
	assertEquals(css.includes('[data-admin-runtime="ready"] .admin-runtime-gate'), true)
	assertEquals(css.includes(".admin-runtime-failed .admin-runtime-loading"), true)
	assertEquals(css.includes(".admin-runtime-failed .admin-runtime-failure"), true)
})

Deno.test("chat UI starts its recovery timer before CDN dependencies", async () => {
	const [html, boot, css, chat] = await Promise.all([
		Deno.readTextFile(new URL("../../../ui/chat.html", import.meta.url)),
		Deno.readTextFile(new URL("../../../ui/chat-boot.js", import.meta.url)),
		Deno.readTextFile(new URL("../../../ui/chat.css", import.meta.url)),
		Deno.readTextFile(new URL("../../../ui/chat.js", import.meta.url)),
	])

	assertEquals(html.includes('class="runtime-fallback" role="alert"'), true)
	assertEquals(html.includes("<noscript>"), true)
	assertEquals(html.includes('x-init="init()"'), false)
	assertEquals(html.indexOf("/ui/chat-boot.js") < html.indexOf("https://"), true)
	assertEquals(html.indexOf("/ui/chat.css") < html.indexOf("https://"), true)
	assertEquals(/<link\b[^>]*href="https:\/\/[^>]*highlight/i.test(html), false)
	const scripts = ["marked@12", "/ui/utils.js", "/ui/chat.js", "alpinejs@3"]
	let previous = -1
	for (const script of scripts) {
		const at = html.indexOf(script)
		assertEquals(at > previous, true)
		const tag = html.slice(html.lastIndexOf("<script", at), html.indexOf(">", at) + 1)
		assertEquals(tag.includes("defer"), true)
		previous = at
	}
	for (const runtime of ["highlight.min.js", "lucide@0.468.0"]) {
		const at = html.indexOf(runtime)
		const tag = html.slice(html.lastIndexOf("<script", at), html.indexOf(">", at) + 1)
		assertEquals(tag.includes("async"), true)
		assertEquals(tag.includes("defer"), false)
	}
	assertEquals(css.includes(".hljs-comment,"), true)
	assertEquals(boot.includes('root.classList.add("chat-runtime-failed")'), true)
	assertEquals(boot.includes('root.dataset.chatRuntime === "ready"'), true)
	assertEquals(boot.includes("globalThis.setTimeout"), true)
	assertEquals(boot.includes("8000"), true)
	assertEquals(boot.includes('"pagehide"'), true)
	const init = chat.slice(chat.indexOf("async init()"), chat.indexOf("\n\t\tasync loadModels"))
	assertEquals(init.indexOf('dataset.chatRuntime = "ready"') >= 0, true)
	assertEquals(
		init.indexOf('dataset.chatRuntime = "ready"') < init.indexOf("await this.loadModels()"),
		true,
	)
	assertEquals(
		/html:not\(\[data-chat-runtime="ready"\]\)[\s\S]*body\[x-data="chat\(\)"\][\s\S]*visibility:\s*hidden/
			.test(css),
		true,
	)
	assertEquals(css.includes(".chat-runtime-failed .runtime-fallback"), true)
	assertEquals(css.includes(".chat-runtime-failed .loading-overlay"), true)
	assertEquals(chat.includes('globalThis.addEventListener("storage"'), true)
	assertEquals(chat.includes('event.newValue === "light" ? "light" : "dark"'), true)
	assertEquals(chat.includes('getElementById("chat-lucide-runtime")'), true)
})

Deno.test("theme bootstrap and admin controls survive unavailable browser storage", async () => {
	const themeSource = await Deno.readTextFile(new URL("../../../ui/theme.js", import.meta.url))
	const runThemeBootstrap = (getItem: () => string | null) => {
		let applied = ""
		new Function("document", "localStorage", themeSource)(
			{
				documentElement: {
					setAttribute: (_name: string, value: string) => applied = value,
				},
			},
			{ getItem },
		)
		return applied
	}
	assertEquals(runThemeBootstrap(() => "light"), "light")
	assertEquals(runThemeBootstrap(() => "not-a-theme"), "dark")
	assertEquals(
		runThemeBootstrap(() => {
			throw new DOMException("blocked", "SecurityError")
		}),
		"dark",
	)

	const appSource = await Deno.readTextFile(new URL("../../../ui/app.js", import.meta.url))
	type Listener = (event: { key?: string; newValue?: string | null }) => void
	const listeners = new Map<string, Listener[]>()
	const fakeWindow = {
		loadPref: () => null,
		getAdminToken: () => "",
		explainError: () => "",
		addEventListener(type: string, listener: Listener) {
			listeners.set(type, [...(listeners.get(type) ?? []), listener])
		},
		removeEventListener() {},
	}
	const attributes = new Map<string, string>()
	const fakeDocument = {
		hidden: false,
		documentElement: {
			dataset: {} as Record<string, string>,
			classList: { remove() {} },
			setAttribute(name: string, value: string) {
				attributes.set(name, value)
			},
		},
		getElementById() {
			return null
		},
		addEventListener() {},
		removeEventListener() {},
	}
	const blockedStorage = {
		getItem(): string | null {
			throw new DOMException("blocked", "SecurityError")
		},
		setItem(): void {
			throw new DOMException("full", "QuotaExceededError")
		},
		removeItem(): void {
			throw new DOMException("blocked", "SecurityError")
		},
	}
	interface TestAdminApp {
		theme: string
		$nextTick(callback: () => void): void
		renderTrendChart(): void
		registerShortcuts(): void
		startStatsPolling(): void
		loadChannels(): Promise<void>
		loadSettings(): Promise<void>
		loadMemory(): Promise<void>
		loadPlugins(): Promise<void>
		loadRecentRequests(): Promise<void>
		loadStats(): Promise<void>
		init(): Promise<void>
		setTheme(theme: string): void
	}
	const buildApp = new Function(
		"globalThis",
		"document",
		"localStorage",
		"window",
		`${appSource}; return app`,
	)(
		{ location: { host: "localhost" } },
		fakeDocument,
		blockedStorage,
		fakeWindow,
	) as () => TestAdminApp
	const state = buildApp()
	state.$nextTick = (callback) => callback()
	state.renderTrendChart = () => {}
	state.registerShortcuts = () => {}
	state.startStatsPolling = () => {}
	state.loadChannels = () => Promise.resolve()
	state.loadSettings = () => Promise.resolve()
	state.loadMemory = () => Promise.resolve()
	state.loadPlugins = () => Promise.resolve()
	state.loadRecentRequests = () => Promise.resolve()
	state.loadStats = () => Promise.resolve()
	await state.init()
	assertEquals(state.theme, "dark")
	assertEquals(attributes.get("data-theme"), "dark")
	assertEquals(fakeDocument.documentElement.dataset.adminRuntime, "ready")

	// Quota/private-mode write failures must not prevent an in-memory theme change.
	state.setTheme("light")
	assertEquals(state.theme, "light")
	assertEquals(attributes.get("data-theme"), "light")
	state.setTheme("invalid")
	assertEquals(state.theme, "dark")

	// Cross-tab storage events use the same validation as initial page bootstrap.
	const onStorage = listeners.get("storage")?.[0]
	assertEquals(Boolean(onStorage), true)
	onStorage?.({ key: "hm_theme", newValue: "light" })
	assertEquals(state.theme, "light")
	onStorage?.({ key: "hm_theme", newValue: "invalid" })
	assertEquals(state.theme, "dark")

	const chatSource = await Deno.readTextFile(new URL("../../../ui/chat.js", import.meta.url))
	const prefStart = chatSource.indexOf('const CHAT_PREF_PREFIX = "hm_"')
	const prefEnd = chatSource.indexOf("// ── Small Utilities", prefStart)
	assertEquals(prefStart >= 0 && prefEnd > prefStart, true)
	const chatPrefs = new Function(
		"localStorage",
		`${chatSource.slice(prefStart, prefEnd)}; return { readPref, writePref, removePref }`,
	)(blockedStorage) as {
		readPref(name: string, fallback: string): string
		writePref(name: string, value: string): void
		removePref(name: string): void
	}
	assertEquals(chatPrefs.readPref("hm_theme", "dark"), "dark")
	chatPrefs.writePref("hm_theme", "light")
	chatPrefs.removePref("hm_theme")
})

Deno.test("chat UI distinguishes upstream shape failures from gateway timeouts", async () => {
	const source = await Deno.readTextFile(new URL("../../../ui/chat.js", import.meta.url))
	const start = source.indexOf("function httpErrorText(")
	const end = source.indexOf("\n}\n", start)
	assertEquals(start >= 0 && end > start, true)
	const httpErrorText = new Function(`${source.slice(start, end + 2)}; return httpErrorText`)() as (
		status: number,
		detail?: string,
		retryAfter?: string | null,
	) => string
	assertEquals(
		httpErrorText(502, "upstream returned an incompatible response"),
		"上游返回了无法识别的结果：请检查渠道协议、模型与端点配置",
	)
	assertEquals(httpErrorText(502), "上游无响应：网关超时，请稍后重试")
})

Deno.test("chat markdown rendering keeps code readable without Highlight.js", async () => {
	const source = await Deno.readTextFile(new URL("../../../ui/chat.js", import.meta.url))
	assertEquals(source.includes("const highlighter = globalThis.hljs"), true)
	assertEquals(source.includes("highlighter?.getLanguage"), true)
	assertEquals(source.includes("highlighter.highlight(text, { language }).value"), true)
})

Deno.test("channel save keeps probe failures visible and only retries an acknowledged override", async () => {
	const source = await Deno.readTextFile(new URL("../../../ui/app.js", import.meta.url))
	const markup = await Deno.readTextFile(new URL("../../../ui/index.html", import.meta.url))
	assertEquals(source.includes('override?.token !== "probe_failure"'), true)
	assertEquals(source.includes("if (!accepted) return"), true)
	assertEquals(source.includes("body: { ...body, probeFailureOverride: true }"), true)
	assertEquals(source.includes('error.reasons.join("\\n• ")'), true)
	assertEquals(source.includes("`端点探测失败：\\n• ${reasons}${guidance}`"), true)
	assertEquals(markup.includes('x-show="modal.probeFailureMessage"'), true)
	assertEquals(markup.includes('x-text="modal.probeFailureMessage"'), true)
	assertEquals(markup.includes('role="alert"'), true)
})

Deno.test("channel save explains structured validation codes with actionable guidance", async () => {
	const source = await Deno.readTextFile(new URL("../../../ui/app.js", import.meta.url))
	assertEquals(source.includes('case "auth_rejected"'), true)
	assertEquals(source.includes("核对 API 密钥"), true)
	assertEquals(source.includes('case "quota_exhausted"'), true)
	assertEquals(source.includes("账户余额、配额或限额"), true)
	assertEquals(source.includes('case "no_inference_endpoint"'), true)
	assertEquals(source.includes("指定 onlyEndpoint"), true)
	assertEquals(source.includes('case "not_enumerable"'), true)
	assertEquals(source.includes("手动填写模型"), true)
	assertEquals(source.includes("channelValidationHints(validation?.details)"), true)
})
