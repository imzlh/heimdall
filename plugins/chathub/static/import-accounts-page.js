/**
 * ChatHub account import — dialog logic.
 *
 * Loaded as a module by the extension shell (import-accounts.js), which
 * injects the markup from import-accounts.html into a native <dialog> and
 * hands the root element here. Runs inside the console document itself: no
 * iframe, no postMessage — the theme is the dashboard's, the admin credential
 * comes from window.getAdminToken, and closing is host.close().
 *
 * Data source is a two-way toggle: paste JSON or pick the M365
 * accounts.json file — mutually exclusive panels fed into the same parser.
 * All dynamic data reaches the DOM through textContent/value.
 */

const ENCRYPTED_PREFIX = "enc:v1:"
const DEFAULT_MODELS = "claude-sonnet-reasoning,gpt-5.6-reasoning,gpt-5.5-reasoning"
/** ChatHub channels always serve through Microsoft's substrate origin. */
const CHATHUB_BASE_URL = "https://substrate.office.com"
const BAD_M365_STATUS = new Set(["expired", "cooldown", "unhealthy"])

// The M365 project encrypts tokens at rest as enc:v1: + base64(AES-256-GCM),
// keyed by HMAC-SHA256(pepper, $M365_MASTER_KEY). Deployments that never set
// that variable used the project's built-in fallback key — the common case for
// a locally-run accounts.json — which we can decrypt here. Rows encrypted with
// a custom key stay unusable and are reported as such.
const M365_PEPPER = "m365-copilot2api-pepper-v1"
const M365_FALLBACK_MASTER_KEY = "m365-copilot2api-fallback-pepper-v1-TODO-DPAPI-keyring"

let m365MasterKeyPromise = null
function m365MasterKey() {
	m365MasterKeyPromise ??= (async () => {
		const encoder = new TextEncoder()
		const macKey = await crypto.subtle.importKey(
			"raw",
			encoder.encode(M365_PEPPER),
			{ name: "HMAC", hash: "SHA-256" },
			false,
			["sign"],
		)
		const derived = await crypto.subtle.sign(
			"HMAC",
			macKey,
			encoder.encode(M365_FALLBACK_MASTER_KEY),
		)
		return crypto.subtle.importKey("raw", derived, { name: "AES-GCM" }, false, ["decrypt"])
	})()
	return m365MasterKeyPromise
}

async function decryptEncV1(value) {
	const data = Uint8Array.from(
		atob(value.slice(ENCRYPTED_PREFIX.length)),
		(char) => char.charCodeAt(0),
	)
	const key = await m365MasterKey()
	return new TextDecoder().decode(
		await crypto.subtle.decrypt(
			{ name: "AES-GCM", iv: data.slice(0, 12) },
			key,
			data.slice(12),
		),
	)
}

const CUSTOM_ENCRYPTION_REASON = "token 用自定义 M365_MASTER_KEY 加密，无法在此解密"

/**
 * Normalize one accounts.json entry into a previewable row. `status: "error"`
 * rows cannot become channels (required plugin fields missing); `"warn"` rows
 * import but carry a caveat the operator should see. enc:v1: tokens are
 * decrypted in place when possible — see decryptRow below.
 */
function inspectAccount(entry, index, existingNames) {
	const get = (key) => typeof entry?.[key] === "string" ? entry[key].trim() : ""
	const email = get("email") || get("accountEmail")
	const name = email || get("displayName") || get("id") || `账号 ${index + 1}`
	const accessToken = get("accessToken")
	const refreshToken = get("refreshToken")
	const oid = get("oid")
	const tid = get("tid")
	const reasons = []

	if (!accessToken) reasons.push("缺少 accessToken")
	if (!oid) reasons.push("缺少 oid")
	if (!tid) reasons.push("缺少 tid")

	const usableRefresh = refreshToken
	if (!refreshToken) reasons.push("缺少 refreshToken，token 过期后无法自动续期")

	const expiresAtRaw = get("expiresAt")
	const expiryMs = expiresAtRaw ? Date.parse(expiresAtRaw) : NaN
	if (expiresAtRaw && !Number.isFinite(expiryMs)) reasons.push("expiresAt 无法解析")
	if (Number.isFinite(expiryMs) && expiryMs <= Date.now()) {
		reasons.push(
			usableRefresh
				? "accessToken 已过期，首次调用时自动续期"
				: "accessToken 已过期，导入后需重新授权",
		)
	}

	const m365Status = get("status")
	if (m365Status && BAD_M365_STATUS.has(m365Status)) {
		reasons.push(`M365 侧状态为 ${m365Status}`)
	}

	if (existingNames.has(name)) reasons.push("同名渠道已存在，将跳过（可勾选允许重名）")

	const values = {
		...(oid ? { oid } : {}),
		...(tid ? { tid } : {}),
		...(accessToken ? { accessToken } : {}),
		...(usableRefresh ? { refreshToken: usableRefresh } : {}),
		...(email ? { accountEmail: email } : {}),
		...(Number.isFinite(expiryMs) ? { expiresAt: new Date(expiryMs).toISOString() } : {}),
	}

	const blocking = reasons.some((reason) =>
		reason === "缺少 accessToken" || reason === "缺少 oid" || reason === "缺少 tid"
	)
	return {
		name,
		status: blocking ? "error" : reasons.length ? "warn" : "ok",
		reasons,
		values,
	}
}

