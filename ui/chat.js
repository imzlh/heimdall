marked.setOptions({ breaks: true, gfm: true })

const renderer = new marked.Renderer()

/**
 * Copy payloads for rendered code blocks, keyed by a token minted here.
 *
 * Bounded because a long conversation re-renders continuously: only the blocks
 * still on screen can be clicked, so old entries are dead weight.
 */
const copyPayloads = new Map()
let copyKeySeq = 0
const MAX_COPY_PAYLOADS = 500

/**
 * Marked <=12 calls renderer.code(code, infostring); newer releases pass one
 * token object. The page intentionally pins v12, but accepting both shapes
 * keeps a CDN/cache skew from turning a fenced block into an empty black box.
 */
renderer.code = (codeOrToken, legacyLang) => {
	const token = codeOrToken && typeof codeOrToken === "object"
		? codeOrToken
		: { text: codeOrToken, lang: legacyLang }
	const text = typeof token.text === "string" ? token.text : String(token.text ?? "")
	const info = typeof token.lang === "string" ? token.lang.trim() : ""
	// An info string may contain metadata after the language name. Highlight.js
	// only accepts the first word as a language id.
	const requestedLanguage = info.split(/\s+/, 1)[0]
	const language = requestedLanguage && hljs.getLanguage(requestedLanguage)
		? requestedLanguage
		: "plaintext"
	const highlighted = language === "plaintext"
		? escHtml(text)
		: hljs.highlight(text, { language }).value
	// The text to copy is held here rather than in a DOM attribute. Markdown
	// rendering passes a model's raw HTML through, and the sanitizer admits
	// `button`, `class` and `data-*`, so a model could otherwise emit its own
	// `.code-copy` button labelled "复制代码" whose payload was a shell command —
	// the reader pastes something the page never showed them. A key that only
	// this function can mint cannot be forged in model text.
	const copyKey = `c${++copyKeySeq}`
	copyPayloads.set(copyKey, text)
	if (copyPayloads.size > MAX_COPY_PAYLOADS) {
		const oldest = copyPayloads.keys().next().value
		if (oldest !== undefined) copyPayloads.delete(oldest)
	}
	return `<div class="code-block">
        <div class="code-header">
            <span class="code-lang">${escHtml(info || language)}</span>
            <button class="code-copy" data-copy-key="${
		escAttr(copyKey)
	}" type="button" title="复制代码" aria-label="复制代码">
			<span class="copy-glyph"></span>
		</button>
        </div>
        <pre><code class="hljs language-${escAttr(language)}">${highlighted}</code></pre>
    </div>`
}

renderer.codespan = (codeOrToken) => {
	const text = codeOrToken && typeof codeOrToken === "object" ? codeOrToken.text : codeOrToken
	return `<code class="inline-code">${escHtml(String(text ?? ""))}</code>`
}
marked.use({ renderer })

// `x-html` replaces a message whenever another reasoning delta arrives. Keep
// the reader's disclosure choice outside that subtree so an expanded long
// thought does not snap closed on every streaming update.
const openReasoningIds = new Set()
document.addEventListener("toggle", (event) => {
	const disclosure = event.target
	if (!(disclosure instanceof HTMLDetailsElement)) return
	const reasoningId = disclosure.dataset.reasoningId
	if (!reasoningId) return
	if (disclosure.open) openReasoningIds.add(reasoningId)
	else openReasoningIds.delete(reasoningId)
}, true)

document.addEventListener("click", (event) => {
	const btn = event.target.closest?.(".code-copy")
	if (!btn) return
	// Only a button this page rendered has a key in the map. A model-authored
	// `.code-copy` carries none and is ignored, so the label a reader clicks
	// always matches what lands on their clipboard.
	const payload = copyPayloads.get(btn.dataset.copyKey ?? "")
	if (payload === undefined) return
	copyText(payload).then(() => {
		btn.classList.add("copied")
		btn.title = "已复制"
		btn.setAttribute("aria-label", "已复制")
		setTimeout(() => {
			btn.classList.remove("copied")
			btn.title = "复制代码"
			btn.setAttribute("aria-label", "复制代码")
		}, 1200)
	}).catch(() => {})
})

// ── Tunables ────────────────────────────────────────────────────────────────

/** Bounded reconnect budget for an unexpected drop during a live run. */
const RECONNECT_MAX_ATTEMPTS = 5
const RECONNECT_BASE_DELAY_MS = 600
const RECONNECT_MAX_DELAY_MS = 8000
/** Bounded connect attempts for one user-initiated send. */
const SEND_CONNECT_ATTEMPTS = 3
/** Poll budget used to re-read a detached run after a reconnect. */
const RESYNC_POLL_INTERVAL_MS = 1500
const RESYNC_MAX_POLLS = 20
/** Treat the viewport as "stuck to bottom" within this many pixels. */
const STICKY_BOTTOM_PX = 80
/** Batch window for streamed deltas so a fast stream cannot thrash rendering. */
const DELTA_FLUSH_MS = 60
/** Malformed-frame notices are collapsed into one banner per window. */
const BAD_FRAME_NOTICE_MS = 4000
const REQUEST_TIMEOUT_MS = 60000

/** Mirrors the server limits in src/config/constants.ts. */
const MAX_ASSET_BYTES = 25 * 1024 * 1024
const MAX_TOTAL_ASSET_BYTES = 25 * 1024 * 1024
const MAX_ASSETS_PER_MESSAGE = 8
/** Mirrors the stricter source-image limit used by the image editing tool. */
const MAX_EDIT_SOURCE_BYTES = 6 * 1024 * 1024
/** Only the newest four images are enumerated to the image editing tool. */
const MAX_EDIT_SOURCES = 4
/** Bound untrusted localStorage text while still covering the server WS limit. */
const MAX_PENDING_TEXT_CHARS = 256 * 1024
/** Mirrors MAX_ASK_USER_ANSWER_CHARS; the server rejects anything longer. */
const MAX_ASK_ANSWER_CHARS = 2000
/** Only these render inline server-side, so reject the rest before uploading. */
const ACCEPTED_ASSET_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"]
const ACCEPTED_ASSET_LABEL = "PNG / JPEG / WebP / GIF"

// ── Preference Persistence ──────────────────────────────────────────────────

// Named distinctly from utils.js's own PREF_PREFIX: both files load as classic
// scripts into the same global lexical scope, so a duplicate top-level `const`
// is a SyntaxError that aborts this entire file.
const CHAT_PREF_PREFIX = "hm_"

function prefKey(name) {
	return name.startsWith(CHAT_PREF_PREFIX) ? name : `${CHAT_PREF_PREFIX}${name}`
}

/** Read a persisted preference; storage may be blocked or full. */
function readPref(name, fallback = "") {
	try {
		const value = localStorage.getItem(prefKey(name))
		return value === null ? fallback : value
	} catch {
		return fallback
	}
}

function writePref(name, value) {
	try {
		localStorage.setItem(prefKey(name), String(value))
	} catch { /* storage unavailable or quota exceeded */ }
}

function removePref(name) {
	try {
		localStorage.removeItem(prefKey(name))
	} catch { /* storage unavailable */ }
}

// ── Small Utilities ─────────────────────────────────────────────────────────

