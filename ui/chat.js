marked.setOptions({ breaks: true, gfm: true })

const renderer = new marked.Renderer()

renderer.code = ({ text, lang }) => {
	const language = lang && hljs.getLanguage(lang) ? lang : "plaintext"
	const highlighted = language === "plaintext"
		? escHtml(text)
		: hljs.highlight(text, { language }).value
	return `<div class="code-block">
        <div class="code-header">
            <span class="code-lang">${escHtml(lang || language)}</span>
            <button class="code-copy" data-code="${
		encodeURIComponent(text)
	}" type="button" title="复制代码" aria-label="复制代码">
			<span class="copy-glyph"></span>
		</button>
        </div>
        <pre><code class="hljs language-${escHtml(language)}">${highlighted}</code></pre>
    </div>`
}

renderer.codespan = ({ text }) => `<code class="inline-code">${escHtml(text)}</code>`
marked.use({ renderer })

document.addEventListener("click", (event) => {
	const btn = event.target.closest?.(".code-copy")
	if (!btn) return
	copyText(decodeURIComponent(btn.dataset.code || "")).then(() => {
		btn.classList.add("copied")
		btn.title = "已复制"
		btn.setAttribute("aria-label", "已复制")
		setTimeout(() => {
			btn.classList.remove("copied")
			btn.title = "复制代码"
			btn.setAttribute("aria-label", "复制代码")
		}, 1200)
	})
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

function chat() {
	return {
		conversations: [],
		currentId: null,
		currentConv: null,
		model: "",
		imageModel: "",
		systemPrompt: "",
		input: "",
		mode: "text",
		selectedAssets: [],
		uploadingAssets: false,
		uploadFailures: [],
		modelList: [],
		/**
		 * Models whose channel actually exposes image generation. Kept separate
		 * from `modelList` because a text-only model picked as the image model is
		 * only refused after a full round trip, so the picker must not offer one.
		 */
		imageModelList: [],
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
		atBottom: true,
		pendingBelow: false,
		scrollBound: false,
		jumpEl: null,
		badFrames: 0,
		badFrameNotifiedAt: 0,
		settingsSaveQueues: {},

		async init() {
			this.theme = readPref("hm_theme", "dark") === "light" ? "light" : "dark"
			this.model = readPref("hm_model", "")
			this.imageModel = ""
			this.systemPrompt = ""
			this.mode = "text"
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
				// Absent `imageModels` means nothing advertises image generation.
				// Falling back to the chat list here would put the guesswork this
				// endpoint exists to remove straight back into the picker.
				this.imageModelList = Array.isArray(data.imageModels)
					? data.imageModels.map((id) => ({ id, name: id }))
					: []
				this.reconcileSelectedModel()
			} catch {
				this.modelList = []
				this.imageModelList = []
			}
		},

		reconcileSelectedModel() {
			const available = new Set(this.modelList.map((item) => item.id))
			if (!available.has(this.model)) this.model = this.modelList[0]?.id || ""
			// Validated against the image list, not the chat list: a model that can
			// be chatted with is not thereby able to generate an image.
			if (this.imageModel && !this.canGenerateImages(this.imageModel)) this.imageModel = ""
		},

		/** Is this model served by a channel that exposes image generation? */
		canGenerateImages(model) {
			return this.imageModelList.some((item) => item.id === model)
		},

		/**
		 * Label for the "no explicit image model" option.
		 *
		 * The two modes resolve an empty selection differently, so one label cannot
		 * describe both. In image mode it falls back to the chat model, which is
		 * only a valid choice when that model can generate images; saying so up
		 * front is what keeps the empty selection from being the same trap the
		 * capability list exists to close, because a request sent to a text-only
		 * model comes back "model is not found" after a full round trip. In text
		 * mode the server picks a capable model for the image tool on its own, so
		 * an empty selection is always safe there.
		 */
		imageModelPlaceholder() {
			if (this.imageModelList.length === 0) return "暂无可用图片模型"
			if (this.mode !== "image") return "配图模型：自动选择"
			if (this.model && !this.canGenerateImages(this.model)) {
				return "图片模型：请选择（当前模型不支持生成图片）"
			}
			return "图片模型：使用当前模型"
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
						mode: "text",
						imageModel: "",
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
			this.conversationLoading = true
			this.atBottom = true
			this.pendingBelow = false
			try {
				const data = prefetched
					? { conversation: prefetched }
					: await apiChat(`/api/chat/conversations/${encodeURIComponent(id)}`, {}, {
						signal: abort.signal,
					})
				// A newer switch won the race: discard this response entirely.
				if (generation !== this.convGeneration) return
				this.currentConv = normalizeConversation(data.conversation)
				const conversationModel = this.currentConv.model || ""
				this.model = this.modelList.some((item) => item.id === conversationModel)
					? conversationModel
					: (this.modelList[0]?.id || "")
				this.systemPrompt = this.currentConv.systemPrompt || ""
				this.mode = this.currentConv.mode === "image" ? "image" : "text"
				this.imageModel = this.canGenerateImages(this.currentConv.imageModel)
					? this.currentConv.imageModel
					: ""
				this.restoreDraft(id)
				this.upsertConversation(this.currentConv)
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
			if (!this.currentConv) return
			const id = this.currentConv.id
			const settings = {
				model: this.model,
				systemPrompt: this.systemPrompt,
				mode: this.mode,
				imageModel: this.imageModel,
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

		setMode(mode) {
			this.mode = mode === "image" ? "image" : "text"
			this.saveSettings()
		},

		draftKey(id) {
			return `hm_chat_draft:${id}`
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
				if (!draft || typeof draft !== "object") return
				this.input = typeof draft.input === "string" ? draft.input : ""
				this.selectedAssets = Array.isArray(draft.selectedAssets)
					? draft.selectedAssets.filter((asset) => asset && typeof asset.id === "string")
					: []
			} catch {
				removePref(this.draftKey(id))
			}
		},

		upsertConversation(conv) {
			if (!conv) return
			const summary = {
				id: conv.id,
				title: conv.title,
				model: conv.model,
				systemPrompt: conv.systemPrompt,
				mode: conv.mode,
				imageModel: conv.imageModel,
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
			if (!files.length || this.uploadingAssets) return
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
						this.selectedAssets.push(asset)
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
			this.selectedAssets = this.selectedAssets.filter((a) => a.id !== id)
			this.saveDraft()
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
			this.send()
		},

		async send() {
			const text = this.input.trim()
			if (this.streaming || this.uploadingAssets || (!text && this.selectedAssets.length === 0)) return
			if (!this.model) {
				this.error = "没有可用模型，请先配置并启用至少一个渠道"
				return
			}
			const assetIds = this.selectedAssets.map((a) => a.id)
			this.input = ""
			this.selectedAssets = []
			this.saveDraft()
			// Sending is an explicit intent to follow the newest output.
			this.stickToBottom()
			await this.sendToCurrent(text, assetIds)
		},

		async sendToCurrent(text, assetIds = []) {
			if (this.streaming || (!text.trim() && assetIds.length === 0)) return
			if (!this.model) {
				this.error = "没有可用模型，请先配置并启用至少一个渠道"
				return
			}
			if (!this.currentConv && !(await this.newConversation())) return
			if (!this.currentConv) return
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
				imageModel: this.imageModel.trim(),
				systemPrompt: this.systemPrompt,
				text: text.trim(),
				assetIds,
				mode: this.mode,
			}
			if (!(await this.openSocketWithRetry(seq))) return
			// Stop (or a newer send) may have superseded this attempt while we
			// awaited CONNECTING — do not deliver a send the user already cancelled.
			if (this.sendSeq !== seq) return
			if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
				this.streaming = false
				return
			}
			// A retried attempt cleared the gate via settleFail; re-arm it.
			this.streaming = true
			this.ws.send(JSON.stringify(payload))
			this.setConnection("online")
			this.$nextTick(() => this.autoResize(this.$refs.inputEl))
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
				this.setNotice("生成仍在后台进行，请稍后刷新页面查看完整结果")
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
			if (this.currentConv && this.currentConv.id === next.id) {
				this.currentConv.title = next.title
				this.currentConv.updatedAt = next.updatedAt
				this.currentConv.messages = next.messages
			} else {
				this.currentConv = next
			}
			this.upsertConversation(this.currentConv)
			this.autoScrollIfSticky()
			return next.messages.some((m) => m.status === "streaming")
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
				this.mergeMessage(event.message)
			} else if (event.type === "delta") {
				// Batched: applying every frame directly re-renders the whole list.
				this.queueDelta(event.messageId, event.text)
				return
			} else if (event.type === "done") {
				this.discardDeltas(event.message?.id)
				this.mergeMessage(event.message)
				this.streaming = false
				this.cancelReconnect()
				if (event.message.status === "error") {
					this.error ||= "生成失败：请检查渠道状态或稍后重试"
				} else {
					this.toast("完成")
				}
			} else if (event.type === "stopped") {
				this.discardDeltas(event.message?.id)
				if (event.message) this.mergeMessage(event.message)
				this.streaming = false
				this.cancelReconnect()
				this.toast("已停止")
			} else if (event.type === "error") {
				this.flushDeltas()
				this.error = event.message || "生成失败，请稍后重试"
				this.streaming = false
				this.cancelReconnect()
			} else if (event.type === "asset") {
				this.appendAssetPart(event.messageId, event.asset)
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
		appendAssetPart(messageId, asset) {
			if (!asset) return
			this.toast("图片已生成")
			if (!messageId) return
			this.flushDeltas()
			const msg = this.currentMessages.find((m) => m.id === messageId)
			if (!msg || !Array.isArray(msg.content)) return
			// The terminal frame re-sends the whole content, so this must be
			// idempotent or a resumed run would show the same image twice.
			if (msg.content.some((part) => part.type === "asset" && part.assetId === asset.id)) return
			msg.content.push({
				type: "asset",
				assetId: asset.id,
				kind: asset.kind,
				mime: asset.mime,
				name: asset.name,
				url: asset.url,
			})
		},

		queueDelta(messageId, text) {
			if (!messageId || typeof text !== "string" || !text) return
			deltaBuffer.set(messageId, (deltaBuffer.get(messageId) || "") + text)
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
			for (const [messageId, text] of batch) {
				const msg = this.currentMessages.find((m) => m.id === messageId)
				if (!msg) continue
				// Appended to the LAST part, not the first: an answer may already
				// contain an image generated mid-reply, and growing the leading text
				// run would render the prose that follows the image above it instead.
				const tail = msg.content[msg.content.length - 1]
				let textPart = tail && tail.type === "text" ? tail : null
				if (!textPart) {
					textPart = { type: "text", text: "" }
					msg.content.push(textPart)
				}
				textPart.text += text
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
			const prev = [...this.currentMessages].reverse().find((message) => message.role === "user")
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

		autoResize(el) {
			if (!el) return
			el.style.height = "auto"
			el.style.height = `${Math.min(el.scrollHeight, 200)}px`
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
		mode: conv?.mode === "image" ? "image" : "text",
		imageModel: conv?.imageModel || "",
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
 * Conversation-level fields (title, model, mode) come from the incoming payload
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
		} else if (part.type === "asset") {
			// The prompt is rendered, so it has to key the cache: an asset gaining a
			// description without the id changing would otherwise render stale.
			sig += `|a${part.assetId || part.url || ""}:${part.mime || ""}:${part.prompt || ""}`
		} else {
			sig += `|${part.type}:${part.message || ""}`
		}
	}
	return sig
}

function renderMessage(msg) {
	const signature = messageSignature(msg)
	const key = msg.id || signature
	const cached = renderCache.get(key)
	if (cached && cached.signature === signature) return cached.html
	const html = []
	for (const part of msg.content || []) {
		if (part.type === "text") {
			html.push(
				msg.role === "assistant"
					? marked.parse(part.text || "")
					: `<p>${escHtml(part.text || "")}</p>`,
			)
		} else if (part.type === "asset") {
			if (part.mime?.startsWith("image/")) {
				// A generated image carries the prompt it came from. That is a real
				// description of the picture, so it belongs in `alt`, where a filename
				// like "generated.png" tells a screen-reader user nothing at all.
				const described = part.prompt || part.name || "image"
				html.push(
					`<figure class="asset-figure"><img src="${escAttr(part.url)}" alt="${
						escAttr(described)
					}" loading="lazy"><figcaption>${escHtml(described)}</figcaption></figure>`,
				)
			} else {
				html.push(
					`<p><a href="${escAttr(part.url)}" target="_blank" rel="noopener noreferrer">${
						escHtml(part.name || part.mime)
					}</a></p>`,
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
	])
	const attrs = new Set([
		"class",
		"href",
		"target",
		"rel",
		"src",
		"alt",
		"loading",
		"data-code",
		"type",
		"title",
		"aria-label",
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