/**
 * Decrypt enc:v1: accessToken/refreshToken values in place. A token the
 * fallback key cannot open means the file was written with a custom master
 * key: without it the channel could never authenticate (or renew), so the row
 * becomes an error.
 */
async function decryptRow(row) {
	for (const key of ["accessToken", "refreshToken"]) {
		const value = row.values[key]
		if (!value || !value.startsWith(ENCRYPTED_PREFIX)) continue
		try {
			row.values[key] = await decryptEncV1(value)
		} catch {
			row.reasons.push(`enc:v1: ${key} ${CUSTOM_ENCRYPTION_REASON}`)
			if (key === "accessToken") row.status = "error"
			else delete row.values.refreshToken
		}
	}
	return row
}

async function parseAccounts(raw, existingNames) {
	let parsed
	try {
		parsed = JSON.parse(raw)
	} catch {
		throw new Error("内容不是合法 JSON")
	}
	const list = Array.isArray(parsed)
		? parsed
		: Array.isArray(parsed?.accounts)
		? parsed.accounts
		: null
	if (!list) throw new Error('未找到 accounts 数组（期待 {"accounts":[…]} 或数组）')
	return await Promise.all(
		list.map((entry, index) => decryptRow(inspectAccount(entry, index, existingNames))),
	)
}

/**
 * Wire the injected dialog markup up. `host` supplies the console-side
 * collaborators: current channel names, a post-import refresh, and close().
 * Returns the small handle the shell needs (reset on every open).
 */