function delay(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Let Alpine commit a class change and the browser paint its starting frame. */
function nextPaint() {
	if (typeof requestAnimationFrame !== "function") return Promise.resolve()
	return new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
}

async function waitForConversationExit() {
	if (globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return
	await nextPaint()
	await delay(150)
}

/** Exponential backoff with ±30% jitter, clamped to the configured ceiling. */
function reconnectDelay(attempt) {
	const exponential = Math.min(
		RECONNECT_BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1),
		RECONNECT_MAX_DELAY_MS,
	)
	const jittered = exponential * (0.7 + Math.random() * 0.6)
	return Math.round(Math.min(jittered, RECONNECT_MAX_DELAY_MS))
}

function isAbortError(err) {
	return Boolean(err) && (err.name === "AbortError" || err.aborted === true)
}

function formatBytes(bytes) {
	const n = Number(bytes)
	if (!Number.isFinite(n) || n <= 0) return "0B"
	if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)}MB`
	if (n >= 1024) return `${Math.round(n / 1024)}KB`
	return `${n}B`
}

// ── Chat API Client ─────────────────────────────────────────────────────────

/** Pull a human-usable detail out of a backend error payload. */
function apiErrorDetail(payload) {
	if (payload && typeof payload === "object") {
		const err = payload.error
		if (err && typeof err === "object" && typeof err.message === "string") return err.message
		if (typeof err === "string") return err
		if (typeof payload.message === "string") return payload.message
		return ""
	}
	if (typeof payload === "string" && payload.trim()) return payload.trim().slice(0, 200)
	return ""
}

/** Translate transport failures into actionable Chinese copy. */
function httpErrorText(status, detail = "", retryAfter = null) {
	const wait = Number(retryAfter)
	const base = status === 400
		? "请求不合法：请检查输入内容后重试"
		: status === 401
		? "鉴权失败：管理令牌无效或已过期，请回到管理面板重新填写令牌"
		: status === 403
		? "请求被拒绝：来源与站点不同源，请通过服务本身的域名访问本页"
		: status === 404
		? "目标不存在：对话或附件可能已被删除，请刷新页面"
		: status === 413
		? `内容过大：超出服务端上限（单文件最大 ${formatBytes(MAX_ASSET_BYTES)}），请压缩或拆分后重试`
		: status === 429
		? (Number.isFinite(wait) && wait > 0
			? `请求过于频繁：已触发限流，请等待约 ${Math.ceil(wait)} 秒后重试`
			: "请求过于频繁：已触发限流，请稍后重试")
		: status === 503
		? "服务不可用：当前没有可用渠道，请检查渠道是否启用/健康后重试"
		: status === 502 || status === 504
		? "上游无响应：网关超时，请稍后重试"
		: status >= 500
		? "服务端错误：请稍后重试，或查看服务日志定位原因"
		: `请求失败（HTTP ${status}）`
	const extra = detail ? detail.slice(0, 160) : ""
	return extra && !base.includes(extra) ? `${base}（${extra}）` : base
}

/**
 * Chat REST client: carries the admin token, bounds every request with a
 * timeout, forwards caller cancellation, and reports errors in Chinese.
 */
async function apiChat(url, init = {}, options = {}) {
	const { timeoutMs = REQUEST_TIMEOUT_MS, signal: externalSignal } = options
	const controller = new AbortController()
	let timedOut = false
	const timer = setTimeout(() => {
		timedOut = true
		controller.abort()
	}, timeoutMs)
	const forwardAbort = () => controller.abort()
	if (externalSignal) {
		if (externalSignal.aborted) controller.abort()
		else externalSignal.addEventListener("abort", forwardAbort, { once: true })
	}
	try {
		const token = window.getAdminToken?.() || ""
		const headers = token
			? { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) }
			: init.headers
		const res = await fetch(url, { ...init, headers, signal: controller.signal })
		const contentType = res.headers.get("content-type") ?? ""
		const payload = contentType.includes("application/json")
			? await res.json().catch(() => null)
			: await res.text().catch(() => "")
		if (res.ok) return payload
		const error = new Error(
			httpErrorText(res.status, apiErrorDetail(payload), res.headers.get("retry-after")),
		)
		error.status = res.status
		throw error
	} catch (err) {
		if (err && err.status !== undefined) throw err
		if (externalSignal?.aborted) {
			const aborted = new Error("请求已取消")
			aborted.name = "AbortError"
			aborted.aborted = true
			throw aborted
		}
		if (timedOut) throw new Error("请求超时：服务器响应过慢，请稍后重试")
		throw new Error("网络错误：无法连接服务器，请检查网络或服务状态后重试")
	} finally {
		clearTimeout(timer)
		externalSignal?.removeEventListener("abort", forwardAbort)
	}
}

// ── Streaming Delta Buffer ──────────────────────────────────────────────────
//
// One chat component owns the page, so the buffer lives at module scope: it
// stays outside Alpine's reactive graph, which is what keeps a fast stream from
// re-rendering on every single frame.

const deltaBuffer = new Map()
let deltaTimer = null

function clearDeltaTimer() {
	if (deltaTimer === null) return
	clearTimeout(deltaTimer)
	deltaTimer = null
}

// ── Client-side Attachment Validation ───────────────────────────────────────

/** Reject a file locally with a precise reason before spending an upload. */
function validateChatFile(file, state) {
	const mime = String(file.type || "").toLowerCase()
	if (!ACCEPTED_ASSET_TYPES.includes(mime)) {
		return `${file.name}：不支持的类型${mime ? `（${mime}）` : ""}，仅支持 ${ACCEPTED_ASSET_LABEL}`
	}
	if (!file.size) return `${file.name}：文件为空`
	if (file.size > MAX_ASSET_BYTES) {
		return `${file.name}：${formatBytes(file.size)} 超过单文件上限 ${formatBytes(MAX_ASSET_BYTES)}`
	}
	if (state.count + 1 > MAX_ASSETS_PER_MESSAGE) {
		return `${file.name}：单条消息最多 ${MAX_ASSETS_PER_MESSAGE} 个附件`
	}
	if (state.bytes + file.size > MAX_TOTAL_ASSET_BYTES) {
		return `${file.name}：附件总大小超过 ${formatBytes(MAX_TOTAL_ASSET_BYTES)}`
	}
	state.count += 1
	state.bytes += file.size
	return ""
}

/**
 * Normalize an asset before it enters composer state.
 *
 * Drafts live in localStorage and are therefore not trusted as rendering input.
 * In particular, never reuse a persisted URL directly in an <img src>: rebuild
 * the same-origin asset URL from the id that the server will validate on send.
 */
function normalizeComposerAsset(asset) {
	if (!asset || typeof asset !== "object") return null
	const id = typeof asset.id === "string"
		? asset.id.trim()
		: (typeof asset.assetId === "string" ? asset.assetId.trim() : "")
	const mime = typeof asset.mime === "string" ? asset.mime.toLowerCase() : ""
	if (!id || id.length > 200 || !ACCEPTED_ASSET_TYPES.includes(mime)) return null
	const size = Number(asset.size)
	return {
		id,
		kind: asset.kind === "generated_image" ? "generated_image" : "image",
		mime,
		name: typeof asset.name === "string" && asset.name.trim()
			? asset.name.trim().slice(0, 200)
			: (asset.kind === "generated_image" ? "生成图片" : "参考图片"),
		url: `/api/chat/assets/${encodeURIComponent(id)}`,
		...(Number.isFinite(size) && size > 0 ? { size } : {}),
		...(typeof asset.prompt === "string" ? { prompt: asset.prompt.slice(0, 2000) } : {}),
		...(asset.reused ? { reused: true } : {}),
	}
}

/** Restore only a bounded, unique, valid composer asset set from a draft. */
function normalizeComposerAssets(assets) {
	if (!Array.isArray(assets)) return []
	const out = []
	const seen = new Set()
	let knownBytes = 0
	for (const raw of assets) {
		const asset = normalizeComposerAsset(raw)
		if (!asset || seen.has(asset.id)) continue
		if (out.length >= MAX_ASSETS_PER_MESSAGE) break
		const size = Number(asset.size) || 0
		if (size > MAX_ASSET_BYTES || knownBytes + size > MAX_TOTAL_ASSET_BYTES) continue
		seen.add(asset.id)
		knownBytes += size
		out.push(asset)
	}
	return out
}

function chat() {
	return {
		conversations: [],
		currentId: null,
		currentConv: null,
		model: "",
		systemPrompt: "",
		reasoningEffort: "medium",
		showReasoningMenu: false,
		input: "",
		selectedAssets: [],
		uploadingAssets: false,
		uploadFailures: [],
		modelList: [],
		loading: true,
		conversationLoading: false,
		conversationsFailed: false,
		streaming: false,
		sidebarCollapsed: window.matchMedia("(max-width: 980px)").matches ||
			readPref("hm_chat_sidebar") === "1",
		showSys: readPref("hm_chat_showsys") === "1",
		error: "",
		toastMsg: "",
		theme: "dark",
		editor: { open: false, idx: -1, text: "", role: "user", saving: false },
		ws: null,
		wsOpening: null,
		wsIntentionalClose: false,
		connection: "idle",
		lastNotice: "",
		reconnect: { attempt: 0, timer: null, active: false },
		resyncing: false,
		/** Generation counter; stale conversation responses are discarded. */
		convGeneration: 0,
		convAbort: null,
		/** Send generation; a stop or newer send invalidates a pending send. */
		sendSeq: 0,
		/** Composer snapshot retained until the server confirms the user message. */
		pendingComposer: null,
		atBottom: true,
		pendingBelow: false,
		scrollBound: false,
		jumpEl: null,
		badFrames: 0,
		badFrameNotifiedAt: 0,
		settingsSaveQueues: {},
		askDrafts: {},

		async init() {
			this.theme = readPref("hm_theme", "dark") === "light" ? "light" : "dark"
			this.model = readPref("hm_model", "")
			this.systemPrompt = ""
			removePref("hm_chat_mode")
			removePref("hm_image_model")
			removePref("hm_sys")
			this.applyTheme()
			try {
				await this.loadModels()
				this.reconcileSelectedModel()
				await this.loadConversations()
			} finally {
				this.loading = false
			}
			this.$watch("model", (v) => writePref("hm_model", v))
			this.$watch("sidebarCollapsed", (v) => writePref("hm_chat_sidebar", v ? "1" : "0"))
			this.$watch("showSys", (v) => writePref("hm_chat_showsys", v ? "1" : "0"))
			this.$nextTick(() => this.bindScrollTracking())
			globalThis.addEventListener("online", () => {
				if (this.connection === "failed") this.retryConnection()
			})
		},

		async loadModels() {
			try {
				const data = await apiChat("/api/chat/models")
				this.modelList = Array.isArray(data.data)
					? data.data.map((m) => ({ id: m.id, name: m.id }))
					: []
				this.reconcileSelectedModel()
			} catch {
				this.modelList = []
			}
		},

		reconcileSelectedModel() {
			const available = new Set(this.modelList.map((item) => item.id))
			if (!available.has(this.model)) this.model = this.modelList[0]?.id || ""
		},

		/** Load the conversation list; a failure is retryable, not terminal. */
		async loadConversations(attempt = 1) {
			try {
				const data = await apiChat("/api/chat/conversations")
				this.conversations = data.conversations || []
				this.conversationsFailed = false
				if (this.error.startsWith("加载对话列表失败")) this.error = ""
				if (this.conversations[0]) await this.switchConversation(this.conversations[0].id)
				else await this.newConversation()
			} catch (err) {
				if (isAbortError(err)) return
				if (attempt < 3) {
					await delay(reconnectDelay(attempt))
					await this.loadConversations(attempt + 1)
					return
				}
				this.conversationsFailed = true
				this.error = `加载对话列表失败：${err.message}（可点击错误提示旁的关闭后重试，或刷新页面）`
			}
		},

		/** Retry hook for a failed conversation-list load. */
		async reloadConversations() {
			this.conversationsFailed = false
			await this.loadConversations()
		},

		async newConversation() {
			if (this.streaming || this.pendingComposer) {
				this.toast("请先停止当前生成，再新建对话")
				return false
			}
			if (this.currentId) {
				this.saveDraft(this.currentId)
				await this.saveSettings()
			}
			try {
				const data = await apiChat("/api/chat/conversations", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						model: this.modelList.some((item) => item.id === this.model)
							? this.model
							: (this.modelList[0]?.id || ""),
						systemPrompt: "",
						reasoningEffort: this.reasoningEffort,
					}),
				})
				this.upsertConversation(data.conversation)
				await this.switchConversation(data.conversation.id, data.conversation, true)
				// A fresh conversation should be ready to type into immediately.
				this.$nextTick(() => this.$refs.inputEl?.focus())
				return true
			} catch (err) {
				if (!isAbortError(err)) this.error = `新建对话失败：${err.message}`
				return false
			}
		},

		async switchConversation(id, prefetched = null, skipCurrentSave = false) {
			if (!id) return
			if (
				!skipCurrentSave && id !== this.currentId &&
				(this.streaming || this.pendingComposer)
			) {
				this.toast("请先停止当前生成，再切换对话")
				return false
			}
			if (!skipCurrentSave && this.currentId && this.currentId !== id) {
				this.saveDraft(this.currentId)
				await this.saveSettings()
			}
			// Drop any in-flight detail request for the conversation we are leaving.
			this.convAbort?.abort()
			const abort = new AbortController()
			this.convAbort = abort
			const generation = ++this.convGeneration
			this.discardAllDeltas()
			this.uploadFailures = []
			this.currentId = id
			this.error = ""
			this.lastNotice = ""
			const shouldAnimateSwap = Boolean(this.currentConv)
			if (shouldAnimateSwap) this.conversationLoading = true
			this.atBottom = true
			this.pendingBelow = false
			try {
				// Fetch while the old transcript fades. Even a prefetched conversation waits
				// for a painted exit frame; otherwise Alpine swaps both states in one batch
				// and the declared CSS transition never has a visible starting value.
				const dataPromise = prefetched
					? Promise.resolve({ conversation: prefetched })
					: apiChat(`/api/chat/conversations/${encodeURIComponent(id)}`, {}, {
						signal: abort.signal,
					})
				const [data] = await Promise.all([
					dataPromise,
					shouldAnimateSwap ? waitForConversationExit() : Promise.resolve(),
				])
				// A newer switch won the race: discard this response entirely.
				if (generation !== this.convGeneration) return
				this.currentConv = normalizeConversation(data.conversation)
				const conversationModel = this.currentConv.model || ""
				this.model = this.modelList.some((item) => item.id === conversationModel)
					? conversationModel
					: (this.modelList[0]?.id || "")
				this.systemPrompt = this.currentConv.systemPrompt || ""
				this.reasoningEffort = this.currentConv.reasoningEffort || "medium"
				const hasPendingDraft = this.restoreDraft(id)
				this.upsertConversation(this.currentConv)
				if (hasPendingDraft) void this.resyncCurrentConversation()
				await nextPaint()
				if (generation === this.convGeneration) this.conversationLoading = false
				this.$nextTick(() => {
					this.scrollToBottom()
					this.autoResize(this.$refs.inputEl)
					this.syncJumpButton()
				})
			} catch (err) {
				if (isAbortError(err) || generation !== this.convGeneration) return
				this.error = `打开对话失败：${err.message}`
			} finally {
				if (generation === this.convGeneration) this.conversationLoading = false
			}
		},

		async deleteConversation(id) {
			if (this.streaming || this.pendingComposer) {
				this.toast("请先停止当前生成，再删除对话")
				return
			}
			const conv = this.conversations.find((c) => c.id === id)
			const label = conv?.title ? `「${conv.title}」` : "此对话"
			if (!confirm(`确定删除${label}？删除后无法恢复。`)) return
			// Deleting the conversation being generated: cancel the run first.
			if (this.currentId === id && this.streaming) this.stopStream()
			try {
				await apiChat(`/api/chat/conversations/${encodeURIComponent(id)}`, { method: "DELETE" })
			} catch (err) {
				if (!isAbortError(err)) this.error = `删除对话失败：${err.message}`
				return
			}
			removePref(this.draftKey(id))
			removePref(this.pendingDraftKey(id))
			if (this.pendingComposer?.conversationId === id) this.pendingComposer = null
			this.conversations = this.conversations.filter((c) => c.id !== id)
			if (this.currentId === id) {
				this.currentConv = null
				this.currentId = null
				if (this.conversations[0]) {
					await this.switchConversation(this.conversations[0].id, null, true)
				} else await this.newConversation()
			}
			this.toast("已删除")
		},

		async editConvTitle(conv) {
			if (this.streaming || this.pendingComposer) return
			const title = prompt("编辑对话标题:", conv.title)
			if (title === null) return
			if (!title.trim()) {
				this.error = "标题不能为空"
				return
			}
			try {
				const data = await apiChat(`/api/chat/conversations/${encodeURIComponent(conv.id)}`, {
					method: "PUT",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ title: title.trim() }),
				})
				this.upsertConversation(data.conversation)
				// Renaming must not move the selection off the current conversation.
				if (this.currentId === conv.id) {
					this.currentConv = normalizeConversation(data.conversation)
					this.$nextTick(() => this.$refs.inputEl?.focus())
				}
				this.toast("已重命名")
			} catch (err) {
				if (!isAbortError(err)) this.error = `重命名失败：${err.message}`
			}
		},

		async saveSettings() {
			if (this.streaming || this.pendingComposer || this.pendingAskPart) return
			if (!this.currentConv) return
			const id = this.currentConv.id
			const settings = {
				model: this.model,
				systemPrompt: this.systemPrompt,
				reasoningEffort: this.reasoningEffort,
			}
			Object.assign(this.currentConv, settings)
			this.upsertConversation(this.currentConv)
			const previous = this.settingsSaveQueues[id] || Promise.resolve()
			const request = previous.catch(() => {}).then(() =>
				apiChat(`/api/chat/conversations/${encodeURIComponent(id)}`, {
					method: "PUT",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(settings),
				})
			)
			this.settingsSaveQueues[id] = request
			try {
				const data = await request
				this.upsertConversation(data.conversation)
			} catch (err) {
				if (!isAbortError(err)) this.error = `保存设置失败：${err.message}`
			} finally {
				if (this.settingsSaveQueues[id] === request) delete this.settingsSaveQueues[id]
			}
		},

		reasoningEffortLabel(value = this.reasoningEffort) {
			return value === "low" ? "快速" : value === "high" ? "思考" : "默认"
		},

		setReasoningEffort(value) {
			if (
				!["low", "medium", "high"].includes(value) || this.streaming ||
				this.pendingComposer || this.pendingAskPart
			) return
			this.reasoningEffort = value
			this.showReasoningMenu = false
			void this.saveSettings()
			this.$nextTick(() => this.$refs.inputEl?.focus())
		},

		draftKey(id) {
			return `hm_chat_draft:${id}`
		},

		pendingDraftKey(id) {
			return `hm_chat_pending:${id}`
		},

		saveDraft(id = this.currentId) {
			if (!id) return
			const draft = {
				input: this.input,
				selectedAssets: this.selectedAssets,
			}
			if (!draft.input && draft.selectedAssets.length === 0) {
				removePref(this.draftKey(id))
				return
			}
			try {
				writePref(this.draftKey(id), JSON.stringify(draft))
			} catch { /* unserializable draft: skip persistence */ }
		},

		restoreDraft(id) {
			this.input = ""
			this.selectedAssets = []
			try {
				const draft = JSON.parse(readPref(this.draftKey(id), "null"))
				if (draft && typeof draft === "object") {
					this.input = typeof draft.input === "string" ? draft.input : ""
					this.selectedAssets = normalizeComposerAssets(draft.selectedAssets)
				}
			} catch {
				removePref(this.draftKey(id))
			}

			try {
				const stored = JSON.parse(readPref(this.pendingDraftKey(id), "null"))
				if (!stored || typeof stored !== "object" || stored.conversationId !== id) {
					if (stored !== null) removePref(this.pendingDraftKey(id))
					return false
				}
				const text = typeof stored.text === "string"
					? stored.text.slice(0, MAX_PENDING_TEXT_CHARS)
					: ""
				const assets = normalizeComposerAssets(stored.assets)
				if (!text.trim() && assets.length === 0) {
					removePref(this.pendingDraftKey(id))
					return false
				}
				const knownUserMessageIds = Array.isArray(stored.knownUserMessageIds)
					? [
						...new Set(stored.knownUserMessageIds.filter((value) =>
							typeof value === "string" && value.length > 0 && value.length <= 200
						)),
					].slice(0, 200)
					: []
				this.pendingComposer = { conversationId: id, text, assets, knownUserMessageIds }
				// A reload may happen after persistence but before the WS acknowledgement.
				// If REST already contains the turn, it is confirmed and must not reappear.
				if (this.acknowledgePendingComposer(this.currentMessages)) return false
				return true
			} catch {
				removePref(this.pendingDraftKey(id))
				return false
			}
		},

		upsertConversation(conv) {
			if (!conv) return
			const summary = {
				id: conv.id,
				title: conv.title,
				model: conv.model,
				systemPrompt: conv.systemPrompt,
				reasoningEffort: conv.reasoningEffort || "medium",
				createdAt: conv.createdAt,
				updatedAt: conv.updatedAt,
				messageCount: conv.messages?.length ?? conv.messageCount ?? 0,
				lastMessagePreview: conv.lastMessagePreview || previewMessages(conv.messages || []),
			}
			const idx = this.conversations.findIndex((c) => c.id === conv.id)
			if (idx >= 0) this.conversations.splice(idx, 1, summary)
			else this.conversations.unshift(summary)
			this.conversations.sort((a, b) => b.updatedAt - a.updatedAt)
		},

		get currentMessages() {
			return this.currentConv?.messages || []
		},

		get pendingAskPart() {
			for (let i = this.currentMessages.length - 1; i >= 0; i--) {
				const part = (this.currentMessages[i]?.content || []).find((item) =>
					item.type === "ask_user" && item.status === "pending"
				)
				if (part) return part
			}
			return null
		},

		hasPendingAsk(message) {
			return Boolean(
				(message?.content || []).some((part) =>
					part.type === "ask_user" && part.status === "pending"
				),
			)
		},

		/**
		 * Whether this user message is an answer to an ask_user question.
		 *
		 * Such a message is stored and replayed like any other user turn — that is what
		 * keeps the model's transcript and a REST reader's history honest — but it is
		 * not something the reader typed into the composer, so rendering it as a user
		 * bubble showed the same answer twice: once in the assistant's summary and
		 * again as prose the user appears to have written. The summary is the canonical
		 * display, so the bubble is suppressed rather than the message.
		 */
		isAskResponseMessage(message) {
			const response = message?.metadata?.askUserResponse
			return Boolean(
				message?.role === "user" && response && typeof response === "object" &&
					typeof response.requestId === "string",
			)
		},

		askAnswer(part, questionId) {
			return this.askDrafts[part?.requestId]?.[questionId] || ""
		},

		/**
		 * The one question currently being asked.
		 *
		 * Questions are presented one at a time rather than as a form of up to four.
		 * That is what lets the main composer be the only place text is ever typed:
		 * with a single question outstanding, whatever the user writes unambiguously
		 * answers *it*, so the dock needs no input of its own and the composer never has
		 * to be disabled.
		 *
		 * Derived from the drafts rather than tracked as an index, so there is no cursor
		 * to fall out of step with the answers — revising an earlier answer (which
		 * clears it) simply makes that question active again.
		 */
		get activeAskQuestion() {
			const part = this.pendingAskPart
			if (!part) return null
			return (part.questions || []).find((question) => !this.askAnswer(part, question.id).trim()) ??
				null
		},

		askQuestionState(part, question) {
			if (!this.askAnswer(part, question.id).trim()) {
				return this.activeAskQuestion?.id === question.id ? "active" : "upcoming"
			}
			return "done"
		},

		setAskAnswer(part, questionId, value) {
			if (!part?.requestId || part.status !== "pending" || this.streaming) return
			this.askDrafts = {
				...this.askDrafts,
				[part.requestId]: {
					...(this.askDrafts[part.requestId] || {}),
					[questionId]: String(value || "").slice(0, MAX_ASK_ANSWER_CHARS),
				},
			}
		},

		/**
		 * Reopen an already-answered question.
		 *
		 * Clearing the draft is what makes it active again, because `activeAskQuestion`
		 * is derived from the drafts. Answers after it are kept: the questions are
		 * independent, so revising the first is not a reason to discard the third.
		 */
		reopenAskQuestion(part, question) {
			if (!part?.requestId || part.status !== "pending" || this.streaming) return
			this.setAskAnswer(part, question.id, "")
			this.$nextTick(() => this.$refs.inputEl?.focus())
		},

		/**
		 * Commit whatever is in the composer as the active question's answer.
		 *
		 * Returns true when it consumed the keystroke, so the composer's Enter handler
		 * can tell "answered a question" from "sent a message" without duplicating the
		 * pending-ask check.
		 */
		answerActiveFromComposer() {
			const part = this.pendingAskPart
			const question = this.activeAskQuestion
			if (!part || !question || this.streaming) return false
			const text = this.input.trim()
			if (!text) return false
			this.setAskAnswer(part, question.id, text)
			this.input = ""
			this.saveDraft()
			this.$nextTick(() => {
				this.autoResize(this.$refs.inputEl)
				// The last answer arms the submit button; anything earlier moves to the
				// next question, and focus belongs in the composer either way.
				this.$refs.inputEl?.focus()
			})
			return true
		},

		/**
		 * The chosen labels of a multi-select question.
		 *
		 * Derived from the draft string rather than stored beside it, so there is one
		 * source of truth: the user may also type into the same field, and a separate
		 * selection set would then disagree with the text that actually gets sent.
		 * Labels are sanitized server-side to contain no comma, so splitting on one is
		 * unambiguous for anything the model offered — text the user typed themselves
		 * simply matches no option and highlights nothing, which is correct.
		 */
		askSelected(part, question) {
			if (!question?.multiSelect) return []
			return this.askAnswer(part, question.id).split(/[,，]/).map((piece) => piece.trim()).filter(
				Boolean,
			)
		},

		askIsChosen(part, question, label) {
			return question?.multiSelect
				? this.askSelected(part, question).includes(label)
				: this.askAnswer(part, question.id) === label
		},

		askCompletedCount(part) {
			return (part?.questions || []).filter((question) => this.askAnswer(part, question.id).trim())
				.length
		},

		askStoredAnswer(part, questionId) {
			return (part?.answers || []).find((answer) => answer.questionId === questionId)?.value || ""
		},

		/**
		 * Apply a click on one option.
		 *
		 * Single-select replaces the answer, which also lets a second click on the
		 * same button be a no-op rather than a toggle to empty — the question is
		 * required, so emptying it only disables the submit button.
		 * Multi-select toggles, and rebuilds the value in the order the options were
		 * offered rather than the order they were clicked, so the answer reads the way
		 * the question does.
		 */
		toggleAskOption(part, question, label) {
			if (!question?.multiSelect) {
				this.setAskAnswer(part, question.id, label)
				return
			}
			const chosen = new Set(this.askSelected(part, question))
			if (chosen.has(label)) chosen.delete(label)
			else chosen.add(label)
			const ordered = (question.options || []).map((option) => option.label).filter((item) =>
				chosen.has(item)
			)
			this.setAskAnswer(part, question.id, ordered.join(", "))
		},

		askReady(part) {
			return Boolean(part?.questions?.length) &&
				part.questions.every((question) => this.askAnswer(part, question.id).trim())
		},

		async submitAskUser(part) {
			if (
				this.streaming || part?.status !== "pending" ||
				this.pendingAskPart?.requestId !== part.requestId || !this.askReady(part)
			) return
			if (!this.model) {
				this.error = "没有可用模型，请先配置并启用至少一个渠道"
				return
			}
			const answers = part.questions.map((question) => ({
				questionId: question.id,
				value: this.askAnswer(part, question.id).trim(),
			}))
			this.stickToBottom()
			this.error = ""
			this.lastNotice = ""
			this.cancelReconnect()
			this.wsIntentionalClose = false
			const seq = ++this.sendSeq
			this.streaming = true
			if (!(await this.openSocketWithRetry(seq))) return
			if (this.sendSeq !== seq || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
				this.streaming = false
				return
			}
			this.streaming = true
			try {
				this.ws.send(JSON.stringify({
					type: "send",
					conversationId: this.currentId,
					model: this.model,
					systemPrompt: this.systemPrompt,
					reasoningEffort: this.reasoningEffort,
					askResponse: { requestId: part.requestId, answers },
				}))
				this.setConnection("online")
			} catch {
				this.streaming = false
				this.setNotice("回答未发送，请检查连接后重试")
			}
		},

		referenceAssetCanEdit(asset, index) {
			const outsideNewestFour = index < Math.max(0, this.selectedAssets.length - MAX_EDIT_SOURCES)
			return !outsideNewestFour && !(Number(asset?.size) > MAX_EDIT_SOURCE_BYTES)
		},

		referenceAssetBadge(asset, index) {
			const size = Number(asset?.size)
			if (this.referenceAssetCanEdit(asset, index) && (!Number.isFinite(size) || size <= 0)) {
				return "待校验"
			}
			return this.referenceAssetCanEdit(asset, index) ? "参考图" : "仅看图"
		},

		referenceAssetHint(asset, index) {
			const size = Number(asset?.size)
			if (index < Math.max(0, this.selectedAssets.length - MAX_EDIT_SOURCES)) {
				return `可供多模态模型查看；图生图只使用最近选择的 ${MAX_EDIT_SOURCES} 张候选图`
			}
			if (!Number.isFinite(size) || size <= 0) {
				return `随下一条消息发送；图生图时由后端校验是否不超过 ${
					formatBytes(MAX_EDIT_SOURCE_BYTES)
				}`
			}
			return size > MAX_EDIT_SOURCE_BYTES
				? `图片超过 ${formatBytes(MAX_EDIT_SOURCE_BYTES)}，可供多模态模型查看，但不能作为图生图源图`
				: "随下一条消息发送，可供模型查看或作为图生图源图"
		},

		toggleTheme() {
			this.setTheme(this.theme === "dark" ? "light" : "dark")
		},

		setTheme(theme) {
			this.theme = theme === "light" ? "light" : "dark"
			writePref("hm_theme", this.theme)
			this.applyTheme()
		},

		applyTheme() {
			document.documentElement.setAttribute("data-theme", this.theme)
			const darkLink = document.getElementById("hljs-dark")
			const lightLink = document.getElementById("hljs-light")
			if (darkLink && lightLink) {
				darkLink.disabled = this.theme === "light"
				lightLink.disabled = this.theme === "dark"
			}
			this.$nextTick(() => globalThis.lucide?.createIcons())
		},

		// ── Attachments ─────────────────────────────────────────────────────

		async chooseFiles(event) {
			const files = Array.from(event.target.files || [])
			event.target.value = ""
			if (!files.length || this.uploadingAssets || this.streaming || this.pendingComposer) return
			this.error = ""
			const rejected = []
			const accepted = []
			const budget = {
				count: this.selectedAssets.length,
				bytes: this.selectedAssets.reduce((sum, a) => sum + (Number(a.size) || 0), 0),
			}
			for (const file of files) {
				const reason = validateChatFile(file, budget)
				if (reason) rejected.push(reason)
				else accepted.push(file)
			}
			if (rejected.length) this.error = `已跳过 ${rejected.length} 个文件：${rejected.join("；")}`
			if (!accepted.length) return
			await this.uploadFiles(accepted)
		},

		/** Upload accepted files; one failure never discards the others. */
		async uploadFiles(files) {
			this.uploadingAssets = true
			try {
				const failures = await uploadFilesIndependently(
					files,
					async (file) => {
						const body = new FormData()
						body.append("file", file)
						const data = await apiChat("/api/chat/assets", { method: "POST", body })
						return data.asset
					},
					(asset) => {
						const normalized = normalizeComposerAsset(asset)
						if (!normalized || this.selectedAssets.some((item) => item.id === normalized.id)) return
						this.selectedAssets.push(normalized)
						this.saveDraft()
					},
				)
				this.recordUploadFailures(failures, files.length)
				return failures.length === 0
			} finally {
				this.uploadingAssets = false
			}
		},

		recordUploadFailures(failures, total) {
			if (!failures.length) return
			for (const { file, error } of failures) {
				this.uploadFailures.push({
					id: `${file.name}:${file.size}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`,
					name: file.name,
					file,
					message: error instanceof Error ? error.message : String(error),
				})
			}
			const names = failures.map(({ file }) => file.name).join("、")
			this.error = `上传失败（${failures.length}/${total}）：${names}。${
				this.uploadFailures[this.uploadFailures.length - 1].message
			} 可调用 retryFailedUploads() 重试。`
		},

		/** Remove one failed upload from the retry list. */
		dismissUploadFailure(id) {
			this.uploadFailures = this.uploadFailures.filter((item) => item.id !== id)
		},

		/** Retry a single failed upload. */
		async retryUpload(id) {
			const failure = this.uploadFailures.find((item) => item.id === id)
			if (!failure || this.uploadingAssets) return
			this.dismissUploadFailure(id)
			await this.uploadFiles([failure.file])
		},

		/** Retry every failed upload that is still pending. */
		async retryFailedUploads() {
			if (this.uploadingAssets || !this.uploadFailures.length) return
			const pending = this.uploadFailures.map((item) => item.file)
			this.uploadFailures = []
			await this.uploadFiles(pending)
		},

		removeSelectedAsset(id) {
			if (this.streaming || this.uploadingAssets || this.pendingComposer || this.pendingAskPart) {
				return
			}
			this.selectedAssets = this.selectedAssets.filter((asset) => asset.id !== id)
			this.saveDraft()
		},

		/**
		 * Reuse one image already present in the transcript as input to the next
		 * turn. The wire format stays the ordinary `assetIds` list: a vision model
		 * can inspect it, while an image tool can choose it as an edit source.
		 */
		addReferenceAsset(detail) {
			if (this.streaming) {
				this.toast("请先停止当前生成，再选择参考图")
				return
			}
			if (this.pendingAskPart) {
				this.toast("请先回答上方问题，再选择参考图")
				return
			}
			if (this.uploadingAssets) {
				this.toast("图片正在上传，请稍候")
				return
			}
			if (this.pendingComposer) {
				this.toast("正在等待服务器确认上一条消息")
				return
			}
			const assetId = typeof detail === "string" ? detail : detail?.assetId
			if (!assetId) return
			if (this.selectedAssets.some((asset) => asset.id === assetId)) {
				this.toast("这张图片已在参考图中")
				this.$nextTick(() => this.$refs.inputEl?.focus())
				return
			}
			if (this.selectedAssets.length >= MAX_ASSETS_PER_MESSAGE) {
				this.error = `单条消息最多选择 ${MAX_ASSETS_PER_MESSAGE} 张图片`
				return
			}
			let source
			for (const message of this.currentMessages) {
				const part = (message.content || []).find((candidate) =>
					candidate.type === "asset" && candidate.assetId === assetId &&
					candidate.mime?.startsWith("image/")
				)
				if (part) {
					source = part
					break
				}
			}
			if (!source) {
				this.error = "找不到这张图片，请刷新对话后重试"
				return
			}
			const selected = normalizeComposerAsset({
				id: source.assetId,
				kind: source.kind,
				mime: source.mime,
				name: source.name || (source.kind === "generated_image" ? "生成图片" : "参考图片"),
				url: source.url,
				prompt: source.prompt,
				reused: true,
			})
			if (!selected) {
				this.error = "这张图片不能作为参考图"
				return
			}
			this.selectedAssets.push(selected)
			this.error = ""
			this.saveDraft()
			this.toast("已加入参考图")
			this.$nextTick(() => this.$refs.inputEl?.focus())
		},

		// ── Composer ────────────────────────────────────────────────────────

		handleComposerKeydown(event) {
			// keyCode 229 and isComposing both mark an active IME composition:
			// committing a candidate with Enter must never send the message.
			if (event.key !== "Enter" || event.isComposing || event.keyCode === 229) return
			// Newline: Shift+Enter and Ctrl/Cmd+Enter (matches the composer hint).
			if (event.shiftKey || event.ctrlKey || event.metaKey) {
				event.preventDefault()
				const el = event.currentTarget
				const start = el.selectionStart ?? this.input.length
				const end = el.selectionEnd ?? start
				this.input = `${this.input.slice(0, start)}\n${this.input.slice(end)}`
				this.$nextTick(() => {
					el.selectionStart = el.selectionEnd = start + 1
					this.autoResize(el)
				})
				return
			}
			event.preventDefault()
			// While a question is outstanding, Enter answers it instead of sending a
			// message. This is the whole point of asking one question at a time: the
			// composer stays the only input, and its meaning is unambiguous because
			// exactly one question is waiting.
			if (this.answerActiveFromComposer()) return
			this.send()
		},

		/**
		 * What the send button does right now.
		 *
		 * The composer is the only input in every state, so the button has to mean
		 * three things: answer the outstanding question, submit a completed answer set,
		 * or send an ordinary message. Deriving it in one place keeps the label, the
		 * disabled state and the click handler from disagreeing.
		 */
		get composerAction() {
			const part = this.pendingAskPart
			if (!part) return "send"
			if (this.activeAskQuestion) return this.input.trim() ? "answer" : "answer-empty"
			return "submit"
		},

		get composerDisabled() {
			if (this.streaming || this.uploadingAssets || this.pendingComposer) return true
			switch (this.composerAction) {
				case "answer":
					return false
				case "answer-empty":
					return true
				case "submit":
					return !this.askReady(this.pendingAskPart)
				default:
					return !this.model || (!this.input.trim() && this.selectedAssets.length === 0)
			}
		},

		composerActionLabel() {
			switch (this.composerAction) {
				case "answer":
				case "answer-empty":
					return "提交这个回答"
				case "submit":
					return "回答完成，继续"
				default:
					return this.pendingComposer ? "等待服务器确认消息" : "发送消息（Enter）"
			}
		},

		/** Single click target for the send button, whatever it currently means. */
		composerSubmit() {
			if (this.composerDisabled) return
			if (this.composerAction === "submit") {
				void this.submitAskUser(this.pendingAskPart)
				return
			}
			if (this.answerActiveFromComposer()) return
			void this.send()
		},

		async send() {
			const text = this.input.trim()
			if (
				this.streaming || this.pendingComposer || this.pendingAskPart || this.uploadingAssets ||
				(!text && this.selectedAssets.length === 0)
			) {
				return
			}
			if (!this.model) {
				this.error = "没有可用模型，请先配置并启用至少一个渠道"
				return
			}
			// Snapshot before newConversation(): switching into the newly-created
			// conversation restores its (empty) draft and clears the visible composer.
			const selectedAssets = this.selectedAssets.slice()
			// Establish the conversation before clearing the composer. If creation
			// fails, the user's text and selected images remain exactly where they are.
			if (!this.currentConv && !(await this.newConversation())) return
			if (!this.currentConv || !this.currentId) return
			const draftConversationId = this.currentId
			const assetIds = selectedAssets.map((a) => a.id)
			this.input = ""
			this.selectedAssets = []
			this.saveDraft()
			// Sending is an explicit intent to follow the newest output.
			this.stickToBottom()
			// Persist before ws.send(): an immediate server frame can otherwise arrive
			// before the acknowledgement snapshot exists, and a refresh can lose it.
			this.persistPendingComposer({
				conversationId: draftConversationId,
				text,
				assets: selectedAssets,
				knownUserMessageIds: this.currentMessages
					.filter((message) => message.role === "user" && message.id)
					.map((message) => message.id),
			})
			const sent = await this.sendToCurrent(text, assetIds)
			if (!sent) this.restorePendingComposer()
		},

		persistPendingComposer(pending) {
			this.pendingComposer = pending
			try {
				writePref(this.pendingDraftKey(pending.conversationId), JSON.stringify(pending))
			} catch { /* unserializable snapshot: keep the in-memory recovery copy */ }
		},

		clearPendingComposer() {
			const conversationId = this.pendingComposer?.conversationId
			if (conversationId) removePref(this.pendingDraftKey(conversationId))
			this.pendingComposer = null
		},

		pendingComposerMatches(message) {
			const pending = this.pendingComposer
			if (
				!pending || !message || message.role !== "user" ||
				message.conversationId !== pending.conversationId
			) return false
			if (message.id && pending.knownUserMessageIds.includes(message.id)) return false
			if (plainText(message).trim() !== pending.text.trim()) return false
			const actual = assetIdsOf(message)
			const expected = pending.assets.map((asset) => asset.id)
			return actual.length === expected.length &&
				actual.every((id, index) => id === expected[index])
		},

		acknowledgePendingComposer(messages) {
			if (!this.pendingComposer) return false
			const list = Array.isArray(messages) ? messages : [messages]
			if (!list.some((message) => this.pendingComposerMatches(message))) return false
			this.clearPendingComposer()
			return true
		},

		restorePendingComposer() {
			const pending = this.pendingComposer
			if (!pending) return
			this.clearPendingComposer()
			this.restoreUnsentComposer(pending.conversationId, pending.text, pending.assets)
		},

		restoreUnsentComposer(conversationId, text, assets) {
			const restoredAssets = normalizeComposerAssets(assets)
			if (this.currentId === conversationId) {
				if (text && !this.input.trim()) this.input = text
				else if (text && !this.input.includes(text)) this.input = `${text}\n${this.input}`.trim()
				this.selectedAssets = normalizeComposerAssets([
					...restoredAssets,
					...this.selectedAssets,
				])
				this.saveDraft(conversationId)
				this.$nextTick(() => {
					this.autoResize(this.$refs.inputEl)
					this.$refs.inputEl?.focus()
				})
				return
			}
			// The user switched conversations while connection attempts were pending.
			// Preserve the unsent turn in its original draft without disturbing the
			// composer they are currently looking at.
			writePref(
				this.draftKey(conversationId),
				JSON.stringify({
					input: text,
					selectedAssets: restoredAssets,
				}),
			)
		},

		async sendToCurrent(text, assetIds = []) {
			if (this.streaming || (!text.trim() && assetIds.length === 0)) return false
			if (!this.model) {
				this.error = "没有可用模型，请先配置并启用至少一个渠道"
				return false
			}
			if (!this.currentConv && !(await this.newConversation())) return false
			if (!this.currentConv) return false
			this.error = ""
			this.lastNotice = ""
			this.cancelReconnect()
			this.wsIntentionalClose = false
			const seq = ++this.sendSeq
			this.streaming = true
			const payload = {
				type: "send",
				conversationId: this.currentConv.id,
				model: this.model,
				systemPrompt: this.systemPrompt,
				reasoningEffort: this.reasoningEffort,
				text: text.trim(),
				assetIds,
			}
			if (!(await this.openSocketWithRetry(seq))) return false
			// Stop (or a newer send) may have superseded this attempt while we
			// awaited CONNECTING — do not deliver a send the user already cancelled.
			if (this.sendSeq !== seq) return false
			if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
				this.streaming = false
				return false
			}
			// A retried attempt cleared the gate via settleFail; re-arm it.
			this.streaming = true
			try {
				this.ws.send(JSON.stringify(payload))
			} catch {
				this.streaming = false
				this.setNotice("消息未发送，请检查连接后重试")
				return false
			}
			this.setConnection("online")
			this.$nextTick(() => this.autoResize(this.$refs.inputEl))
			return true
		},

		/** Bounded connect attempts with backoff for one send. */
		async openSocketWithRetry(seq) {
			for (let attempt = 1; attempt <= SEND_CONNECT_ATTEMPTS; attempt++) {
				try {
					await this.connectSocket()
					return this.sendSeq === seq
				} catch {
					if (this.sendSeq !== seq) return false
					if (attempt === SEND_CONNECT_ATTEMPTS) {
						this.streaming = false
						this.setNotice("连接服务器失败，请检查网络或服务状态后重试")
						return false
					}
					this.setNotice(
						`连接失败，正在重试…（第 ${attempt}/${SEND_CONNECT_ATTEMPTS - 1} 次）`,
					)
					await delay(reconnectDelay(attempt))
					if (this.sendSeq !== seq) return false
				}
			}
			return false
		},

		connectSocket() {
			if (this.ws && this.ws.readyState === WebSocket.OPEN) return
			if (this.wsOpening) return this.wsOpening
			const proto = location.protocol === "https:" ? "wss:" : "ws:"
			this.ws = new WebSocket(`${proto}//${location.host}/api/chat/message`)
			this.wsOpening = new Promise((resolve, reject) => {
				let settled = false
				const settleOpen = () => {
					if (settled) return
					settled = true
					this.wsOpening = null
					resolve()
				}
				const settleFail = (message) => {
					if (settled) return
					settled = true
					this.wsOpening = null
					this.streaming = false
					reject(new Error(message))
				}
				this.ws.onopen = () => settleOpen()
				this.ws.onmessage = (event) => this.receiveFrame(event.data)
				this.ws.onerror = () => {
					// onclose follows and drives reconnect/status messaging.
					settleFail("WebSocket 连接失败")
				}
				this.ws.onclose = () => {
					const live = this.streaming
					this.ws = null
					// Pre-open close (e.g. stopStream) must settle the attempt.
					if (!settled) settleFail("连接在建立前已关闭")
					else {
						this.wsOpening = null
						// Mid-stream disconnect must re-enable send.
						this.streaming = false
						this.onSocketClosed(live)
					}
				}
			})
			return this.wsOpening
		},

		// ── Reconnect & Resync ──────────────────────────────────────────────

		/** Reuses the error banner for connection notices (no extra markup). */
		setNotice(message) {
			if (this.lastNotice && this.error === this.lastNotice) this.error = ""
			this.lastNotice = message
			if (message) this.error = message
		},

		setConnection(state, message = "") {
			this.connection = state
			this.setNotice(message)
		},

		cancelReconnect() {
			if (this.reconnect.timer !== null) {
				clearTimeout(this.reconnect.timer)
				this.reconnect.timer = null
			}
			this.reconnect.attempt = 0
		},

		onSocketClosed(wasStreaming) {
			// Server state is authoritative from here; drop buffered deltas.
			this.discardAllDeltas()
			const intentional = this.wsIntentionalClose
			this.wsIntentionalClose = false
			if (intentional || !wasStreaming) {
				this.setConnection("idle")
				return
			}
			// The backend keeps the run detached from the socket, so recover by
			// reconnecting with bounded backoff and re-reading the conversation.
			this.scheduleReconnect()
		},

		scheduleReconnect() {
			if (this.reconnect.timer !== null || this.reconnect.active) return
			if (this.reconnect.attempt >= RECONNECT_MAX_ATTEMPTS) {
				this.setConnection("failed", "重连失败，请手动刷新页面")
				// Best effort: the answer may already be persisted server-side.
				this.resyncCurrentConversation()
				return
			}
			const attempt = ++this.reconnect.attempt
			const wait = reconnectDelay(attempt)
			this.setConnection(
				"reconnecting",
				`连接已断开，正在重连…（第 ${attempt}/${RECONNECT_MAX_ATTEMPTS} 次，约 ${
					(wait / 1000).toFixed(1)
				} 秒后）`,
			)
			this.reconnect.timer = setTimeout(() => {
				this.reconnect.timer = null
				this.runReconnect()
			}, wait)
		},

		async runReconnect() {
			if (this.reconnect.active) return
			this.reconnect.active = true
			let opened = false
			try {
				await this.connectSocket()
				opened = true
			} catch { /* handled below */ }
			this.reconnect.active = false
			if (!opened) {
				this.scheduleReconnect()
				return
			}
			this.reconnect.attempt = 0
			this.setConnection("online")
			this.toast("已重连")
			await this.resyncCurrentConversation()
		},

		/** Manual retry entry point after the reconnect budget is exhausted. */
		retryConnection() {
			this.cancelReconnect()
			this.setConnection("reconnecting", "正在重新连接…")
			this.runReconnect()
		},

		/**
		 * Re-read the conversation after a drop so messages and content produced
		 * while the socket was down are recovered, polling briefly while a
		 * detached run is still writing.
		 */
		async resyncCurrentConversation() {
			const id = this.currentId
			if (!id || this.resyncing) return
			this.resyncing = true
			const generation = this.convGeneration
			try {
				for (let poll = 0; poll < RESYNC_MAX_POLLS; poll++) {
					let data
					try {
						data = await apiChat(`/api/chat/conversations/${encodeURIComponent(id)}`)
					} catch (err) {
						if (isAbortError(err)) return
						this.setNotice(`补拉对话失败：${err.message}`)
						return
					}
					if (generation !== this.convGeneration || this.currentId !== id) return
					if (!this.applyRemoteConversation(data.conversation)) {
						if (this.connection !== "failed") this.setNotice("")
						return
					}
					await delay(RESYNC_POLL_INTERVAL_MS)
					if (generation !== this.convGeneration || this.currentId !== id) return
					// A live socket took over the run again; polling is redundant.
					if (this.streaming) return
				}
				if (this.pendingComposer?.conversationId === id) {
					this.restorePendingComposer()
					this.setNotice("消息未被服务器确认，已恢复到输入框，请检查连接后重试")
				} else {
					this.setNotice("生成仍在后台进行，请稍后刷新页面查看完整结果")
				}
			} finally {
				this.resyncing = false
			}
		},

		/**
		 * Merge server-owned conversation content without clobbering local
		 * composer/settings state. Returns true while a run still looks active.
		 */
		applyRemoteConversation(conv) {
			if (!conv) return false
			const next = normalizeConversation(conv)
			this.acknowledgePendingComposer(next.messages)
			if (this.currentConv && this.currentConv.id === next.id) {
				this.currentConv.title = next.title
				this.currentConv.updatedAt = next.updatedAt
				this.currentConv.messages = next.messages
			} else {
				this.currentConv = next
			}
			this.upsertConversation(this.currentConv)
			this.autoScrollIfSticky()
			return next.messages.some((m) => m.status === "streaming") ||
				this.pendingComposer?.conversationId === next.id
		},

		// ── Server Frames ───────────────────────────────────────────────────

		/** Parse defensively: a malformed frame must not break the stream. */
		receiveFrame(raw) {
			let parsed = null
			try {
				parsed = JSON.parse(raw)
			} catch {
				this.reportFrameError()
				return
			}
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				this.reportFrameError()
				return
			}
			try {
				this.handleServerEvent(parsed)
			} catch (err) {
				console.error("chat event handling failed", err)
				this.reportFrameError()
			}
		},

		/** Visible but rate-limited so a bad-frame burst cannot flood the UI. */
		reportFrameError() {
			this.badFrames += 1
			const now = Date.now()
			if (now - this.badFrameNotifiedAt < BAD_FRAME_NOTICE_MS) return
			this.badFrameNotifiedAt = now
			this.error = `已忽略 ${this.badFrames} 条无法解析的服务端消息；若回复显示不完整，请刷新页面`
		},

		handleServerEvent(event) {
			if (event.type === "conversation") {
				this.currentConv = mergeConversationPage(this.currentConv, event.conversation)
				this.currentId = this.currentConv.id
				this.upsertConversation(this.currentConv)
			} else if (event.type === "message") {
				this.flushDeltas()
				this.acknowledgePendingComposer(event.message)
				this.mergeMessage(event.message)
			} else if (event.type === "delta") {
				// Batched: applying every frame directly re-renders the whole list.
				this.queueDelta(event.messageId, event.text, "text")
				return
			} else if (event.type === "reasoning_delta") {
				this.queueDelta(event.messageId, event.text, "reasoning")
				return
			} else if (event.type === "done") {
				this.discardDeltas(event.message?.id)
				this.mergeMessage(event.message)
				this.streaming = false
				this.clearPendingComposer()
				this.cancelReconnect()
				if (event.message.status === "error") {
					this.error ||= "生成失败：请检查渠道状态或稍后重试"
				} else if (this.hasPendingAsk(event.message)) {
					this.toast("等待你的回答")
					this.$nextTick(() => {
						document.querySelector(
							".ask-user-dock .ask-user-option, .ask-user-dock textarea",
						)?.focus()
					})
				} else {
					this.toast("完成")
				}
			} else if (event.type === "stopped") {
				this.discardDeltas(event.message?.id)
				if (event.message) this.mergeMessage(event.message)
				this.streaming = false
				this.clearPendingComposer()
				this.cancelReconnect()
				this.toast("已停止")
			} else if (event.type === "error") {
				this.flushDeltas()
				// Before the user-message event, an error means validation failed and
				// nothing was persisted. Restore the exact composer snapshot. Once that
				// event has arrived pendingComposer is already null, so an upstream
				// generation error cannot create a duplicate draft.
				this.restorePendingComposer()
				this.error = event.message || "生成失败，请稍后重试"
				this.streaming = false
				this.cancelReconnect()
			} else if (event.type === "asset") {
				this.appendAssetPart(event.messageId, event.asset, event.generationId)
			}
			this.autoScrollIfSticky()
		},

		/**
		 * Place a generated image into the message that is still being written.
		 *
		 * The model may call the image tool part-way through an answer, so the asset
		 * has to land between the text that precedes it and the text that follows.
		 * Waiting for the terminal frame instead would leave the reader watching
		 * prose that refers to a picture which is not on screen yet.
		 *
		 * Buffered deltas are flushed first so the text generated before the image
		 * is committed ahead of it; anything that arrives afterwards starts a new
		 * text run, because `flushDeltas` extends only the trailing part.
		 */
		appendAssetPart(messageId, asset, generationId) {
			if (!asset) return
			if (!messageId) {
				this.toast("图片已生成")
				return
			}
			this.flushDeltas()
			const msg = this.currentMessages.find((m) => m.id === messageId)
			if (!msg || !Array.isArray(msg.content)) return
			// The terminal frame re-sends the whole content, so this must be
			// idempotent or a resumed run would show the same image twice.
			if (msg.content.some((part) => part.type === "asset" && part.assetId === asset.id)) return
			const placeholderAt = generationId
				? msg.content.findIndex((part) =>
					part.type === "image_generation" && part.generationId === generationId
				)
				: -1
			// Taken from the placeholder this replaces, which is the only thing here
			// that knows an edit was asked for. The server persists the same flag on
			// the finished part, so carrying it keeps local state equal to what the
			// terminal frame will deliver instead of briefly disagreeing with it.
			const editing = placeholderAt >= 0 && Boolean(msg.content[placeholderAt].editing)
			this.toast(editing ? "图片已修改" : "图片已生成")
			const image = {
				type: "asset",
				assetId: asset.id,
				kind: asset.kind,
				mime: asset.mime,
				name: asset.name,
				url: asset.url,
				prompt: asset.prompt,
				...(editing ? { editing: true } : {}),
			}
			if (placeholderAt >= 0) msg.content.splice(placeholderAt, 1, image)
			else msg.content.push(image)
		},

		queueDelta(messageId, text, type = "text") {
			if (!messageId || typeof text !== "string" || !text) return
			const entries = deltaBuffer.get(messageId) || []
			const tail = entries[entries.length - 1]
			if (tail?.type === type) tail.text += text
			else entries.push({ type, text })
			deltaBuffer.set(messageId, entries)
			if (deltaTimer !== null) return
			deltaTimer = setTimeout(() => {
				deltaTimer = null
				this.flushDeltas()
			}, DELTA_FLUSH_MS)
		},

		flushDeltas() {
			clearDeltaTimer()
			if (deltaBuffer.size === 0) return
			const batch = Array.from(deltaBuffer.entries())
			deltaBuffer.clear()
			let applied = false
			for (const [messageId, entries] of batch) {
				const msg = this.currentMessages.find((m) => m.id === messageId)
				if (!msg) continue
				for (const entry of entries) {
					// Extend only a trailing part of the same type. Images and transitions
					// between reasoning and answer text must stay in event order.
					const tail = msg.content[msg.content.length - 1]
					let part = tail && tail.type === entry.type ? tail : null
					if (!part) {
						part = { type: entry.type, text: "" }
						msg.content.push(part)
					}
					part.text += entry.text
				}
				applied = true
			}
			if (applied) this.autoScrollIfSticky()
		},

		/** Terminal frames carry authoritative content; buffered text is stale. */
		discardDeltas(messageId) {
			if (!messageId) {
				this.flushDeltas()
				return
			}
			deltaBuffer.delete(messageId)
			this.flushDeltas()
		},

		discardAllDeltas() {
			clearDeltaTimer()
			deltaBuffer.clear()
		},

		mergeMessage(message) {
			if (!this.currentConv || !message) return
			const msg = normalizeMessage(message)
			const idx = this.currentConv.messages.findIndex((m) => m.id === msg.id)
			if (idx >= 0) this.currentConv.messages.splice(idx, 1, msg)
			else this.currentConv.messages.push(msg)
			for (const part of msg.content || []) {
				if (part.type === "ask_user" && part.status === "answered") {
					const next = { ...this.askDrafts }
					delete next[part.requestId]
					this.askDrafts = next
				}
			}
			this.upsertConversation(this.currentConv)
		},

		stopStream() {
			// Live open socket: request server abort and keep `streaming` true until
			// terminal `stopped`/`done`/`error` or socket close/error (do not
			// optimistically re-enable send on a still-finalizing run).
			// CONNECTING / missing / closed: stop cannot abort a live run — clear
			// the send block and drop a still-opening socket so a pending
			// sendToCurrent (awaiting connectSocket) will not emit after open.
			this.sendSeq += 1
			this.wsIntentionalClose = true
			this.cancelReconnect()
			const socket = this.ws
			if (!socket || socket.readyState !== WebSocket.OPEN) {
				this.streaming = false
				if (socket && socket.readyState === WebSocket.CONNECTING) {
					try {
						socket.close()
					} catch {
						/* ignore */
					}
				}
				return
			}
			try {
				// conversationId lets the server abort a run detached by a reconnect.
				socket.send(JSON.stringify({ type: "stop", conversationId: this.currentId || undefined }))
				if (this.pendingComposer) {
					// A stop can win before the server emits its first message. In that
					// case no terminal event exists, so use the same bounded REST resync
					// that resolves a disconnected send and restores an unpersisted draft.
					this.streaming = false
					void this.resyncCurrentConversation()
				}
			} catch {
				this.streaming = false
			}
		},

		async retryLastMessage() {
			if (this.streaming || !this.currentConv) return
			if (!this.model) {
				this.error = "没有可用模型，请先配置并启用至少一个渠道"
				return
			}
			// An ask-response message is stored like any other user turn but was never
			// typed into the composer, and it is not rendered as one either. Retrying it
			// would resend the joined answer labels as a fresh ordinary message — text
			// the user never wrote, forked from a turn they cannot see. Skip past it to
			// the last message they actually composed.
			const prev = [...this.currentMessages].reverse().find((message) =>
				message.role === "user" && !this.isAskResponseMessage(message)
			)
			if (!prev) {
				this.error = "没有可重试的用户消息"
				return
			}
			try {
				const data = await apiChat(
					`/api/chat/conversations/${encodeURIComponent(this.currentConv.id)}/fork`,
					{
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							messageId: prev.id,
							includeMessage: false,
							title: `${this.currentConv?.title || "对话"} · retry`,
						}),
					},
				)
				this.upsertConversation(data.conversation)
				await this.switchConversation(data.conversation.id, data.conversation)
				await this.sendToCurrent(plainText(prev), assetIdsOf(prev))
			} catch (err) {
				if (!isAbortError(err)) this.error = `重试失败：${err.message}`
			}
		},

		openMessageEditor(idx) {
			const source = this.currentMessages[idx]
			if (!source || this.streaming) return
			this.editor = { open: true, idx, text: plainText(source), role: source.role, saving: false }
			this.$nextTick(() => this.$refs.editorEl?.focus())
		},

		closeMessageEditor() {
			if (!this.editor.saving) {
				this.editor = { open: false, idx: -1, text: "", role: "user", saving: false }
				this.$nextTick(() => this.$refs.inputEl?.focus())
			}
		},

		trapEditorFocus(event) {
			window.trapFocus(event, this.$refs.editorModal)
		},

		async submitMessageEdit() {
			if (!this.editor.text.trim()) return
			const source = this.currentMessages[this.editor.idx]
			if (!source || this.streaming) return
			this.editor.saving = true
			try {
				const includeMessage = source.role !== "user"
				const data = await apiChat(
					`/api/chat/conversations/${encodeURIComponent(this.currentConv.id)}/fork`,
					{
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							messageId: source.id,
							includeMessage,
							replacementText: includeMessage ? this.editor.text.trim() : undefined,
							title: `${this.currentConv?.title || "对话"} · edit`,
						}),
					},
				)
				const editedText = this.editor.text.trim()
				const editedAssets = assetIdsOf(source)
				this.editor = { open: false, idx: -1, text: "", role: "user", saving: false }
				this.upsertConversation(data.conversation)
				await this.switchConversation(data.conversation.id, data.conversation)
				if (source.role === "user") await this.sendToCurrent(editedText, editedAssets)
				else this.toast("已分叉")
			} catch (err) {
				this.editor.saving = false
				if (!isAbortError(err)) this.error = `编辑失败：${err.message}`
			}
		},

		async forkMessage(idx) {
			const source = this.currentMessages[idx]
			if (!source || this.streaming) return
			try {
				const data = await apiChat(
					`/api/chat/conversations/${encodeURIComponent(this.currentConv.id)}/fork`,
					{
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							messageId: source.id,
							includeMessage: true,
							title: `${this.currentConv?.title || "对话"} · fork`,
						}),
					},
				)
				this.upsertConversation(data.conversation)
				await this.switchConversation(data.conversation.id, data.conversation)
			} catch (err) {
				if (!isAbortError(err)) this.error = `分叉失败：${err.message}`
			}
		},

		async deleteMsg(idx) {
			const source = this.currentMessages[idx]
			if (!source || !this.currentConv || this.streaming) return
			try {
				const data = await apiChat(
					`/api/chat/conversations/${encodeURIComponent(this.currentConv.id)}/messages/${
						encodeURIComponent(source.id)
					}`,
					{ method: "DELETE" },
				)
				this.currentConv = normalizeConversation(data.conversation)
				this.upsertConversation(this.currentConv)
				this.toast("已删除")
			} catch (err) {
				if (!isAbortError(err)) this.error = `删除消息失败：${err.message}`
			}
		},

		copyMsg(msg) {
			copyText(plainText(msg)).then(() => this.toast("已复制"))
		},

		messageHtml(msg) {
			return renderMessage(msg)
		},

		/** Images in one message become ordinary actions below that message. */
		messageImageAssets(msg) {
			return (msg?.content || []).filter((part) =>
				part.type === "asset" && part.assetId && part.mime?.startsWith("image/")
			)
		},

		// ── Scrolling ───────────────────────────────────────────────────────

		/** Track whether the reader is parked at the bottom of the transcript. */
		bindScrollTracking() {
			const el = this.$refs.msgContainer
			if (!el || this.scrollBound) return
			this.scrollBound = true
			el.addEventListener("scroll", () => {
				this.atBottom = isNearBottom(el)
				if (this.atBottom) this.pendingBelow = false
				this.syncJumpButton()
			}, { passive: true })
		},

		scrollToBottom() {
			const el = this.$refs.msgContainer
			if (el) el.scrollTop = el.scrollHeight
		},

		/** Follow new output only while the reader has not scrolled up. */
		autoScrollIfSticky() {
			this.$nextTick(() => {
				const el = this.$refs.msgContainer
				if (!el) return
				if (this.atBottom) {
					el.scrollTop = el.scrollHeight
					this.pendingBelow = false
				} else {
					this.pendingBelow = true
				}
				this.syncJumpButton()
			})
		},

		stickToBottom() {
			this.atBottom = true
			this.pendingBelow = false
			this.$nextTick(() => {
				this.scrollToBottom()
				this.syncJumpButton()
			})
		},

		/** "回到最新": jump back to the newest output. */
		jumpToLatest() {
			this.atBottom = true
			this.pendingBelow = false
			const el = this.$refs.msgContainer
			if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" })
			this.syncJumpButton()
		},

		/**
		 * Floating "回到最新" control. Injected here (instead of chat.html) and
		 * styled with the existing `.toast` pill so no new markup or CSS class is
		 * required; `pendingBelow` / `jumpToLatest()` are the JS-level API.
		 */
		ensureJumpButton() {
			if (this.jumpEl) return this.jumpEl
			const el = document.createElement("button")
			el.type = "button"
			el.className = "toast"
			el.textContent = "回到最新 ↓"
			el.title = "回到最新消息"
			el.setAttribute("aria-label", "回到最新消息")
			el.style.bottom = "150px"
			el.style.cursor = "pointer"
			el.style.display = "none"
			el.addEventListener("click", () => this.jumpToLatest())
			document.body.appendChild(el)
			this.jumpEl = el
			return el
		},

		syncJumpButton() {
			const show = this.pendingBelow && !this.atBottom && this.currentMessages.length > 0
			// Do not materialize the control until it is actually needed.
			if (!show && !this.jumpEl) return
			this.ensureJumpButton().style.display = show ? "block" : "none"
		},

		/**
		 * Grow the composer to fit its content.
		 *
		 * The height is measured with the transition suppressed, because the measuring
		 * step itself writes a height: with `height: auto` mid-measure the browser would
		 * start animating toward that intermediate value and every keystroke would
		 * produce a visible flinch. The real value is written on the next frame with the
		 * transition restored, so the growth animates from the previous height to the
		 * new one — one movement, matching the island expanding around it.
		 */
		autoResize(el) {
			if (!el) return
			const maxHeight = 144
			const previous = el.style.height
			el.style.transition = "none"
			el.style.height = "auto"
			// Read once, while the box is auto-sized: this is the only moment
			// `scrollHeight` reports the content's own height rather than whatever height
			// was just written to the element.
			const measured = el.scrollHeight
			el.style.height = previous
			// Force the restored height to be committed before the animated one lands,
			// or the browser coalesces both writes and there is nothing to animate from.
			void el.offsetHeight
			el.style.transition = ""
			el.style.height = `${Math.min(measured, maxHeight)}px`
			el.style.overflowY = measured > maxHeight ? "auto" : "hidden"
		},

		formatTime(ts) {
			if (!ts) return ""
			return new Date(ts).toLocaleString("zh-CN", { hour: "2-digit", minute: "2-digit" })
		},

		toast(message) {
			this.toastMsg = message
			setTimeout(() => this.toastMsg = "", 1400)
		},
	}
}

