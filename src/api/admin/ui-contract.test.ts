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
	createUiExtensionHost(options: Record<string, unknown>): {
		sync(extensions: Array<Record<string, unknown>>): Promise<void>
		dispose(): Promise<void>
	}
	normalizeProtocolDefinitions(value: unknown): Array<Record<string, unknown>>
	orderedProtocolTabs(
		definitions: Array<Record<string, unknown>>,
	): Array<Record<string, unknown>>
	issueTabForField(field: string): string
	decoratePlugins(
		plugins: unknown,
		managed: unknown,
	): Array<Record<string, unknown>>
	protocolUiFormFields(protocol: unknown, pluginFields: unknown): Array<Record<string, unknown>>
	sourcePluginFields(protocolTabs: unknown, pluginFields: unknown): Array<Record<string, unknown>>
	protocolUiFrameStyle(protocol: unknown, frameState: unknown): string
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
					createUiExtensionHost,
					normalizeProtocolDefinitions,
					orderedProtocolTabs,
					issueTabForField,
					decoratePlugins,
					protocolUiFormFields,
					sourcePluginFields,
					protocolUiFrameStyle,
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

Deno.test("admin UI protocol selection independently controls emitted compatibility", async () => {
	const { adaptChannel, buildChannelBody, channelDataRequiresApiKey } = await loadAdapters()
	const existing = adaptChannel({
		name: "dual",
		enabled: true,
		priority: 50,
		compat: {
			openai: { baseUrl: "https://openai.example/v1", level: "full" },
			anthropic: { baseUrl: "https://anthropic.example/v1", level: "full" },
		},
	})
	assertEquals(existing.protocols, { openai: true, anthropic: true })

	const anthropicOnly = {
		...existing,
		protocols: { openai: false, anthropic: true },
		apiKey: "secret",
	}
	const body = buildChannelBody(anthropicOnly, [])
	assertEquals(body.compat, {
		anthropic: {
			baseUrl: "https://anthropic.example/v1",
			level: "full",
			models: undefined,
			transport: undefined,
		},
	})
	assertEquals(channelDataRequiresApiKey(anthropicOnly), true)
})

Deno.test("admin UI leaves the compatibility level to the save-time probe", async () => {
	const { buildChannelBody } = await loadAdapters()
	// The protocol switches decide whether a protocol is served at all; the
	// full/partial split is probed, so a new channel must not assert one. The
	// old form guessed it from a "兼容模式" select that duplicated the switches.
	const fresh = buildChannelBody({
		name: "fresh",
		protocols: { openai: true, anthropic: false },
		baseUrl: "https://openai.example/v1",
		apiKey: "sk-test",
		priority: 50,
	}, []) as { compat: Record<string, Record<string, unknown>> }
	assertEquals(Object.keys(fresh.compat), ["openai"])
	assertEquals("level" in fresh.compat.openai, false)
	assertEquals(fresh.compat.openai.baseUrl, "https://openai.example/v1")

	// An existing record keeps whatever level it already carries, so editing an
	// unrelated field never silently re-rates a probed channel.
	const edited = buildChannelBody({
		name: "edited",
		protocols: { openai: true },
		baseUrl: "https://openai.example/v1",
		compat: { openai: { baseUrl: "https://openai.example/v1", level: "partial" } },
		priority: 50,
	}, []) as { compat: Record<string, Record<string, unknown>> }
	assertEquals(edited.compat.openai.level, "partial")
})

Deno.test("admin UI renders protocol choices from the registry payload", async () => {
	const source = await Deno.readTextFile(new URL("../../../ui/index.html", import.meta.url))
	// Tab strip driven from registry via modalProtocolTabs computed property.
	assertEquals(source.includes('x-for="protocol in modalProtocolTabs"'), true)
	// Per-protocol panels also generated from the registry.
	assertEquals(source.includes("channel-protocol-panel"), true)
	// No hard-coded per-protocol checkboxes.
	assertEquals(source.includes('x-model="modal.data.protocols.openai"'), false)
	assertEquals(source.includes('x-model="modal.data.protocols.anthropic"'), false)
})