export function initPage(root, host) {
	const q = (id) => root.querySelector(`#${id}`)
	const els = {
		tabs: {
			paste: q("chathub-import-tab-paste"),
			file: q("chathub-import-tab-file"),
		},
		panels: {
			paste: q("chathub-import-panel-paste"),
			file: q("chathub-import-panel-file"),
		},
		raw: q("chathub-import-raw"),
		file: q("chathub-import-file"),
		models: q("chathub-import-models"),
		proxy: q("chathub-import-proxy"),
		allowDup: q("chathub-import-allow-dup"),
		preview: q("chathub-import-preview"),
		rows: q("chathub-import-rows"),
		error: q("chathub-import-error"),
		result: q("chathub-import-result"),
		cancel: q("chathub-import-cancel"),
		run: q("chathub-import-run"),
	}

	let rows = []
	let activeTab = "paste"
	let fileText = ""
	let lastParseId = 0

	const channelNames = () => new Set((host.getChannelNames() ?? []).map((name) => String(name)))

	/** The active panel owns the parse source; the inactive one is ignored. */
	const source = () => String(activeTab === "file" ? fileText : els.raw.value ?? "").trim()

	function renderPreview() {
		els.error.hidden = true
		if (!rows.length) {
			els.preview.hidden = true
			els.run.disabled = true
			els.run.textContent = "导入"
			return
		}
		const body = els.rows
		body.replaceChildren()
		for (const row of rows) {
			const tr = document.createElement("tr")
			const name = document.createElement("td")
			name.textContent = row.name
			const verdict = document.createElement("td")
			const pill = document.createElement("span")
			pill.className = `hm-pill ${row.status}`
			pill.textContent = row.status === "ok"
				? "可导入"
				: row.status === "warn"
				? "有提醒"
				: "不可导入"
			verdict.append(pill)
			const reasons = document.createElement("td")
			reasons.className = "hm-reasons"
			reasons.textContent = row.reasons.join("；") || "—"
			tr.append(name, verdict, reasons)
			body.append(tr)
		}
		els.preview.hidden = false
		const importable = rows.filter((row) => row.status !== "error").length
		els.run.disabled = importable === 0
		els.run.textContent = importable ? `导入 ${importable} 个渠道` : "导入"
	}

	async function scheduleParse() {
		const parseId = ++lastParseId
		const raw = source()
		// An empty source is a clean slate, not an error worth shouting about.
		if (!raw) {
			rows = []
			renderPreview()
			return
		}
		try {
			const parsed = await parseAccounts(raw, channelNames())
			// Decryption makes parsing async; a stale input event must not win.
			if (parseId !== lastParseId) return
			rows = parsed
		} catch (error) {
			if (parseId !== lastParseId) return
			rows = []
			renderPreview()
			els.error.textContent = error instanceof Error ? error.message : String(error)
			els.error.hidden = false
			return
		}
		renderPreview()
	}

	function setTab(tab) {
		activeTab = tab
		for (const [name, button] of Object.entries(els.tabs)) {
			button.setAttribute("aria-selected", String(name === tab))
		}
		for (const [name, panel] of Object.entries(els.panels)) {
			panel.hidden = name !== tab
		}
		void scheduleParse()
	}

	function adminHeaders() {
		const token = globalThis.getAdminToken?.() ?? ""
		return {
			"Content-Type": "application/json",
			...(token ? { Authorization: `Bearer ${token}` } : {}),
		}
	}

	/**
	 * The proxy pool owns outbound proxy records; a channel binds one by id.
	 * An identical URL already in the pool is reused so repeated imports never
	 * pile up duplicates.
	 */
	async function resolveProxyId() {
		const url = els.proxy.value.trim().replace(/\/+$/, "")
		if (!url) return undefined
		const listing = await fetch("/api/admin/proxy-pool", { headers: adminHeaders() })
		if (listing.ok) {
			const pool = await listing.json().catch(() => ({ proxies: [] }))
			const existing = (pool.proxies ?? []).find((proxy) => proxy?.url === url)
			if (existing?.id) return existing.id
		}
		const created = await fetch("/api/admin/proxy-pool", {
			method: "POST",
			headers: adminHeaders(),
			body: JSON.stringify({ url }),
		})
		if (!created.ok) {
			let detail = `HTTP ${created.status}`
			try {
				const body = await created.json()
				detail = body?.error?.message ?? detail
			} catch { /* keep the status line */ }
			throw new Error(`创建出站代理失败：${detail}`)
		}
		const body = await created.json()
		return body.proxy?.id
	}

	async function createChannel(row, models, modelList, proxyId) {
		const response = await fetch("/api/admin/channels", {
			method: "POST",
			headers: adminHeaders(),
			body: JSON.stringify({
				name: row.name,
				notes: "来自 M365 accounts.json 导入",
				enabled: true,
				priority: 0,
				cooldownMs: 0,
				treat401AsCooldown: true,
				pluginId: "chathub",
				pluginExtra: { ...row.values, models },
				// Save-time validation only accepts a ChatHub channel with an
				// OpenAI-compatible baseUrl and at least one enumerable model.
				compat: { openai: { baseUrl: CHATHUB_BASE_URL, models: modelList } },
				...(proxyId ? { proxyId } : {}),
			}),
		})
		if (response.ok) return
		let detail = `HTTP ${response.status}`
		try {
			const body = await response.json()
			detail = body?.error?.message ?? detail
		} catch { /* keep the status line */ }
		throw new Error(detail)
	}

	async function runImport() {
		const importable = rows.filter((row) =>
			row.status !== "error" &&
			(els.allowDup.checked ||
				!row.reasons.some((reason) => reason.includes("同名渠道已存在")))
		)
		if (!importable.length) return
		els.run.disabled = true
		els.result.hidden = true
		els.error.hidden = true
		const models = els.models.value.trim() || DEFAULT_MODELS
		const modelList = models.split(/[\s,]+/g).filter(Boolean)
		let ok = 0
		let firstFailure = ""
		try {
			const proxyId = await resolveProxyId()
			for (const row of importable) {
				try {
					await createChannel(row, models, modelList, proxyId)
					ok++
				} catch (error) {
					if (!firstFailure) {
						firstFailure = `导入 ${row.name}：${
							error instanceof Error ? error.message : String(error)
						}`
					}
				}
			}
		} catch (error) {
			firstFailure = error instanceof Error ? error.message : String(error)
		}
		els.run.disabled = false
		els.result.textContent = firstFailure
			? `成功 ${ok} 个，失败 ${importable.length - ok} 个（${firstFailure}）`
			: `已创建 ${ok} 个渠道。`
		els.result.hidden = false
		if (ok > 0) host.onImported()
	}

	els.tabs.paste.addEventListener("click", () => setTab("paste"))
	els.tabs.file.addEventListener("click", () => setTab("file"))
	els.raw.addEventListener("input", () => void scheduleParse())
	els.file.addEventListener("change", async () => {
		const file = els.file.files?.[0]
		if (!file) {
			fileText = ""
		} else {
			fileText = await file.text()
			// Reflect what was read so the operator can sanity-check it here.
			els.raw.value = fileText
		}
		await scheduleParse()
	})
	els.allowDup.addEventListener("change", () => void scheduleParse())
	els.run.addEventListener("click", () => void runImport())
	els.cancel.addEventListener("click", () => host.close())

	function reset() {
		setTab("paste")
		fileText = ""
		els.raw.value = ""
		els.file.value = ""
		els.proxy.value = ""
		els.result.hidden = true
		els.error.hidden = true
		renderPreview()
	}

	return { reset }
}