function isNearBottom(el) {
	return el.scrollHeight - el.scrollTop - el.clientHeight <= STICKY_BOTTOM_PX
}

function normalizeConversation(conv) {
	return {
		...conv,
		systemPrompt: conv?.systemPrompt || "",
		reasoningEffort: ["low", "medium", "high"].includes(conv?.reasoningEffort)
			? conv.reasoningEffort
			: "medium",
		messages: Array.isArray(conv?.messages) ? conv.messages.map(normalizeMessage) : [],
	}
}

/**
 * Fold a server `conversation` payload into the copy already on screen.
 *
 * The socket sends a bounded tail of the history (the most recent page), not the
 * whole thread. Assigning it over the current conversation therefore truncated
 * the visible transcript the moment a thread grew past one page: everything
 * older vanished on send and only came back when the conversation was reopened,
 * which reads as data loss even though the messages were never gone from disk.
 *
 * Messages already held that the page does not mention are kept, in place, and
 * the page's own entries are applied in the order the server sent them. The
 * page wins on conflict — it is the authoritative copy of what it contains.
 * Conversation-level fields (title and model) come from the incoming payload
 * for the same reason.
 */
function mergeConversationPage(current, incoming) {
	const page = normalizeConversation(incoming)
	// A different conversation is a switch, not a page of the current one.
	if (!current || !current.id || current.id !== page.id) return page

	const existing = Array.isArray(current.messages) ? current.messages : []
	const pageById = new Map()
	for (const msg of page.messages) {
		if (msg && msg.id !== undefined && msg.id !== null) pageById.set(msg.id, msg)
	}

	const merged = []
	const taken = new Set()
	for (const msg of existing) {
		const id = msg?.id
		// An id-less local message cannot be matched, so it is preserved as-is
		// rather than dropped.
		if (id === undefined || id === null) {
			merged.push(msg)
			continue
		}
		if (pageById.has(id)) {
			merged.push(pageById.get(id))
			taken.add(id)
		} else {
			merged.push(msg)
		}
	}
	// Anything in the page we had not seen yet is newer, so it goes after.
	for (const msg of page.messages) {
		const id = msg?.id
		if (id === undefined || id === null) {
			merged.push(msg)
			continue
		}
		if (!taken.has(id)) merged.push(msg)
	}

	return { ...page, messages: merged }
}