Deno.test("admin UI accepts a same-origin protocol config UI href and rejects the rest", async () => {
	const { normalizeProtocolDefinitions } = await loadAdapters()
	const [ok] = normalizeProtocolDefinitions([
		{ key: "p", name: "P", ui: { href: "/api/admin/plugins/p/assets/x.html", title: "设置" } },
	])
	assertEquals(ok.ui, { href: "/api/admin/plugins/p/assets/x.html", title: "设置" })

	// Protocol-relative and off-origin hrefs must not become embeddable frames.
	const [offOrigin] = normalizeProtocolDefinitions([
		{ key: "p", name: "P", ui: { href: "//evil.example/x.html" } },
	])
	assertEquals(offOrigin.ui, undefined)
	const [relative] = normalizeProtocolDefinitions([
		{ key: "p", name: "P", ui: { href: "assets/x.html" } },
	])
	assertEquals(relative.ui, undefined)
	// A missing title is optional and simply omitted.
	const [noTitle] = normalizeProtocolDefinitions([
		{ key: "p", name: "P", ui: { href: "/ok.html" } },
	])
	assertEquals(noTitle.ui, { href: "/ok.html" })
})

Deno.test("admin UI orders protocol tabs built-ins first, then plugins by name", async () => {
	const { orderedProtocolTabs } = await loadAdapters()
	const ordered = orderedProtocolTabs([
		{ key: "zeta", name: "Zeta" },
		{ key: "anthropic", name: "Anthropic" },
		{ key: "acme", name: "Acme" },
		{ key: "openai", name: "OpenAI" },
	])
	assertEquals(ordered.map((protocol) => protocol.key), ["openai", "anthropic", "acme", "zeta"])
})

Deno.test("admin UI maps a validation field to the tab that owns it", async () => {
	const { issueTabForField } = await loadAdapters()
	assertEquals(issueTabForField("name"), "source")
	assertEquals(issueTabForField("priority"), "source")
	assertEquals(issueTabForField("protocols"), "protocol:openai")
	assertEquals(issueTabForField("baseUrl"), "protocol:openai")
	assertEquals(issueTabForField("baseUrlClaude"), "protocol:anthropic")
	assertEquals(issueTabForField("baseUrls.chathub"), "protocol:chathub")
})

Deno.test("admin UI separates bundled plugins from managed ones", async () => {
	const { decoratePlugins } = await loadAdapters()
	const [bundled, enabled, disabled] = decoratePlugins([
		{ id: "builtin", name: "Built In", capabilities: { balance: true, checkin: true } },
		{ id: "kept", name: "Kept", capabilities: {} },
		{ id: "off", name: "Off", capabilities: {} },
	], [
		{ id: "kept", enabled: true, installedAt: "2026-01-01T00:00:00Z" },
		{ id: "off", enabled: false, lastError: "boom" },
	])

	// No lifecycle record means the package ships with the build: always on,
	// and it must not be offered an enable/disable control.
	assertEquals(bundled.managed, false)
	assertEquals(bundled.enabled, true)
	assertEquals(bundled.lastError, "")
	assertEquals(bundled.capabilityLabels, ["余额查询", "自动签到"])

	assertEquals(enabled.managed, true)
	assertEquals(enabled.enabled, true)
	assertEquals(enabled.installedAt, "2026-01-01T00:00:00Z")
	assertEquals(enabled.capabilityLabels, [])

	// A disabled package stays listed, and a failed restore is surfaced.
	assertEquals(disabled.managed, true)
	assertEquals(disabled.enabled, false)
	assertEquals(disabled.lastError, "boom")
})

Deno.test("admin UI plugin decoration tolerates missing payloads", async () => {
	const { decoratePlugins } = await loadAdapters()
	assertEquals(decoratePlugins(undefined, undefined), [])
	assertEquals(decoratePlugins(null, null), [])
	const [only] = decoratePlugins([{ id: "solo" }], undefined)
	assertEquals(only.managed, false)
	assertEquals(only.capabilityLabels, [])
})