function normalizeMessage(msg) {
	return {
		...msg,
		content: Array.isArray(msg?.content)
			? msg.content
			: [{ type: "text", text: String(msg?.content || "") }],
		status: msg?.status || "complete",
		streaming: msg?.status === "streaming",
		timestamp: msg?.createdAt ?? msg?.timestamp ?? Date.now(),
	}
}

function plainText(msg) {
	return (msg?.content || [])
		.filter((p) => p.type === "text")
		.map((p) => p.text)
		.join("")
}

function assetIdsOf(msg) {
	return (msg?.content || [])
		.filter((p) => p.type === "asset" && p.assetId)
		.map((p) => p.assetId)
}

function previewMessages(messages) {
	const last = [...messages].reverse().find((m) => plainText(m).trim())
	return last ? plainText(last).slice(0, 80) : ""
}

// ── Message Rendering ───────────────────────────────────────────────────────
//
// Alpine re-evaluates `messageHtml` for every message on any reactive change,
// so completed messages are memoized: only the message that actually changed
// pays for markdown parsing and highlighting.

const RENDER_CACHE_LIMIT = 200
const renderCache = new Map()

/** Cheap non-cryptographic digest (djb2) so equal-length edits still differ. */
function hashText(text) {
	let hash = 5381
	for (let i = 0; i < text.length; i++) hash = (hash * 33 ^ text.charCodeAt(i)) >>> 0
	return hash.toString(36)
}

function messageSignature(msg) {
	let sig = `${msg.role}|${msg.status || ""}`
	for (const part of msg.content || []) {
		if (part.type === "text") {
			const text = part.text || ""
			// Length plus digest: appended deltas and in-place edits both change it.
			sig += `|t${text.length}:${hashText(text)}`
		} else if (part.type === "reasoning") {
			const text = part.text || ""
			sig += `|r${text.length}:${hashText(text)}`
		} else if (part.type === "asset") {
			// The prompt is rendered, so it has to key the cache: an asset gaining a
			// description without the id changing would otherwise render stale. So does
			// `editing`, which adds the edited caption.
			sig += `|a${part.assetId || part.url || ""}:${part.mime || ""}:${part.prompt || ""}:${
				part.editing ? "e" : ""
			}`
		} else if (part.type === "image_generation") {
			// `editing` changes the rendered wording, so it keys the cache too.
			sig += `|g${part.generationId || ""}:${part.status || ""}:${part.prompt || ""}:${
				part.message || ""
			}:${part.editing ? "e" : ""}`
		} else if (part.type === "ask_user") {
			// `questions` keys the cache because the card renders their labels,
			// descriptions and multi-select state. A re-sent part whose requestId and
			// status are unchanged but whose questions differ would otherwise keep
			// rendering from the stale copy.
			sig += `|q${part.requestId || ""}:${part.status || ""}:${
				JSON.stringify(part.questions || [])
			}:${JSON.stringify(part.answers || [])}`
		} else {
			sig += `|${part.type}:${part.message || ""}`
		}
	}
	return sig
}