Deno.test("admin UI keeps an unregistered managed plugin visible", async () => {
	const { decoratePlugins } = await loadAdapters()
	// Disabling unregisters the package, so the active list omits it entirely.
	// The card must still render from the lifecycle record, or the admin loses
	// the only control that can re-enable or uninstall the package.
	const cards = decoratePlugins([
		{ id: "active", name: "Active", capabilities: {} },
	], [
		{ id: "active", enabled: true, installedAt: "2026-01-01T00:00:00Z" },
		{
			id: "stopped",
			enabled: false,
			installedAt: "2026-01-02T00:00:00Z",
			lastError: "restore failed",
		},
	])
	assertEquals(cards.length, 2)
	const stopped = cards.find((plugin) => plugin.id === "stopped")
	assertEquals(stopped?.managed, true)
	assertEquals(stopped?.enabled, false)
	assertEquals(stopped?.lastError, "restore failed")
	assertEquals(stopped?.installedAt, "2026-01-02T00:00:00Z")
	assertEquals(stopped?.roles, [])
})

Deno.test("admin UI form-mode protocol owns its declared plugin fields", async () => {
	const { protocolUiFormFields, sourcePluginFields } = await loadAdapters()
	const fields = [
		{ key: "oid", label: "OID", type: "text" },
		{ key: "endpoint", label: "Endpoint", type: "text" },
		{ key: "scenario", label: "Scenario", type: "text" },
	]
	const form = { ui: { mode: "form", fields: ["scenario", "endpoint"] } }
	const iframe = { ui: { href: "/x", mode: "iframe" } }

	// Declared order wins, unknown keys drop, non-form protocols render nothing.
	assertEquals(
		protocolUiFormFields(form, fields).map((field) => field.key),
		["scenario", "endpoint"],
	)
	assertEquals(protocolUiFormFields(iframe, fields), [])
	assertEquals(
		protocolUiFormFields({ ui: { mode: "form" } }, fields).map((field) => field.key),
		["oid", "endpoint", "scenario"],
	)

	// The source tab hides the fields a form-mode tab owns.
	assertEquals(
		sourcePluginFields([form], fields).map((field) => field.key),
		["oid"],
	)
	assertEquals(
		sourcePluginFields([iframe], fields).map((field) => field.key),
		["oid", "endpoint", "scenario"],
	)
	assertEquals(sourcePluginFields([], fields), fields)
})