/**
 * Keep a live reasoning trace compact while it is still useful as a glanceable
 * summary. Once it grows past this point the stable label is less distracting
 * than continuously reflowing a long internal trace.
 */
const LONG_REASONING_CHARS = 160

function reasoningLiveSummary(text) {
	const summary = String(text || "")
		.replace(/```[\s\S]*?```/g, " 代码片段 ")
		.replace(/[*_`#>\[\]]/g, "")
		.replace(/\s+/g, " ")
		.trim()
	return summary || "正在思考"
}

function renderMessage(msg) {
	const signature = messageSignature(msg)
	const key = msg.id || signature
	const cached = renderCache.get(key)
	if (cached && cached.signature === signature) return cached.html
	const html = []
	const content = msg.content || []
	const hasVisibleOutput = content.some((part) =>
		(part.type === "text" || part.type === "reasoning") ? Boolean(part.text) : true
	)
	if (msg.role === "assistant" && msg.streaming && !hasVisibleOutput) {
		html.push(
			'<div class="reasoning-flow reasoning-placeholder is-live" role="status"><span>正在思考</span></div>',
		)
	}
	for (const [partIndex, part] of content.entries()) {
		if (part.type === "text") {
			html.push(
				msg.role === "assistant"
					? marked.parse(part.text || "")
					: `<p>${escHtml(part.text || "")}</p>`,
			)
		} else if (part.type === "reasoning") {
			const reasoning = part.text || ""
			const longReasoning = reasoning.length > LONG_REASONING_CHARS
			const reasoningId = `${msg.id || "message"}:${partIndex}`
			// The message remains `streaming` while answer text is arriving. Reasoning
			// is live only until a later visible part appears; at the first answer
			// token its label must settle immediately instead of claiming it is still
			// thinking for the duration of the whole reply.
			const reasoningLive = msg.streaming &&
				!content.slice(partIndex + 1).some((later) =>
					(later.type === "text" || later.type === "reasoning") ? Boolean(later.text) : true
				)
			const label = reasoningLive
				? (longReasoning ? "正在思考" : reasoningLiveSummary(reasoning))
				: "思考完成"
			html.push(
				`<details class="reasoning-flow reasoning-disclosure${
					reasoningLive ? " is-live" : " is-complete"
				}${longReasoning ? " is-long" : ""}" data-reasoning-id="${escAttr(reasoningId)}"${
					openReasoningIds.has(reasoningId) ? " open" : ""
				}><summary><span class="reasoning-label">${
					escHtml(label)
				}</span><span class="reasoning-chevron" aria-hidden="true"></span></summary><div class="reasoning-content">${
					marked.parse(reasoning)
				}</div></details>`,
			)
		} else if (part.type === "asset") {
			if (part.mime?.startsWith("image/")) {
				// A generated image carries the prompt it came from. That is a real
				// description of the picture, so it belongs in `alt`, where a filename
				// like "generated.png" tells a screen-reader user nothing at all.
				const described = part.prompt || part.name || "image"
				// An edited picture says so on the picture itself. The distinction only
				// existed on the in-flight placeholder, which is replaced the instant the
				// image arrives — so after a reload, or once the toast had gone, an edit
				// and a brand-new picture were identical. That matters because the way an
				// edit fails is by returning a plausible but unrelated new image, and this
				// caption is the only place a reader could notice.
				const caption = part.editing
					? '<figcaption class="asset-edited">已按你的要求修改</figcaption>'
					: ""
				html.push(
					`<figure class="asset-figure"><img src="${escAttr(part.url)}" alt="${
						escAttr(described)
					}" loading="lazy">${caption}</figure>`,
				)
			} else {
				html.push(
					`<p><a href="${escAttr(part.url)}" target="_blank" rel="noopener noreferrer">${
						escHtml(part.name || part.mime)
					}</a></p>`,
				)
			}
		} else if (part.type === "image_generation") {
			const failed = part.status === "failed"
			const editing = Boolean(part.editing)
			const title = failed
				? (editing ? "图片修改未完成" : "图片生成未完成")
				: (editing ? "正在修改图片" : "正在生成图片")
			if (failed) {
				html.push(
					`<div class="image-generation-failure" role="status"><span class="image-generation-failure-icon" aria-hidden="true">!</span><span class="image-generation-failure-copy"><strong>${
						escHtml(title)
					}</strong><small>${escHtml(part.message || "请稍后重试")}</small></span></div>`,
				)
			} else {
				html.push(
					`<figure class="image-generation-card is-generating" role="status" aria-label="${
						escAttr(title)
					}"><div class="image-generation-preview"><span class="image-generation-status"><span class="image-generation-spinner" aria-hidden="true"></span>${
						escHtml(title)
					}</span></div></figure>`,
				)
			}
		} else if (part.type === "error") {
			html.push(`<p class="message-error">${escHtml(part.message)}</p>`)
		}
	}
	// Markdown is rendered first and sanitized after — never the other way round.
	const sanitized = sanitizeHtml(html.join(""))
	if (renderCache.size >= RENDER_CACHE_LIMIT) {
		const oldest = renderCache.keys().next().value
		renderCache.delete(oldest)
	}
	renderCache.set(key, { signature, html: sanitized })
	return sanitized
}