Deno.test("admin UI sizes a protocol iframe from the manifest and live state", async () => {
	const { protocolUiFrameStyle } = await loadAdapters()
	const protocol = { ui: { href: "/x", height: 480, width: 640 } }
	assertEquals(
		protocolUiFrameStyle(protocol, undefined),
		"height:480px;width:640px;max-width:100%",
	)
	// Resize messages override the manifest height; width stays manifest-fixed.
	assertEquals(
		protocolUiFrameStyle(protocol, { height: 900 }),
		"height:900px;width:640px;max-width:100%",
	)
	// No width: the frame spans the form column and only the height applies.
	assertEquals(protocolUiFrameStyle({ ui: { href: "/x" } }, { height: 520 }), "height:520px")
	assertEquals(protocolUiFrameStyle({ ui: { href: "/x" } }, undefined), "height:360px")
	// Nonsense widths clamp instead of breaking the layout.
	assertEquals(
		protocolUiFrameStyle({ ui: { href: "/x", width: 10 } }, undefined),
		"height:360px;width:240px;max-width:100%",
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
		/:disabled="(?![^"]*Boolean\()[^"]*(?:channelActionLoading|checkinLoading|memoryActionLoading|pluginActionLoading)\[/
			.test(
				html,
			),
		false,
	)
	assertEquals(html.includes(':disabled="Boolean(channelActionLoading[ch.id])"'), true)
	assertEquals(html.includes(':disabled="Boolean(checkinLoading[ch.id])"'), true)
	assertEquals(html.includes(':disabled="Boolean(pluginActionLoading[plugin.id])"'), true)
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
	assertEquals(chatHtml.includes("image-model-select"), false)
	assertEquals(chatHtml.includes("setMode('image')"), false)
	assertEquals(chatJs.includes("imageModelList"), false)
	assertEquals(chatJs.includes("imageModel: this.imageModel"), false)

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

Deno.test("admin UI exposes discovered plugin extensions", async () => {
	const [html, source] = await Promise.all([
		Deno.readTextFile(new URL("../../../ui/index.html", import.meta.url)),
		Deno.readTextFile(new URL("../../../ui/app.js", import.meta.url)),
	])
	assertEquals(source.includes('{ id: "plugins", label: "插件", icon: "blocks" }'), true)
	assertEquals(source.includes("businessCapabilities: []"), true)
	assertEquals(source.includes("_pd.businessCapabilities ?? []"), true)
	assertEquals(html.includes("page === 'plugins'"), true)
	assertEquals(html.includes('aria-label="已注册的业务扩展能力"'), true)
	assertEquals(html.includes("capability.role"), true)
})

Deno.test("admin UI extensions initialize independently and destroy cleanly", async () => {
	const { createUiExtensionHost } = await loadAdapters()
	const events: string[] = []
	const failures: string[] = []
	const host = createUiExtensionHost({
		load: async (href: string) => {
			if (href === "/broken.js") throw new Error("broken module")
			return {
				init: ({ extension }: { extension: { id: string } }) => {
					events.push(`init:${extension.id}`)
					return () => events.push(`destroy:${extension.id}`)
				},
			}
		},
		onError: (extension: { id: string }, phase: string) =>
			failures.push(`${phase}:${extension.id}`),
	})

	await host.sync([
		{ id: "healthy", href: "/healthy.js" },
		{ id: "broken", href: "/broken.js" },
	])
	assertEquals(events, ["init:healthy"])
	assertEquals(failures, ["init:broken"])

	await host.dispose()
	assertEquals(events, ["init:healthy", "destroy:healthy"])
})

Deno.test("admin UI extension sync replaces changed entries and removes stale ones", async () => {
	const { createUiExtensionHost } = await loadAdapters()
	const events: string[] = []
	const host = createUiExtensionHost({
		load: async (href: string) => ({
			init: ({ extension }: { extension: { id: string } }) => {
				events.push(`init:${extension.id}:${href}`)
				return { destroy: () => events.push(`destroy:${extension.id}:${href}`) }
			},
		}),
	})

	await host.sync([{ id: "diagnostics", href: "/v1.js" }])
	await host.sync([{ id: "diagnostics", href: "/v2.js" }])
	await host.sync([])
	assertEquals(events, [
		"init:diagnostics:/v1.js",
		"destroy:diagnostics:/v1.js",
		"init:diagnostics:/v2.js",
		"destroy:diagnostics:/v2.js",
	])
})

Deno.test("admin UI binds channels to outbound proxies without leaking pool secrets", async () => {
	const { adaptChannel, buildChannelBody, flattenSettings, buildSettingsBody } =
		await loadAdapters()
	const channel = adaptChannel({
		id: "c-proxy",
		name: "Proxied",
		enabled: true,
		priority: 50,
		proxyId: "px-1",
		compat: { openai: { baseUrl: "https://example.com", level: "full" } },
	})
	assertEquals(channel.proxyId, "px-1")
	assertEquals(buildChannelBody(channel, []).proxyId, "px-1")
	assertEquals(buildChannelBody({ ...channel, proxyId: "" }, []).proxyId, "")

	const form = flattenSettings({
		proxyPool: [{ id: "px-1", url: "http://proxy", password: "••••••••" }],
	})
	assertEquals(Object.hasOwn(form, "proxyPool"), false)
	assertEquals(Object.hasOwn(buildSettingsBody(form), "proxyPool"), false)

	const [html, js] = await Promise.all([
		Deno.readTextFile(new URL("../../../ui/index.html", import.meta.url)),
		Deno.readTextFile(new URL("../../../ui/app.js", import.meta.url)),
	])
	assertEquals(html.includes('id="channel-proxy"'), true)
	assertEquals(html.includes("代理池"), true)
	assertEquals(js.includes('api("/proxy-pool")'), true)
	assertEquals(js.includes("hasPassword: item.hasPassword === true"), true)
})