/**
 * Normalize a URL for inspection.
 *
 * Control characters and whitespace are stripped because they can hide a scheme
 * (`java\tscript:`), and backslashes are folded to forward slashes because
 * browsers resolve `/\evil.com` to a foreign origin.
 */
function normalizeUrlForCheck(value) {
	return String(value ?? "").replace(/[\u0000-\u0020\u007f]/g, "").replace(/\\/g, "/")
}

/**
 * A URL safe to FETCH automatically, for an `src` position.
 *
 * Restricted to this origin. Message content is untrusted — a model can be
 * steered by anything in its context, and an upstream is not trusted either — so
 * an off-origin `src` is a GET the browser makes the moment the message renders,
 * with no click and nothing on screen to show it happened. That is enough to
 * carry the conversation out in a query string and to report the reader's
 * address. The gateway only ever references its own assets, so nothing legitimate
 * needs another host.
 */
function isSafeFetchUrl(value, allowDataImage = false) {
	const url = normalizeUrlForCheck(value)
	if (!url || url.startsWith("//")) return false
	if (url.startsWith("/") || url.startsWith("#") || url.startsWith("?")) return true
	if (allowDataImage && /^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(url)) return true
	return false
}

/**
 * A URL safe to LINK to, for an `href` position.
 *
 * Absolute http(s) is allowed here and not for `src`, because a link is inert
 * until someone clicks it and citing a source is ordinary model behaviour. Every
 * such link is given `target="_blank"` with `rel="noopener noreferrer"` below, so
 * following one hands the target neither the opener nor the referrer.
 */
function isSafeLinkUrl(value) {
	const url = normalizeUrlForCheck(value)
	if (!url || url.startsWith("//")) return false
	if (/^https?:\/\//i.test(url)) return true
	return url.startsWith("/") || url.startsWith("#") || url.startsWith("?")
}

function sanitizeHtml(html) {
	const doc = new DOMParser().parseFromString(`<div>${html}</div>`, "text/html")
	const allowed = new Set([
		"P",
		"BR",
		"STRONG",
		"EM",
		"SMALL",
		"CODE",
		"PRE",
		"DIV",
		"SPAN",
		"UL",
		"OL",
		"LI",
		"BLOCKQUOTE",
		"A",
		"TABLE",
		"THEAD",
		"TBODY",
		"TR",
		"TH",
		"TD",
		"H1",
		"H2",
		"H3",
		"H4",
		"HR",
		"FIGURE",
		"FIGCAPTION",
		"IMG",
		"BUTTON",
		"DETAILS",
		"SUMMARY",
	])
	const attrs = new Set([
		"class",
		"href",
		"target",
		"rel",
		"src",
		"alt",
		"loading",
		// A key, not a payload: it only resolves for a code block this page
		// rendered, so a model-authored copy button carries nothing to copy.
		"data-copy-key",
		"data-reasoning-id",
		"type",
		"title",
		"role",
		"aria-label",
		"aria-hidden",
		"open",
	])
	doc.body.querySelectorAll("*").forEach((el) => {
		if (!allowed.has(el.tagName)) {
			el.replaceWith(...Array.from(el.childNodes))
			return
		}
		for (const attr of Array.from(el.attributes)) {
			if (!attrs.has(attr.name) || attr.name.startsWith("on")) el.removeAttribute(attr.name)
		}
		const href = el.getAttribute("href")
		if (href && !isSafeLinkUrl(href)) el.removeAttribute("href")
		const src = el.getAttribute("src")
		if (src && !isSafeFetchUrl(src, true)) el.removeAttribute("src")
		// A new-tab link must never hand window.opener to the target document.
		if (el.tagName === "A" && el.hasAttribute("target")) {
			el.setAttribute("target", "_blank")
			el.setAttribute("rel", "noopener noreferrer")
		}
	})
	return doc.body.firstElementChild?.innerHTML || ""
}

function escHtml(text) {
	const div = document.createElement("div")
	div.textContent = text
	return div.innerHTML
}

function escAttr(text) {
	return escHtml(text).replace(/"/g, "&quot;")
}
