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
const foldableCodeKeys = new Map()
const expandedCodeKeys = new Set()
const CODE_FOLD_LINES = 20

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
	// Highlight.js is an optional CDN enhancement. A failed download must leave
	// code readable as escaped plaintext rather than throwing during rendering.
	const highlighter = globalThis.hljs
	const language = requestedLanguage && typeof highlighter?.getLanguage === "function" &&
			highlighter.getLanguage(requestedLanguage)
		? requestedLanguage
		: "plaintext"
	const highlighted = language === "plaintext"
		? escHtml(text)
		: typeof highlighter?.highlight === "function"
		? highlighter.highlight(text, { language }).value
		: escHtml(text)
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
	const lineCount = text ? text.split("\n").length : 1
	const foldKey = `f${hashText(`${language}\u0000${text}`)}`
	const foldable = lineCount > CODE_FOLD_LINES
	if (foldable) foldableCodeKeys.set(foldKey, lineCount)
	if (foldableCodeKeys.size > MAX_COPY_PAYLOADS) {
		const oldest = foldableCodeKeys.keys().next().value
		if (oldest !== undefined) {
			foldableCodeKeys.delete(oldest)
			expandedCodeKeys.delete(oldest)
		}
	}
	const expanded = foldable && expandedCodeKeys.has(foldKey)
	return `<div class="code-block${foldable ? " foldable" : ""}${expanded ? " is-expanded" : ""}">
        <div class="code-header">
            <span class="code-lang">${escHtml(info || language)}</span>
            <button class="code-copy" data-copy-key="${
		escAttr(copyKey)
	}" type="button" title="复制代码" aria-label="复制代码">
			<span class="copy-glyph"></span>
		</button>
        </div>
        <pre><code class="hljs language-${escAttr(language)}">${highlighted}</code></pre>
		${
		foldable
			? `<button class="code-fold-toggle" data-fold-key="${
				escAttr(foldKey)
			}" type="button" aria-expanded="${expanded ? "true" : "false"}" aria-label="${
				expanded ? "折叠代码" : `展开 ${lineCount} 行代码`
			}"><span>${
				expanded ? "折叠代码" : `展开代码（${lineCount} 行）`
			}</span><span class="code-fold-chevron" aria-hidden="true"></span></button>`
			: ""
	}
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
const messageRenderTimers = new WeakMap()
const textRenderValues = new WeakMap()
const textRenderTimers = new WeakMap()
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

document.addEventListener("click", (event) => {
	const button = event.target.closest?.(".code-fold-toggle")
	if (!button) return
	const key = button.dataset.foldKey ?? ""
	const lineCount = foldableCodeKeys.get(key)
	const block = button.closest(".code-block.foldable")
	if (!lineCount || !block) return
	const expanded = !block.classList.contains("is-expanded")
	block.classList.toggle("is-expanded", expanded)
	button.setAttribute("aria-expanded", expanded ? "true" : "false")
	button.setAttribute("aria-label", expanded ? "折叠代码" : `展开 ${lineCount} 行代码`)
	const label = button.querySelector("span")
	if (label) label.textContent = expanded ? "折叠代码" : `展开代码（${lineCount} 行）`
	if (expanded) expandedCodeKeys.add(key)
	else expandedCodeKeys.delete(key)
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

const SLASH_COMMANDS = [
	{
		command: "/code",
		label: "分析代码",
		description: "定位问题、解释原因并给出修改建议",
		prompt: "请分析下面的代码，指出问题、解释原因，并给出可直接采用的修改方案：\n\n",
	},
	{
		command: "/translate",
		label: "翻译内容",
		description: "保留原意、结构和专业术语",
		prompt: "请翻译下面的内容，保留原意、结构和专业术语：\n\n",
	},
	{
		command: "/summarize",
		label: "总结内容",
		description: "提炼结论、要点与待办事项",
		prompt: "请总结下面的内容，提炼关键结论、重要细节和待办事项：\n\n",
	},
	{
		command: "/explain",
		label: "解释概念",
		description: "从直观理解到关键细节",
		prompt: "请解释下面的概念，先给直观理解，再说明关键细节并提供一个例子：\n\n",
	},
	{
		command: "/refactor",
		label: "重构代码",
		description: "保持行为不变并提升可维护性",
		prompt: "请重构下面的代码，保持行为不变，并说明可维护性、性能或安全性方面的改进：\n\n",
	},
]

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
	await delay(190)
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

/**
 * Chinese copy for a gateway refusal that never reached an upstream.
 *
 * These 503s carry no provider error to relay — the gateway's own English
 * sentence is the entire diagnosis, and it is the one error the reader is most
 * likely to hit while setting a channel up. Matched on the wording `forward.ts`
 * produces; anything unrecognised falls through to showing that wording as-is,
 * which is still more than the generic line says.
 */
function upstreamRefusalText(detail) {
	if (!detail) return ""
	if (detail.includes("no endpoint that can carry")) {
		return "渠道能提供这个模型，但探测未确认它有可用的对话端点。请在渠道页重新探测，或手动勾选对应端点"
	}
	if (detail.includes("capability probe could not reach")) {
		return "渠道已配置但上次探测无法连通。请检查 Base URL、密钥与网络后重新探测"
	}
	if (detail.includes("no upstream serves this model")) {
		return "没有渠道提供这个模型。模型列表可能已过期，请重新探测渠道"
	}
	if (detail.includes("no upstream is configured for the protocol")) {
		return "没有渠道配置这个请求所需的协议"
	}
	// Matched on the full phrase, not the bare word: an upstream message that
	// happens to mention "disabled" for an unrelated reason must fall through and
	// be shown verbatim rather than be relabelled as a channel switched off.
	if (detail.includes("that serves this model is disabled")) {
		return "能提供这个模型的渠道都被停用了"
	}
	if (detail.includes("all matching upstreams are dead")) {
		return "能提供这个模型的渠道都已被判定为不可用。请检查密钥后在渠道页恢复"
	}
	if (detail.includes("cooling down and failed")) {
		return "唯一可用渠道正在冷却期，重试后仍失败，请稍后再试"
	}
	if (detail.includes("all upstreams failed")) return "所有渠道都尝试过且都失败了"
	// The plural form is checked first: "every upstream is rate limited" contains
	// the singular phrase, so the narrower match has to win or it is never reached.
	// Neither says "try later" — the caller appends the provider's own estimate.
	if (detail.includes("every upstream is rate limited")) {
		return "所有渠道都已触发限流"
	}
	if (detail.includes("the only upstream is rate limited")) {
		return "唯一可用渠道已触发限流，等待后重试仍被拒绝。这个模型只配了一个渠道，没有别的渠道可切换"
	}
	return ""
}

/** Match both new machine-coded failures and rate-limit rows saved by older builds. */
function isRateLimitMessage(message) {
	const text = String(message || "").trim().toLowerCase()
	return /rate[_ -]?limit/.test(text) || text.includes("too many requests") ||
		/quota (?:is )?(?:exceeded|exhausted)/.test(text) || text.includes("限流") ||
		text.includes("请求过于频繁") || text.includes("额度已用尽")
}

/** Match transient gateway/upstream failures that can use the same resume path. */
function isTransientErrorMessage(message) {
	const text = String(message || "").trim().toLowerCase()
	return text.includes("temporarily unavailable") || text.includes("service unavailable") ||
		text.includes("bad gateway") || text.includes("gateway timeout") ||
		/\bhttp(?: error)? 50[234]\b/.test(text) ||
		(text.includes("upstream stream error") &&
			(text.includes("timeout") || text.includes("network") || text.includes("fetch failed")))
}

/** Translate transport failures into actionable Chinese copy. */
function httpErrorText(status, detail = "", retryAfter = null) {
	const wait = Number(retryAfter)
	const detailText = String(detail).toLowerCase()
	const upstreamShapeFailure = status === 502 && (
		detailText.includes("incompatible response") ||
		detailText.includes("invalid json") ||
		detailText.includes("empty response") ||
		detailText.includes("no completion") ||
		detailText.includes("response conversion failed")
	)
	// Both statuses can carry a gateway refusal: a pool that is entirely rate
	// limited answers 429, everything else answers 503.
	const refusal = status === 503 || status === 429 ? upstreamRefusalText(detail) : ""
	const waitHint = Number.isFinite(wait) && wait > 0 ? `，请等待约 ${Math.ceil(wait)} 秒后重试` : ""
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
		// The gateway's own sentence says which upstreams were limited and whether
		// there was anywhere to fail over to — the part that explains why a request
		// came back immediately instead of being retried. Prefer it over the generic
		// line, but keep the provider's own wait estimate, which it does not carry.
		? (refusal
			? `请求过于频繁：${refusal}${waitHint}`
			: `请求过于频繁：已触发限流${waitHint || "，请稍后重试"}`)
		: status === 503
		// The gateway's own message is the whole diagnosis: nothing upstream was
		// contacted, so there is no provider error to relay. It separates a benched
		// channel from a probe that never confirmed a chat endpoint from a model no
		// channel serves — the generic line below reads as "enabled/healthy?", which
		// is the right thing to check for only one of them.
		? (refusal
			? `服务不可用：${refusal}`
			: "服务暂时不可用，请稍后重试；如果问题持续，请联系管理员检查服务配置。")
		: upstreamShapeFailure
		? "上游返回了无法识别的结果：请检查渠道协议、模型与端点配置"
		: status === 502 || status === 504
		? "上游无响应：网关超时，请稍后重试"
		: status >= 500
		? "服务端错误：请稍后重试，或查看服务日志定位原因"
		: `请求失败（HTTP ${status}）`
	// Recognised refusals are already stated in full above; appending the English
	// original would only repeat it. An unrecognised detail still gets shown.
	const extra = refusal || upstreamShapeFailure ? "" : detail ? detail.slice(0, 160) : ""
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
		searchQuery: "",
		currentId: null,
		currentConv: null,
		model: "",
		conversationTitle: "",
		conversationTitleDirty: false,
		systemPrompt: "",
		reasoningEffort: "medium",
		showMoreMenu: false,
		webSearch: true,
		input: "",
		selectedAssets: [],
		uploadingAssets: false,
		uploadFailures: [],
		dragActive: false,
		dragDepth: 0,
		slashOpen: false,
		slashQuery: "",
		slashIndex: 0,
		modelList: [],
		modelPickerOpen: false,
		modelPickerIndex: 0,
		modelsFailed: false,
		loading: true,
		conversationLoading: false,
		askPresentationPart: null,
		askPresentationVisible: false,
		askPresentationAnswers: {},
		askPresentationTimer: null,
		conversationsFailed: false,
		streaming: false,
		sidebarCollapsed: window.matchMedia("(max-width: 980px)").matches ||
			readPref("hm_chat_sidebar") === "1",
		showSettings: readPref("hm_chat_settings", readPref("hm_chat_showsys", "0")) === "1",
		settingsStatus: "idle",
		error: "",
		toastMsg: "",
		toastTimer: null,
		theme: "dark",
		editor: { open: false, idx: -1, text: "", role: "user", saving: false },
		imagePreview: { open: false, items: [], index: 0, trigger: null },
		ws: null,
		wsOpening: null,
		wsIntentionalClose: false,
		connection: "idle",
		lastNotice: "",
		reconnect: { attempt: 0, timer: null, active: false },
		resyncing: false,
		// True when the server is still generating but this page no longer owns
		// the socket that started the run. REST resync keeps the stop/send controls
		// aligned with that server-owned state until a terminal message appears.
		detachedRun: false,
		// A stop clicked while disconnected is intent, not a no-op. Keep it until a
		// replacement socket can adopt and abort the detached server run.
		detachedStopRequested: false,
		/** Generation counter; stale conversation responses are discarded. */
		convGeneration: 0,
		convAbort: null,
		/** Send generation; a stop or newer send invalidates a pending send. */
		sendSeq: 0,
		/** Composer snapshot retained until the server confirms the user message. */
		pendingComposer: null,
		atBottom: true,
		pendingBelow: false,
		canScrollTop: false,
		scrollBound: false,
		streamingMetrics: {
			active: false,
			settled: false,
			tokenCount: 0,
			tokensPerSec: 0,
			elapsedSec: 0,
		},
		streamingMetricsText: "",
		streamingMetricsStartedAt: 0,
		streamingMetricsFirstTokenAt: 0,
		streamingMetricsTimer: null,
		streamingMetricsHideTimer: null,
		askDockResizeTimer: null,
		badFrames: 0,
		badFrameNotifiedAt: 0,
		settingsSaveQueues: {},
		settingsSaveTimer: null,
		settingsStatusTimer: null,
		settingsRevision: 0,
		askDrafts: {},
		editorResetTimer: null,

		async init() {
			document.documentElement.dataset.chatRuntime = "ready"
			document.documentElement.classList.remove("chat-runtime-failed")
			const lucideRuntime = document.getElementById("chat-lucide-runtime")
			if (!globalThis.lucide && lucideRuntime) {
				lucideRuntime.addEventListener(
					"load",
					() => this.$nextTick(() => globalThis.lucide?.createIcons()),
					{ once: true },
				)
			}
			this.theme = readPref("hm_theme", "dark") === "light" ? "light" : "dark"
			this.model = readPref("hm_model", "")
			this.systemPrompt = ""
			removePref("hm_chat_mode")
			removePref("hm_image_model")
			removePref("hm_sys")
			removePref("hm_chat_showsys")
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
			this.$watch("showSettings", (v) => writePref("hm_chat_settings", v ? "1" : "0"))
			this.$watch("pendingAskPart", (part) => this.syncAskPresentation(part))
			this.syncAskPresentation(this.pendingAskPart)
			this.$nextTick(() => {
				this.bindScrollTracking()
			})
			globalThis.addEventListener("storage", (event) => {
				if (event.key !== "hm_theme") return
				const nextTheme = event.newValue === "light" ? "light" : "dark"
				if (nextTheme === this.theme) return
				this.theme = nextTheme
				this.applyTheme()
			})
			globalThis.addEventListener("online", () => {
				if (this.connection === "failed") this.retryConnection()
			})
		},

		async loadModels() {
			this.modelsFailed = false
			try {
				const data = await apiChat("/api/chat/models")
				this.modelList = Array.isArray(data.data)
					? data.data
						.filter((m) => m?.id && m.id !== "选择模型")
						.map((m) => ({ id: m.id, name: m.id }))
					: []
				this.reconcileSelectedModel()
			} catch {
				this.modelList = []
				this.modelsFailed = true
			}
		},

		async reloadModels() {
			await this.loadModels()
			if (!this.modelsFailed) {
				this.reconcileSelectedModel()
				this.toast(this.modelList.length > 0 ? "模型列表已更新" : "仍未发现可用模型")
			}
		},

		closeMobileSidebar({ restoreFocus = true } = {}) {
			if (globalThis.innerWidth > 980 || this.sidebarCollapsed) return false
			this.sidebarCollapsed = true
			if (restoreFocus) this.$nextTick(() => this.$refs.mobileSidebarButton?.focus())
			return true
		},

		selectedModelLabel() {
			const selected = this.modelList.find((item) => item.id === this.model)
			if (selected) return selected.name
			if (this.modelsFailed) return "模型加载失败"
			return this.modelList.length === 0 ? "暂无可用模型" : "选择模型"
		},

		openModelPicker(index) {
			if (this.modelList.length === 0) return
			const selectedIndex = this.modelList.findIndex((item) => item.id === this.model)
			this.modelPickerIndex = index ?? Math.max(0, selectedIndex)
			this.modelPickerOpen = true
			this.$nextTick(() => {
				document.getElementById(`topbar-model-option-${this.modelPickerIndex}`)?.scrollIntoView({
					block: "nearest",
				})
			})
		},

		closeModelPicker() {
			this.modelPickerOpen = false
		},

		toggleModelPicker() {
			if (this.modelPickerOpen) this.closeModelPicker()
			else this.openModelPicker()
		},

		moveModelPickerSelection(delta) {
			if (!this.modelList.length) return
			this.modelPickerIndex = Math.min(
				this.modelList.length - 1,
				Math.max(0, this.modelPickerIndex + delta),
			)
			this.$nextTick(() => {
				document.getElementById(`topbar-model-option-${this.modelPickerIndex}`)?.scrollIntoView({
					block: "nearest",
				})
			})
		},

		selectModel(id) {
			if (!this.modelList.some((item) => item.id === id)) return
			const changed = this.model !== id
			this.model = id
			this.closeModelPicker()
			if (changed) this.scheduleSettingsSave(0)
			this.$nextTick(() => this.$refs.modelCombobox?.focus())
		},

		handleModelPickerKeydown(event) {
			switch (event.key) {
				case "ArrowDown":
					event.preventDefault()
					if (!this.modelPickerOpen) this.openModelPicker()
					else this.moveModelPickerSelection(1)
					break
				case "ArrowUp":
					event.preventDefault()
					if (!this.modelPickerOpen) this.openModelPicker(this.modelList.length - 1)
					else this.moveModelPickerSelection(-1)
					break
				case "Home":
					event.preventDefault()
					this.openModelPicker(0)
					break
				case "End":
					event.preventDefault()
					this.openModelPicker(this.modelList.length - 1)
					break
				case "Enter":
				case " ":
					event.preventDefault()
					if (this.modelPickerOpen) {
						const active = this.modelList[this.modelPickerIndex]
						if (active) this.selectModel(active.id)
					} else this.openModelPicker()
					break
				case "Escape":
					if (this.modelPickerOpen) {
						event.preventDefault()
						event.stopPropagation()
						this.closeModelPicker()
					}
					break
				case "Tab":
					this.closeModelPicker()
					break
			}
		},

		handleGlobalEscape() {
			if (this.imagePreview.open) {
				this.closeImagePreview()
				return
			}
			if (this.editor.open) {
				this.closeMessageEditor()
				return
			}
			if (this.slashOpen) {
				this.closeSlashMenu()
				this.$nextTick(() => this.$refs.inputEl?.focus())
				return
			}
			if (this.showMoreMenu) {
				this.showMoreMenu = false
				this.$nextTick(() => this.$refs.moreButton?.focus())
				return
			}
			if (this.showSettings) {
				this.showSettings = false
				return
			}
			this.closeMobileSidebar()
		},

		reconcileSelectedModel() {
			const available = new Set(this.modelList.map((item) => item.id))
			const conversationModel = this.currentConv?.model || ""
			const preferred = conversationModel || this.model
			const next = available.has(preferred) ? preferred : (this.modelList[0]?.id || "")
			this.model = next
			// A removed model needs an explicit, durable fallback. When the list merely
			// recovered after a transient failure, `next` equals the conversation's
			// stored model and no write is necessary.
			if (this.currentConv && next !== conversationModel) this.scheduleSettingsSave(0)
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
				if (!(await this.flushSettingsSave())) {
					this.showSettings = true
					this.toast("对话设置保存失败，请重试后再新建对话")
					return false
				}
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
			if (this.imagePreview.open) this.closeImagePreview()
			if (
				!skipCurrentSave && id !== this.currentId &&
				(this.streaming || this.pendingComposer)
			) {
				this.toast("请先停止当前生成，再切换对话")
				return false
			}
			if (!skipCurrentSave && this.currentId && this.currentId !== id) {
				this.saveDraft(this.currentId)
				if (!(await this.flushSettingsSave())) {
					this.toast("当前对话的设置尚未保存，请重试后再切换")
					return false
				}
			}
			// Drop any in-flight detail request for the conversation we are leaving.
			this.convAbort?.abort()
			const abort = new AbortController()
			this.convAbort = abort
			const generation = ++this.convGeneration
			this.discardAllDeltas()
			this.animateListRemoval(this.$refs.uploadFailureStrip, () => {
				this.uploadFailures = []
			})
			this.closeSlashMenu()
			this.resetStreamingMetrics()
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
				const modelChanged = !this.modelList.some((item) => item.id === conversationModel)
				this.model = !modelChanged ? conversationModel : (this.modelList[0]?.id || "")
				this.conversationTitle = this.currentConv.title || "新对话"
				this.conversationTitleDirty = false
				this.systemPrompt = this.currentConv.systemPrompt || ""
				this.reasoningEffort = this.currentConv.reasoningEffort || "medium"
				this.resetSettingsStatus()
				if (modelChanged && this.model) this.scheduleSettingsSave(0)
				const hasPendingDraft = this.restoreDraft(id)
				this.upsertConversation(this.currentConv)
				if (hasPendingDraft) void this.resyncCurrentConversation()
				await nextPaint()
				if (generation === this.convGeneration) this.conversationLoading = false
				this.$nextTick(() => {
					this.scrollToBottom()
					this.autoResize(this.$refs.inputEl)
				})
			} catch (err) {
				if (isAbortError(err) || generation !== this.convGeneration) return
				this.error = `打开对话失败：${err.message}`
			} finally {
				if (generation === this.convGeneration) this.conversationLoading = false
			}
		},

		async deleteConversation(id, element = null) {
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
			this.animateListRemoval(element, () => {
				this.conversations = this.conversations.filter((c) => c.id !== id)
			})
			if (this.currentId === id) {
				if (this.conversations[0]) {
					await this.switchConversation(this.conversations[0].id, null, true)
				} else {
					this.currentId = null
					if (!(await this.newConversation())) this.currentConv = null
				}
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
					this.conversationTitle = this.currentConv.title
					this.conversationTitleDirty = false
					this.$nextTick(() => this.$refs.inputEl?.focus())
				}
				this.toast("已重命名")
			} catch (err) {
				if (!isAbortError(err)) this.error = `重命名失败：${err.message}`
			}
		},

		scheduleSettingsSave(delayMs = 550) {
			if (!this.currentConv || this.streaming || this.pendingComposer || this.pendingAskPart) return
			globalThis.clearTimeout(this.settingsSaveTimer)
			globalThis.clearTimeout(this.settingsStatusTimer)
			this.settingsRevision++
			this.settingsStatus = "saving"
			this.settingsSaveTimer = globalThis.setTimeout(() => {
				this.settingsSaveTimer = null
				void this.saveSettings()
			}, Math.max(0, delayMs))
		},

		async flushSettingsSave() {
			if (!this.currentConv) return true
			const hadScheduledSave = Boolean(this.settingsSaveTimer)
			if (hadScheduledSave) {
				globalThis.clearTimeout(this.settingsSaveTimer)
				this.settingsSaveTimer = null
			}
			// A scheduled save represents edits newer than any in-flight request and
			// must enqueue its own snapshot. Without one, simply wait for the request
			// already carrying the current revision instead of issuing a duplicate PUT.
			if (hadScheduledSave) return await this.saveSettings()
			const queued = this.settingsSaveQueues[this.currentConv.id]
			if (queued) {
				try {
					await queued
					return true
				} catch {
					return false
				}
			}
			if (this.settingsStatus === "idle" || this.settingsStatus === "saved") return true
			return await this.saveSettings()
		},

		resetSettingsStatus() {
			globalThis.clearTimeout(this.settingsSaveTimer)
			globalThis.clearTimeout(this.settingsStatusTimer)
			this.settingsSaveTimer = null
			this.settingsStatusTimer = null
			this.settingsStatus = "idle"
			this.settingsRevision++
		},

		settingsStatusLabel() {
			if (this.settingsStatus === "saving") return "保存中"
			if (this.settingsStatus === "saved") return "已保存"
			if (this.settingsStatus === "error") return "保存失败"
			return "自动保存"
		},

		normalizeConversationTitle() {
			if (!this.currentConv) return
			const title = this.conversationTitle.trim()
			if (!title) {
				this.conversationTitle = this.currentConv.title || "新对话"
				this.conversationTitleDirty = false
				return
			}
			this.conversationTitle = title
			if (title !== this.currentConv.title) {
				this.conversationTitleDirty = true
				this.scheduleSettingsSave(0)
			}
		},

		clearSystemPrompt() {
			if (!this.systemPrompt || this.streaming || this.pendingComposer || this.pendingAskPart) {
				return
			}
			this.systemPrompt = ""
			this.scheduleSettingsSave(0)
		},

		async saveSettings() {
			if (this.streaming || this.pendingComposer || this.pendingAskPart) return false
			if (!this.currentConv) return true
			globalThis.clearTimeout(this.settingsSaveTimer)
			globalThis.clearTimeout(this.settingsStatusTimer)
			this.settingsSaveTimer = null
			const id = this.currentConv.id
			const revision = this.settingsRevision
			this.settingsStatus = "saving"
			const settings = {
				model: this.model,
				systemPrompt: this.systemPrompt,
				reasoningEffort: this.reasoningEffort,
			}
			const title = this.conversationTitle.trim()
			const savesTitle = this.conversationTitleDirty && Boolean(title)
			if (savesTitle) settings.title = title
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
				if (this.currentId === id && this.settingsRevision === revision) {
					if (savesTitle) {
						this.conversationTitle = data.conversation.title
						this.conversationTitleDirty = false
					}
					this.settingsStatus = "saved"
					this.settingsStatusTimer = globalThis.setTimeout(() => {
						if (this.currentId === id && this.settingsRevision === revision) {
							this.settingsStatus = "idle"
						}
					}, 2200)
				}
				return true
			} catch (err) {
				if (
					!isAbortError(err) && this.currentId === id &&
					this.settingsRevision === revision
				) {
					this.settingsStatus = "error"
				}
				return false
			} finally {
				if (this.settingsSaveQueues[id] === request) delete this.settingsSaveQueues[id]
			}
		},

		setReasoningEffort(value) {
			if (
				!["low", "medium", "high"].includes(value) || this.streaming ||
				this.pendingComposer || this.pendingAskPart
			) return
			this.reasoningEffort = value
			this.scheduleSettingsSave(0)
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
				webSearch: this.webSearch,
			}
			if (!draft.input && draft.selectedAssets.length === 0 && draft.webSearch) {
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
			this.webSearch = true
			try {
				const draft = JSON.parse(readPref(this.draftKey(id), "null"))
				if (draft && typeof draft === "object") {
					this.input = typeof draft.input === "string" ? draft.input : ""
					this.selectedAssets = normalizeComposerAssets(draft.selectedAssets)
					this.webSearch = draft.webSearch !== false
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
				this.pendingComposer = {
					conversationId: id,
					text,
					assets,
					knownUserMessageIds,
					webSearch: stored.webSearch === true,
				}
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
			const positions = this.conversationPositions()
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
			this.animateConversationReorder(positions)
		},

		conversationPositions() {
			const list = this.$refs.convList
			if (!list || globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
				return null
			}
			return new Map(
				[...list.querySelectorAll("[data-conversation-id]")].map((element) => [
					element.dataset.conversationId,
					element.getBoundingClientRect(),
				]),
			)
		},

		animateConversationReorder(positions) {
			if (!positions?.size) return
			this.$nextTick(() => {
				for (
					const element of this.$refs.convList?.querySelectorAll("[data-conversation-id]") || []
				) {
					const previous = positions.get(element.dataset.conversationId)
					if (!previous) continue
					const next = element.getBoundingClientRect()
					const y = previous.top - next.top
					if (Math.abs(y) < 0.5) continue
					element.animate(
						[{ transform: `translateY(${y}px)` }, { transform: "translateY(0)" }],
						{ duration: 260, easing: "cubic-bezier(.22,1,.36,1)" },
					)
				}
			})
		},

		get currentMessages() {
			return this.currentConv?.messages || []
		},

		get groupedConversations() {
			const query = this.searchQuery.trim().toLocaleLowerCase("zh-CN")
			const filtered = query
				? this.conversations.filter((conversation) =>
					String(conversation.title || "").toLocaleLowerCase("zh-CN").includes(query)
				)
				: this.conversations
			const today = new Date()
			today.setHours(0, 0, 0, 0)
			const yesterday = new Date(today)
			yesterday.setDate(yesterday.getDate() - 1)
			const previousWeek = new Date(today)
			previousWeek.setDate(previousWeek.getDate() - 7)
			const groups = [
				{ key: "today", label: "今天", conversations: [] },
				{ key: "yesterday", label: "昨天", conversations: [] },
				{ key: "week", label: "过去 7 天", conversations: [] },
				{ key: "older", label: "更早", conversations: [] },
			]
			for (const conversation of filtered) {
				const updatedAt = Number(conversation.updatedAt) || 0
				const group = updatedAt >= today.getTime()
					? groups[0]
					: updatedAt >= yesterday.getTime()
					? groups[1]
					: updatedAt >= previousWeek.getTime()
					? groups[2]
					: groups[3]
				group.conversations.push(conversation)
			}
			return groups.filter((group) => group.conversations.length > 0)
		},

		get slashSuggestions() {
			const query = this.slashQuery.toLocaleLowerCase("zh-CN")
			return SLASH_COMMANDS.filter((item) =>
				!query || item.command.slice(1).includes(query) ||
				item.label.toLocaleLowerCase("zh-CN").includes(query)
			)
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

		isRateLimitedMessage(message) {
			if (message?.role !== "assistant" || message.status !== "error") return false
			const terminal = message.content?.at(-1)
			return terminal?.type === "error" &&
				(terminal.code === "rate_limit" || isRateLimitMessage(terminal.message))
		},

		isContinuableMessage(message) {
			if (message?.role !== "assistant" || message.status !== "error") return false
			const terminal = message.content?.at(-1)
			return terminal?.type === "error" &&
				(terminal.code === "rate_limit" || terminal.code === "unavailable" ||
					isRateLimitMessage(terminal.message) || isTransientErrorMessage(terminal.message))
		},

		continuableMessage(index) {
			if (!this.isPresentationLatest(index)) return null
			const message = this.currentMessages[this.presentationTailIndex(index)]
			return this.isContinuableMessage(message) ? message : null
		},

		askPresentationSlot() {
			return this.$refs.askDockSlot || null
		},

		/**
		 * The answer after an ask-user pause belongs to the same visible Heimdall turn.
		 * Storage keeps the protocol-correct assistant/tool/user/assistant sequence, but
		 * the synthetic user tool result is hidden and the continuation is folded into
		 * the question row so the UI never presents two adjacent Agent replies.
		 */
		presentationMessage(message, index) {
			if (message?.role !== "assistant") return message
			let tailIndex = index
			let tail = message
			const content = [...(message.content || [])]
			while (tail?.role === "assistant") {
				const answer = this.currentMessages[tailIndex + 1]
				const continuation = this.currentMessages[tailIndex + 2]
				const requestId = answer?.metadata?.askUserResponse?.requestId
				const answered = requestId &&
					(tail.content || []).some((part) =>
						part.type === "ask_user" && part.requestId === requestId &&
						part.status === "answered"
					)
				if (!answered || continuation?.role !== "assistant") break
				content.push(...(continuation.content || []))
				tailIndex += 2
				tail = continuation
			}
			if (tailIndex === index) return message
			return {
				...message,
				status: tail.status,
				streaming: tail.status === "streaming",
				updatedAt: tail.updatedAt,
				content,
			}
		},

		presentationTailIndex(index) {
			let tailIndex = index
			while (this.currentMessages[tailIndex]?.role === "assistant") {
				const tail = this.currentMessages[tailIndex]
				const answer = this.currentMessages[tailIndex + 1]
				const continuation = this.currentMessages[tailIndex + 2]
				const requestId = answer?.metadata?.askUserResponse?.requestId
				if (
					!requestId || continuation?.role !== "assistant" ||
					!(tail.content || []).some((part) =>
						part.type === "ask_user" && part.requestId === requestId &&
						part.status === "answered"
					)
				) break
				tailIndex += 2
			}
			return tailIndex
		},

		isAskContinuationMessage(message, index) {
			if (message?.role !== "assistant") return false
			const answer = this.currentMessages[index - 1]
			const prompt = this.currentMessages[index - 2]
			const requestId = answer?.metadata?.askUserResponse?.requestId
			return Boolean(
				requestId && prompt?.role === "assistant" &&
					(prompt.content || []).some((part) =>
						part.type === "ask_user" && part.requestId === requestId &&
						part.status === "answered"
					),
			)
		},

		isPresentationLatest(index) {
			return !this.currentMessages.slice(index + 1).some((message, offset) =>
				!this.isAskResponseMessage(message) &&
				!this.isAskContinuationMessage(message, index + 1 + offset)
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
			const drafts = this.askDrafts[part?.requestId]
			if (drafts && Object.hasOwn(drafts, questionId)) return drafts[questionId] || ""
			if (this.askPresentationPart?.requestId === part?.requestId) {
				return this.askPresentationAnswers[questionId] || ""
			}
			return ""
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

		/**
		 * Keep the last ask-user subtree mounted until the island finishes closing.
		 *
		 * `pendingAskPart` is removed as soon as the server answers. Binding the DOM
		 * directly to it made Alpine destroy the floating question in that same
		 * reactive flush. Opening had the inverse problem: content and visibility
		 * appeared together, so the browser never painted a hidden start frame.
		 * Presentation state gives both directions real transition frames.
		 */
		syncAskPresentation(part) {
			if (part) {
				clearTimeout(this.askPresentationTimer)
				this.askPresentationTimer = null
				if (this.askPresentationPart?.requestId === part.requestId) {
					this.askPresentationPart = part
					return
				}
				this.askPresentationVisible = false
				this.askPresentationPart = part
				this.askPresentationAnswers = { ...(this.askDrafts[part.requestId] || {}) }
				this.$nextTick(() => {
					requestAnimationFrame(() => {
						if (this.pendingAskPart?.requestId === part.requestId) {
							this.askPresentationVisible = true
						}
					})
				})
				return
			}
			if (this.askPresentationTimer) return
			const slot = this.askPresentationSlot()
			clearTimeout(this.askDockResizeTimer)
			slot?.querySelector(".ask-user-swap-outgoing")?.remove()
			slot?.classList.remove("is-resizing", "is-swapping")
			if (slot) slot.style.height = ""
			this.askPresentationVisible = false
			if (!this.askPresentationPart) return
			this.askPresentationTimer = setTimeout(() => {
				if (!this.pendingAskPart) {
					this.askPresentationPart = null
					this.askPresentationAnswers = {}
				}
				this.askPresentationTimer = null
			}, 440)
		},

		askQuestionState(part, question) {
			if (!this.askAnswer(part, question.id).trim()) {
				const active = (part?.questions || []).find((candidate) =>
					!this.askAnswer(part, candidate.id).trim()
				)
				return active?.id === question.id ? "active" : "upcoming"
			}
			return "done"
		},

		setAskAnswer(part, questionId, value) {
			if (!part?.requestId || part.status !== "pending" || this.streaming) return
			this.resizeAskDock(() => {
				this.askDrafts = {
					...this.askDrafts,
					[part.requestId]: {
						...(this.askDrafts[part.requestId] || {}),
						[questionId]: String(value || "").slice(0, MAX_ASK_ANSWER_CHARS),
					},
				}
			})
		},

		/**
		 * Animate between two question layouts while the island remains open.
		 *
		 * The absolute slot does not affect composer geometry. Pinning it to its old
		 * pixel height before Alpine paints the replacement gives a question-to-question
		 * swap real start and end values while the rest of the page remains still.
		 */
		resizeAskDock(mutate) {
			const slot = this.askPresentationSlot()
			const reduced = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches
			if (!slot || reduced) {
				mutate()
				return
			}
			const startHeight = slot.getBoundingClientRect().height
			const outgoing = inertAskSnapshot(slot.querySelector(".ask-user-card"))
			clearTimeout(this.askDockResizeTimer)
			slot.querySelector(".ask-user-swap-outgoing")?.remove()
			mutate()
			this.$nextTick(() => {
				const endHeight = slot.scrollHeight
				if (outgoing) {
					outgoing.classList.add("ask-user-swap-outgoing")
					outgoing.setAttribute("aria-hidden", "true")
					slot.append(outgoing)
					slot.classList.add("is-swapping")
				}
				if (Math.abs(endHeight - startHeight) < 1) {
					slot.style.height = ""
				} else {
					slot.style.height = `${startHeight}px`
					void slot.offsetHeight
					slot.classList.add("is-resizing")
					slot.style.height = `${endHeight}px`
				}
				this.askDockResizeTimer = setTimeout(() => {
					outgoing?.remove()
					slot.classList.remove("is-resizing", "is-swapping")
					slot.style.height = ""
					this.askDockResizeTimer = null
				}, 440)
			})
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
					webSearch: this.webSearch,
					askResponse: { requestId: part.requestId, answers },
				}))
				this.startStreamingMetrics()
				this.saveDraft()
				this.setConnection("online")
			} catch {
				this.streaming = false
				this.finishStreamingMetrics()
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
			const nextTheme = theme === "light" ? "light" : "dark"
			if (nextTheme === this.theme) return
			const apply = () => {
				this.theme = nextTheme
				writePref("hm_theme", this.theme)
				this.applyTheme()
			}
			const reduced = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches
			if (!reduced && typeof document.startViewTransition === "function") {
				document.startViewTransition(apply)
			} else apply()
		},

		applyTheme() {
			document.documentElement.setAttribute("data-theme", this.theme)
			this.$nextTick(() => globalThis.lucide?.createIcons())
		},

		// ── Attachments ─────────────────────────────────────────────────────

		async chooseFiles(event) {
			const files = Array.from(event.target.files || [])
			event.target.value = ""
			await this.acceptComposerFiles(files)
		},

		handleDragEnter(event) {
			if (this.streaming || this.uploadingAssets || this.pendingComposer || this.pendingAskPart) {
				return
			}
			const types = Array.from(event.dataTransfer?.types || [])
			if (!types.includes("Files")) return
			this.dragDepth += 1
			this.dragActive = true
		},

		handleDragLeave() {
			this.dragDepth = Math.max(0, this.dragDepth - 1)
			if (this.dragDepth === 0) this.dragActive = false
		},

		handleDragOver(event) {
			if (event.dataTransfer) event.dataTransfer.dropEffect = "copy"
		},

		async handleDrop(event) {
			this.dragActive = false
			this.dragDepth = 0
			await this.acceptComposerFiles(Array.from(event.dataTransfer?.files || []))
		},

		async handlePaste(event) {
			const itemFiles = Array.from(event.clipboardData?.items || [])
				.filter((item) => item.kind === "file" && item.type.startsWith("image/"))
				.map((item) => item.getAsFile())
				.filter(Boolean)
			const files = itemFiles.length
				? itemFiles
				: Array.from(event.clipboardData?.files || []).filter((file) =>
					file.type.startsWith("image/")
				)
			if (!files.length) return
			event.preventDefault()
			await this.acceptComposerFiles(files)
		},

		async acceptComposerFiles(files) {
			if (
				!files.length || this.uploadingAssets || this.streaming || this.pendingComposer ||
				this.pendingAskPart
			) return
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
		dismissUploadFailure(id, element = null) {
			this.animateListRemoval(element, () => {
				this.uploadFailures = this.uploadFailures.filter((item) => item.id !== id)
			})
		},

		/** Retry a single failed upload. */
		async retryUpload(id, element = null) {
			const failure = this.uploadFailures.find((item) => item.id === id)
			if (!failure || this.uploadingAssets) return
			this.dismissUploadFailure(id, element)
			await this.uploadFiles([failure.file])
		},

		/** Retry every failed upload that is still pending. */
		async retryFailedUploads(element = null) {
			if (this.uploadingAssets || !this.uploadFailures.length) return
			const pending = this.uploadFailures.map((item) => item.file)
			this.animateListRemoval(element, () => {
				this.uploadFailures = []
			})
			await this.uploadFiles(pending)
		},

		removeSelectedAsset(id, element = null) {
			if (this.streaming || this.uploadingAssets || this.pendingComposer || this.pendingAskPart) {
				return
			}
			this.animateListRemoval(element, () => {
				this.selectedAssets = this.selectedAssets.filter((asset) => asset.id !== id)
				this.saveDraft()
			})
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

		handleComposerInput(element) {
			this.autoResize(element)
			this.saveDraft()
			const match = this.input.match(/^\/([^\s\n]*)$/)
			if (!match || this.pendingAskPart) {
				this.closeSlashMenu()
				return
			}
			this.slashQuery = match[1]
			this.slashOpen = true
			this.slashIndex = Math.min(this.slashIndex, Math.max(0, this.slashSuggestions.length - 1))
		},

		closeSlashMenu() {
			this.slashOpen = false
			this.slashQuery = ""
			this.slashIndex = 0
		},

		moveSlashSelection(delta) {
			const count = this.slashSuggestions.length
			if (!count) return
			this.slashIndex = (this.slashIndex + delta + count) % count
			this.$nextTick(() => {
				document.getElementById(`slash-command-${this.slashIndex}`)?.scrollIntoView({
					block: "nearest",
				})
			})
		},

		applySlashCommand(item) {
			if (!item) return
			this.input = item.prompt
			this.closeSlashMenu()
			this.saveDraft()
			this.$nextTick(() => {
				const element = this.$refs.inputEl
				this.autoResize(element)
				if (!element) return
				element.focus()
				element.selectionStart = element.selectionEnd = this.input.length
			})
		},

		handleComposerKeydown(event) {
			// keyCode 229 and isComposing both mark an active IME composition:
			// committing a candidate with Enter must never send the message.
			if (event.isComposing || event.keyCode === 229) return
			if (this.slashOpen) {
				if (event.key === "ArrowDown" || event.key === "ArrowUp") {
					event.preventDefault()
					this.moveSlashSelection(event.key === "ArrowDown" ? 1 : -1)
					return
				}
				if (event.key === "Escape") {
					event.preventDefault()
					this.closeSlashMenu()
					return
				}
				if ((event.key === "Tab" || event.key === "Enter") && this.slashSuggestions.length) {
					event.preventDefault()
					this.applySlashCommand(this.slashSuggestions[this.slashIndex])
					return
				}
			}
			if (event.key !== "Enter") return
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

		/**
		 * Turn retrieval on or off for this conversation.
		 *
		 * Sticky, not per-message. The button carries an `active` class and reads as a
		 * switch, and it used to clear itself the moment a message was sent: a reader
		 * who searched and then wrote "继续" got a run with no tools at all, and the
		 * model — correctly describing what it had been given — answered "我目前没有
		 * 联网搜索的工具", contradicting the three pages it had just read. Following up
		 * on a search is the common case, so the state persists until it is switched
		 * off, and `saveDraft` keeps it across a reload.
		 */
		toggleWebSearch() {
			if (this.streaming || this.pendingComposer || this.uploadingAssets) return
			this.webSearch = !this.webSearch
			this.saveDraft()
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
			const webSearch = this.webSearch
			// Establish the conversation before clearing the composer. If creation
			// fails, the user's text and selected images remain exactly where they are.
			if (!this.currentConv && !(await this.newConversation())) return
			if (!this.currentConv || !this.currentId) return
			// Creating the first conversation restores its empty draft. Put the user's
			// captured authorization back immediately so the active highlight matches
			// the request just sent and remains on until they explicitly switch it off.
			this.webSearch = webSearch
			if (!(await this.flushSettingsSave())) {
				this.showSettings = true
				this.toast("对话设置保存失败，请重试后再发送")
				return
			}
			const draftConversationId = this.currentId
			const assetIds = selectedAssets.map((a) => a.id)
			this.closeSlashMenu()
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
				webSearch,
				knownUserMessageIds: this.currentMessages
					.filter((message) => message.role === "user" && message.id)
					.map((message) => message.id),
			})
			const sent = await this.sendToCurrent(text, assetIds, "", webSearch)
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
			this.restoreUnsentComposer(
				pending.conversationId,
				pending.text,
				pending.assets,
				pending.webSearch === true,
			)
		},

		restoreUnsentComposer(conversationId, text, assets, webSearch = false) {
			const restoredAssets = normalizeComposerAssets(assets)
			if (this.currentId === conversationId) {
				this.webSearch ||= webSearch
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
					webSearch,
				}),
			)
		},

		/**
		 * Deliver one composed turn.
		 *
		 * With `editMessageId` the turn is inserted as a sibling of that user message
		 * instead of appended, which is how editing branches in place: the original
		 * wording stays on its own branch of this same conversation.
		 */
		async sendToCurrent(text, assetIds = [], editMessageId = "", webSearch = this.webSearch) {
			if (this.streaming || (!text.trim() && assetIds.length === 0)) return false
			if (!this.model) {
				this.error = "没有可用模型，请先配置并启用至少一个渠道"
				return false
			}
			if (!this.currentConv && !(await this.newConversation())) return false
			if (!this.currentConv) return false
			if (!(await this.flushSettingsSave())) {
				this.showSettings = true
				this.toast("对话设置保存失败，请重试后再生成")
				return false
			}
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
				webSearch,
				text: text.trim(),
				assetIds,
			}
			if (editMessageId) payload.editMessageId = editMessageId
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
				this.startStreamingMetrics()
				this.saveDraft()
			} catch {
				this.streaming = false
				this.finishStreamingMetrics()
				this.setNotice("消息未发送，请检查连接后重试")
				return false
			}
			this.setConnection("online")
			this.$nextTick(() => this.autoResize(this.$refs.inputEl))
			return true
		},

		/**
		 * Answer one assistant message again, in place.
		 *
		 * The server adds an empty streaming sibling next to `messageId` and streams
		 * into it, so the previous answer stays readable behind the `< 1/3 >` control
		 * instead of being copied into a separate conversation. No user message is
		 * created, and there is nothing to restore to the composer if delivery fails —
		 * which is the whole difference from `sendToCurrent`.
		 */
		async sendRegenerate(messageId) {
			if (this.streaming || !this.currentConv || !messageId) return false
			if (!this.model) {
				this.error = "没有可用模型，请先配置并启用至少一个渠道"
				return false
			}
			if (!(await this.flushSettingsSave())) {
				this.showSettings = true
				this.toast("对话设置保存失败，请重试后再生成")
				return false
			}
			this.error = ""
			this.lastNotice = ""
			this.cancelReconnect()
			this.wsIntentionalClose = false
			const seq = ++this.sendSeq
			this.streaming = true
			const payload = {
				type: "regenerate",
				conversationId: this.currentConv.id,
				messageId,
				model: this.model,
				systemPrompt: this.systemPrompt,
				reasoningEffort: this.reasoningEffort,
				webSearch: this.webSearch,
			}
			if (!(await this.openSocketWithRetry(seq))) return false
			// Stop (or a newer send) may have superseded this attempt while we
			// awaited CONNECTING — do not deliver a run the user already cancelled.
			if (this.sendSeq !== seq) return false
			if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
				this.streaming = false
				return false
			}
			// A retried attempt cleared the gate via settleFail; re-arm it.
			this.streaming = true
			try {
				this.ws.send(JSON.stringify(payload))
				this.startStreamingMetrics()
				this.saveDraft()
			} catch {
				this.streaming = false
				this.finishStreamingMetrics()
				this.setNotice("重试未发送，请检查连接后重试")
				return false
			}
			this.setConnection("online")
			return true
		},

		/** Resume one transiently failed assistant row without adding a user message or branch. */
		async continueMessage(message) {
			if (this.streaming || this.pendingComposer || !this.currentConv || !message?.id) return false
			if (!this.isContinuableMessage(message)) return false
			if (!this.model) {
				this.error = "没有可用模型，请先配置并启用至少一个渠道"
				return false
			}
			if (!(await this.flushSettingsSave())) {
				this.showSettings = true
				this.toast("对话设置保存失败，请重试后再继续")
				return false
			}
			this.error = ""
			this.lastNotice = ""
			this.cancelReconnect()
			this.wsIntentionalClose = false
			const seq = ++this.sendSeq
			this.streaming = true
			const payload = {
				type: "continue",
				conversationId: this.currentConv.id,
				messageId: message.id,
				model: this.model,
				systemPrompt: this.systemPrompt,
				reasoningEffort: this.reasoningEffort,
			}
			if (!(await this.openSocketWithRetry(seq))) return false
			if (this.sendSeq !== seq || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
				this.streaming = false
				return false
			}
			this.streaming = true
			try {
				this.ws.send(JSON.stringify(payload))
				this.startStreamingMetrics()
			} catch {
				this.streaming = false
				this.finishStreamingMetrics()
				this.setNotice("继续请求未发送，请检查连接后重试")
				return false
			}
			this.setConnection("online")
			this.stickToBottom()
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
					// An ordinary send may be retried or restored to the composer. A
					// detached run still exists server-side, so a failed replacement
					// handshake must not unlock a second send while reconnect continues.
					this.streaming = this.detachedRun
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
						// The socket is gone, not the server run. onSocketClosed keeps the
						// composer gated until REST proves that run reached a terminal state.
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
				this.streaming = false
				this.finishStreamingMetrics()
				this.setConnection("idle")
				return
			}
			// The backend keeps the run detached from the socket, so recover by
			// reconnecting with bounded backoff and re-reading the conversation.
			this.detachedRun = true
			this.streaming = true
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
			let sentQueuedStop = false
			if (this.detachedRun && this.detachedStopRequested) {
				if (!this.sendDetachedStop()) {
					this.setConnection("reconnecting", "停止请求尚未发送，正在重新连接…")
					try {
						this.ws?.close()
					} catch {
						/* the close handler and retry budget remain authoritative */
					}
					this.scheduleReconnect()
					return
				}
				sentQueuedStop = true
			}
			// Reset only after every action that required the replacement socket has
			// actually been sent. Otherwise a broken OPEN socket could retry forever.
			this.reconnect.attempt = 0
			if (!sentQueuedStop) this.setConnection("online")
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
						// The banner's retry action is keyed by connection=failed. A plain
						// notice left the composer locked with no action except refreshing.
						this.setConnection("failed", `补拉对话失败：${err.message}`)
						return
					}
					if (generation !== this.convGeneration || this.currentId !== id) return
					const stillActive = this.applyRemoteConversation(data.conversation)
					if (!stillActive) {
						this.streaming = false
						this.finishStreamingMetrics?.()
						this.detachedRun = false
						this.detachedStopRequested = false
						// REST is authoritative for the detached run. If it reached a terminal
						// state, a stale socket-failure banner no longer describes the page.
						if (this.connection === "failed") this.connection = "idle"
						this.setNotice("")
						return
					}
					// REST confirms that generation is still running. Keep the composer
					// locked and the stop action in its fixed slot until a terminal snapshot.
					this.streaming = true
					this.detachedRun = true
					await delay(RESYNC_POLL_INTERVAL_MS)
					if (generation !== this.convGeneration || this.currentId !== id) return
					// A new live run can supersede recovery only after the detached run has
					// reached a terminal state. Do not mistake the restored UI busy flag for
					// a socket that will deliver the old run's terminal frame.
					if (this.streaming && !this.detachedRun) return
				}
				if (this.pendingComposer?.conversationId === id) {
					this.streaming = false
					this.finishStreamingMetrics?.()
					this.detachedRun = false
					this.detachedStopRequested = false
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
			if (!this.conversationTitleDirty) this.conversationTitle = next.title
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
				if (!this.conversationTitleDirty) this.conversationTitle = this.currentConv.title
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
				this.finishStreamingMetrics()
				this.detachedRun = false
				this.detachedStopRequested = false
				this.clearPendingComposer()
				this.cancelReconnect()
				if (event.message.status === "error") {
					this.error ||= "生成失败：请检查渠道状态或稍后重试"
				} else if (this.hasPendingAsk(event.message)) {
					this.toast("等待你的回答")
					this.$nextTick(() => {
						document.querySelector(
							".ask-user-dock .ask-user-option, .ask-user-dock .ask-user-question",
						)?.focus()
					})
				} else {
					this.toast("完成")
				}
			} else if (event.type === "stopped") {
				this.discardDeltas(event.message?.id)
				if (event.message) this.mergeMessage(event.message)
				this.streaming = false
				this.finishStreamingMetrics()
				this.detachedRun = false
				this.detachedStopRequested = false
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
				this.finishStreamingMetrics()
				this.detachedRun = false
				this.detachedStopRequested = false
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
			this.recordStreamingDelta(text)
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
			mergeActivePathMessage(this.currentConv.messages, msg)
			for (const part of msg.content || []) {
				if (part.type === "ask_user" && part.status === "answered") {
					if (this.askPresentationPart?.requestId === part.requestId) {
						this.askPresentationAnswers = {
							...(this.askDrafts[part.requestId] || this.askPresentationAnswers),
						}
					}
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
			// For a detached run, a missing socket queues the stop and reconnects; the
			// button must not silently do nothing or unlock a second send. For an
			// ordinary pre-send CONNECTING socket, close it and restore the composer.
			this.sendSeq += 1
			this.cancelReconnect()
			const socket = this.ws
			if (this.detachedRun) {
				this.detachedStopRequested = true
				this.streaming = true
				if (this.sendDetachedStop()) {
					void this.resyncCurrentConversation()
				} else {
					this.setConnection("reconnecting", "正在重新连接以停止生成…")
					void this.runReconnect()
				}
				return
			}
			if (!socket || socket.readyState !== WebSocket.OPEN) {
				this.streaming = false
				if (socket && socket.readyState === WebSocket.CONNECTING) {
					this.wsIntentionalClose = true
					try {
						socket.close()
					} catch {
						/* ignore */
					}
				}
				return
			}
			try {
				// conversationId lets the server identify the active run.
				socket.send(JSON.stringify({ type: "stop", conversationId: this.currentId || undefined }))
				if (this.pendingComposer) {
					// A stop can win before the server emits its first message. In that
					// case no terminal event exists. A reconnected socket likewise does not
					// receive the old socket's terminal frame. In both cases REST resync is
					// the authoritative completion path.
					void this.resyncCurrentConversation()
				}
			} catch {
				// The stop frame did not leave this page. Treat the still-running task as
				// detached and retry adoption instead of unlocking a conflicting send.
				this.detachedRun = true
				this.detachedStopRequested = true
				this.streaming = true
				this.setConnection("reconnecting", "停止请求尚未发送，正在重新连接…")
				void this.runReconnect()
			}
		},

		/** Send a queued stop once a reconnecting socket can adopt the old run. */
		sendDetachedStop() {
			const socket = this.ws
			if (!socket || socket.readyState !== WebSocket.OPEN) return false
			try {
				socket.send(JSON.stringify({ type: "stop", conversationId: this.currentId || undefined }))
				this.detachedStopRequested = false
				this.connection = "online"
				this.setNotice("正在停止生成…")
				return true
			} catch {
				return false
			}
		},

		/**
		 * Regenerate the newest answer as a sibling of itself.
		 *
		 * This used to fork the whole thread into a new conversation and resend the
		 * previous user turn, which left one sidebar entry per retry. The answer is now
		 * re-run in place: the old wording stays reachable through the `< 1/3 >`
		 * control on the same row, and no user message is created.
		 */
		async retryLastMessage() {
			if (this.streaming || this.pendingComposer || !this.currentConv) return
			if (!this.model) {
				this.error = "没有可用模型，请先配置并启用至少一个渠道"
				return
			}
			// An ask-response message is stored like any other user turn but was never
			// typed into the composer, and it is not rendered as one either. Retrying it
			// would resend the joined answer labels as a fresh ordinary message — text
			// the user never wrote, from a turn they cannot see. Its presence is what
			// tells us a composed turn exists to be answered again.
			const prev = [...this.currentMessages].reverse().find((message) =>
				message.role === "user" && !this.isAskResponseMessage(message)
			)
			if (!prev) {
				this.error = "没有可重试的用户消息"
				return
			}
			// Regenerate the head of the last visible assistant row, not its folded
			// ask-user continuation: the head is the message the branch control pages
			// through, so retrying and paging must agree on which variants exist.
			const target = this.lastAssistantHeadIndex()
			if (target < 0) {
				this.error = "没有可重试的回复"
				return
			}
			// Retrying is an explicit intent to follow the new output.
			this.stickToBottom()
			await this.sendRegenerate(this.currentMessages[target]?.id)
		},

		/** Index of the newest assistant message that owns a visible row. */
		lastAssistantHeadIndex() {
			for (let i = this.currentMessages.length - 1; i >= 0; i--) {
				const message = this.currentMessages[i]
				if (message?.role !== "assistant") continue
				if (this.isAskContinuationMessage(message, i)) continue
				return i
			}
			return -1
		},

		openMessageEditor(idx) {
			const source = this.currentMessages[idx]
			if (!source || this.streaming) return
			clearTimeout(this.editorResetTimer)
			this.editorResetTimer = null
			this.editor = { open: true, idx, text: plainText(source), role: source.role, saving: false }
			this.$nextTick(() => this.$refs.editorEl?.focus())
		},

		closeMessageEditor() {
			if (!this.editor.saving) {
				this.hideMessageEditor()
				this.$nextTick(() => this.$refs.inputEl?.focus())
			}
		},

		/** Keep the edited content mounted until the modal's leave animation finishes. */
		hideMessageEditor() {
			clearTimeout(this.editorResetTimer)
			this.editor = { ...this.editor, open: false }
			this.editorResetTimer = setTimeout(() => {
				if (!this.editor.open) {
					this.editor = { open: false, idx: -1, text: "", role: "user", saving: false }
				}
				this.editorResetTimer = null
			}, 300)
		},

		trapEditorFocus(event) {
			window.trapFocus(event, this.$refs.editorModal)
		},

		/**
		 * Save an edited message as a new branch of this same conversation.
		 *
		 * A user turn goes over the socket with `editMessageId`, so the server inserts
		 * the new wording as a sibling and answers it. An assistant turn is recorded as
		 * another variant over REST with no generation. Neither switches conversation:
		 * the original wording stays reachable through the `< 1/3 >` control.
		 */
		async submitMessageEdit() {
			if (!this.editor.text.trim()) return
			const source = this.currentMessages[this.editor.idx]
			if (!source || this.streaming || this.pendingComposer) return
			const editedText = this.editor.text.trim()
			this.editor.saving = true
			if (source.role === "user") {
				// Editing is an explicit intent to follow the new answer.
				this.stickToBottom()
				const sent = await this.sendToCurrent(editedText, assetIdsOf(source), source.id)
				// Keep the modal (and the typed text) in place if delivery failed, so the
				// edit is not silently lost to a dropped socket.
				if (!sent) {
					this.editor.saving = false
					this.error ||= "编辑未发送，请检查连接后重试"
					return
				}
				this.hideMessageEditor()
				return
			}
			try {
				const data = await apiChat(
					`/api/chat/conversations/${encodeURIComponent(this.currentConv.id)}/messages/${
						encodeURIComponent(source.id)
					}/variant`,
					{
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ text: editedText }),
					},
				)
				this.hideMessageEditor()
				this.currentConv = normalizeConversation(data.conversation)
				this.upsertConversation(this.currentConv)
				this.toast("已保存为新分支")
			} catch (err) {
				this.editor.saving = false
				if (!isAbortError(err)) this.error = `编辑失败：${err.message}`
			}
		},

		/**
		 * Page one message onto its previous or next variant.
		 *
		 * The server rewrites a single pointer and returns the whole active path, so the
		 * response is applied authoritatively — the transcript below the switch belongs
		 * to whichever variant is now current, and merging would strand the old one.
		 */
		async switchBranch(msg, direction) {
			if (this.streaming || this.pendingComposer || this.pendingAskPart) return
			if (!msg?.id || !this.currentConv) return
			try {
				const data = await apiChat(
					`/api/chat/conversations/${encodeURIComponent(this.currentConv.id)}/messages/${
						encodeURIComponent(msg.id)
					}/branch`,
					{
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ direction }),
					},
				)
				this.currentConv = normalizeConversation(data.conversation)
				this.upsertConversation(this.currentConv)
			} catch (err) {
				// 409 means there was no sibling that way, so the arrow should already
				// have been disabled. Nothing was lost and nothing needs explaining.
				if (err?.status === 409 || isAbortError(err)) return
				this.error = `切换分支失败：${err.message}`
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

		async deleteMsg(idx, element = null) {
			const source = this.currentMessages[idx]
			if (!source || !this.currentConv || this.streaming) return
			try {
				const data = await apiChat(
					`/api/chat/conversations/${encodeURIComponent(this.currentConv.id)}/messages/${
						encodeURIComponent(source.id)
					}`,
					{ method: "DELETE" },
				)
				this.animateListRemoval(element, () => {
					this.currentConv = normalizeConversation(data.conversation)
					this.upsertConversation(this.currentConv)
				})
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

		renderTransitionText(element, value) {
			const text = String(value || "")
			if (textRenderValues.get(element) === text) return
			clearTimeout(textRenderTimers.get(element))
			textRenderValues.set(element, text)
			// `x-show` begins its leave phase in the same reactive flush as this
			// effect. Keep the outgoing copy visible until that phase is over;
			// otherwise banners and toasts animate away as empty boxes.
			if (!text && element.textContent) {
				const timer = setTimeout(() => {
					if (textRenderValues.get(element) === "") element.textContent = ""
					textRenderTimers.delete(element)
				}, 280)
				textRenderTimers.set(element, timer)
				return
			}
			element.textContent = text
			if (globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return
			element.getAnimations().forEach((animation) => animation.cancel())
			element.animate(
				[
					{ opacity: 0.35, transform: "translateY(2px)" },
					{ opacity: 1, transform: "translateY(0)" },
				],
				{ duration: 180, easing: "cubic-bezier(.22,1,.36,1)" },
			)
		},

		/**
		 * Replace rendered Markdown without making state changes look like a hard cut.
		 * Ordinary deltas only animate the measured height; a semantic state change
		 * (thinking → answer, generating → image/error, streaming → settled) also
		 * keeps a visual clone of the outgoing subtree for a short crossfade.
		 */
		renderMessageInto(element, msg) {
			const html = renderMessage(msg)
			if (element.innerHTML === html) return
			const reduced = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches
			const nextState = messageVisualState(msg)
			const previousState = element.dataset.visualState || ""
			const stateChanged = Boolean(previousState && previousState !== nextState)
			const startHeight = element.getBoundingClientRect().height
			const outgoing = !reduced && stateChanged && element.childElementCount
				? messageContentSnapshot(element)
				: null

			clearTimeout(messageRenderTimers.get(element))
			element.classList.remove("is-message-resizing", "is-message-state-entering")
			element.style.height = ""
			element.innerHTML = html
			element.dataset.visualState = nextState
			if (reduced) return

			if (outgoing) element.append(outgoing)
			const endHeight = element.scrollHeight
			if (Math.abs(endHeight - startHeight) >= 1) {
				element.style.height = `${startHeight}px`
				void element.offsetHeight
				element.classList.add("is-message-resizing")
				requestAnimationFrame(() => {
					element.style.height = `${endHeight}px`
				})
			}
			if (stateChanged) element.classList.add("is-message-state-entering")
			const timer = setTimeout(() => {
				outgoing?.remove()
				element.classList.remove("is-message-resizing", "is-message-state-entering")
				element.style.height = ""
				messageRenderTimers.delete(element)
			}, 240)
			messageRenderTimers.set(element, timer)
		},

		/** Immediate data removal with a visual leave and FLIP reflow. */
		animateListRemoval(element, mutate) {
			const reduced = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches
			if (!element?.isConnected || reduced || typeof element.animate !== "function") {
				return mutate()
			}
			const parent = element.parentElement
			const siblings = parent
				? [...parent.children].filter((item) => item !== element).map((item) => ({
					element: item,
					rect: item.getBoundingClientRect(),
				}))
				: []
			const rect = element.getBoundingClientRect()
			const ghost = element.cloneNode(true)
			stripReactiveBindings(ghost)
			ghost.setAttribute("aria-hidden", "true")
			ghost.setAttribute("inert", "")
			ghost.classList.add("ui-removal-ghost")
			Object.assign(ghost.style, {
				position: "fixed",
				left: `${rect.left}px`,
				top: `${rect.top}px`,
				width: `${rect.width}px`,
				height: `${rect.height}px`,
				margin: "0",
				zIndex: "40",
			})
			document.body.append(ghost)
			const result = mutate()
			ghost.animate(
				[
					{ opacity: 1, transform: "translateY(0) scale(1)" },
					{ opacity: 0, transform: "translateY(-5px) scale(.97)" },
				],
				{
					duration: 180,
					easing: "cubic-bezier(.4,0,.2,1)",
					fill: "forwards",
				},
			).finished.finally(() => ghost.remove())
			this.$nextTick(() => {
				for (const item of siblings) {
					if (!item.element.isConnected) continue
					const next = item.element.getBoundingClientRect()
					const x = item.rect.left - next.left
					const y = item.rect.top - next.top
					if (Math.abs(x) < 0.5 && Math.abs(y) < 0.5) continue
					item.element.animate(
						[{ transform: `translate(${x}px, ${y}px)` }, { transform: "translate(0, 0)" }],
						{ duration: 220, easing: "cubic-bezier(.22,1,.36,1)" },
					)
				}
			})
			return result
		},

		/** Images in one message become ordinary actions below that message. */
		messageImageAssets(msg) {
			return (msg?.content || []).filter((part) =>
				part.type === "asset" && part.assetId && part.mime?.startsWith("image/")
			)
		},

		openImagePreview(assetId, trigger = null) {
			const seen = new Set()
			const items = this.currentMessages
				.flatMap((message) => this.messageImageAssets(message))
				.filter((part) => {
					if (seen.has(part.assetId)) return false
					seen.add(part.assetId)
					return true
				})
				.map((part) => ({
					id: part.assetId,
					// Build the same-origin URL from the opaque id. The transcript's
					// persisted URL is untrusted and must not bypass the HTML sanitizer
					// through Alpine's direct `src` binding.
					url: `/api/chat/assets/${encodeURIComponent(part.assetId)}`,
					alt: part.prompt || part.name || "图片预览",
					name: part.name || "图片",
				}))
			const index = items.findIndex((item) => item.id === assetId)
			if (index < 0) return
			this.imagePreview = { open: true, items, index, trigger }
			document.documentElement.classList.add("image-preview-open")
			this.$nextTick(() => this.$refs.imagePreviewClose?.focus())
		},

		closeImagePreview() {
			if (!this.imagePreview.open) return
			const trigger = this.imagePreview.trigger
			this.imagePreview = { open: false, items: [], index: 0, trigger: null }
			document.documentElement.classList.remove("image-preview-open")
			this.$nextTick(() => trigger?.isConnected && trigger.focus())
		},

		stepImagePreview(delta) {
			const count = this.imagePreview.items.length
			if (!this.imagePreview.open || count < 2) return
			this.imagePreview.index = (this.imagePreview.index + delta + count) % count
		},

		trapImagePreviewFocus(event) {
			window.trapFocus(event, this.$refs.imagePreviewDialog)
		},

		get activePreviewImage() {
			return this.imagePreview.items[this.imagePreview.index] || null
		},

		// ── Streaming metrics ───────────────────────────────────────────────

		startStreamingMetrics() {
			globalThis.clearInterval(this.streamingMetricsTimer)
			globalThis.clearTimeout(this.streamingMetricsHideTimer)
			this.streamingMetricsText = ""
			this.streamingMetricsStartedAt = Date.now()
			this.streamingMetricsFirstTokenAt = 0
			this.streamingMetrics = {
				active: true,
				settled: false,
				tokenCount: 0,
				tokensPerSec: 0,
				elapsedSec: 0,
			}
			this.streamingMetricsTimer = globalThis.setInterval(
				() => this.updateStreamingMetrics(),
				250,
			)
		},

		recordStreamingDelta(text) {
			if (!this.streamingMetrics.active || this.streamingMetrics.settled) {
				this.startStreamingMetrics()
			}
			if (!this.streamingMetricsFirstTokenAt) this.streamingMetricsFirstTokenAt = Date.now()
			this.streamingMetricsText += text
			this.streamingMetrics.tokenCount = estimateOutputTokens(this.streamingMetricsText)
			this.updateStreamingMetrics()
		},

		updateStreamingMetrics() {
			if (!this.streamingMetrics.active || !this.streamingMetricsStartedAt) return
			const now = Date.now()
			this.streamingMetrics.elapsedSec = Math.max(
				0,
				(now - this.streamingMetricsStartedAt) / 1000,
			)
			const tokenElapsed = this.streamingMetricsFirstTokenAt
				? Math.max(0.1, (now - this.streamingMetricsFirstTokenAt) / 1000)
				: 0
			this.streamingMetrics.tokensPerSec = tokenElapsed
				? this.streamingMetrics.tokenCount / tokenElapsed
				: 0
		},

		finishStreamingMetrics() {
			if (!this.streamingMetrics.active) return
			this.updateStreamingMetrics()
			globalThis.clearInterval(this.streamingMetricsTimer)
			globalThis.clearTimeout(this.streamingMetricsHideTimer)
			this.streamingMetricsTimer = null
			this.streamingMetrics.settled = true
			this.streamingMetricsHideTimer = globalThis.setTimeout(
				() => this.resetStreamingMetrics(),
				this.streamingMetrics.tokenCount ? 5000 : 1600,
			)
		},

		resetStreamingMetrics() {
			globalThis.clearInterval(this.streamingMetricsTimer)
			globalThis.clearTimeout(this.streamingMetricsHideTimer)
			this.streamingMetricsTimer = null
			this.streamingMetricsHideTimer = null
			this.streamingMetricsText = ""
			this.streamingMetricsStartedAt = 0
			this.streamingMetricsFirstTokenAt = 0
			this.streamingMetrics = {
				active: false,
				settled: false,
				tokenCount: 0,
				tokensPerSec: 0,
				elapsedSec: 0,
			}
		},

		formatMetricDuration(seconds) {
			const value = Number(seconds) || 0
			return value < 10 ? `${value.toFixed(1)} s` : `${Math.round(value)} s`
		},

		// ── Scrolling ───────────────────────────────────────────────────────

		/** Track whether the reader is parked at the bottom of the transcript. */
		bindScrollTracking() {
			const el = this.$refs.msgContainer
			if (!el || this.scrollBound) return
			this.scrollBound = true
			el.addEventListener("scroll", () => {
				this.atBottom = isNearBottom(el)
				this.canScrollTop = el.scrollTop > Math.max(240, el.clientHeight * 0.5)
				if (this.atBottom) this.pendingBelow = false
			}, { passive: true })
		},

		scrollToBottom() {
			const el = this.$refs.msgContainer
			if (el) {
				el.scrollTop = el.scrollHeight
				this.canScrollTop = el.scrollTop > Math.max(240, el.clientHeight * 0.5)
			}
		},

		scrollToTop() {
			const el = this.$refs.msgContainer
			if (el) el.scrollTo({ top: 0, behavior: "smooth" })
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
			})
		},

		stickToBottom() {
			this.atBottom = true
			this.pendingBelow = false
			this.$nextTick(() => {
				this.scrollToBottom()
			})
		},

		/** "回到最新": jump back to the newest output. */
		jumpToLatest() {
			this.atBottom = true
			this.pendingBelow = false
			const el = this.$refs.msgContainer
			if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" })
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
			clearTimeout(this.toastTimer)
			this.toastMsg = message
			this.toastTimer = setTimeout(() => {
				this.toastMsg = ""
				this.toastTimer = null
			}, 1400)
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
 * So messages older than the page are kept, in place. Messages *within* the
 * page's range are not: the page is the authoritative active path over the span
 * it covers, and a local message it does not mention has been branched away
 * from. Keeping those was a real bug once conversations became trees — after a
 * regenerate or an edit the superseded sibling is legitimately absent from the
 * page, and preserving it rendered both variants at once as though they were
 * consecutive turns. The cut is `createdAt` against the page's oldest entry:
 * within the range the page decides, before it the local copy survives.
 *
 * The page's own entries are applied in the order the server sent them and win
 * on conflict. Conversation-level fields (title and model) come from the
 * incoming payload for the same reason.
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
	// Start of the span the page speaks for. With no page there is nothing to
	// contradict what is already held, so nothing may be dropped.
	const pageStart = page.messages.length
		? Math.min(...page.messages.map((msg) => messageOrder(msg)))
		: Infinity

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
			continue
		}
		// Unmentioned: older than the page is pagination, inside it is a branch
		// the reader has moved off.
		if (messageOrder(msg) < pageStart) merged.push(msg)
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

/** Sort key for merging: the server's clock, falling back to local arrival. */
function messageOrder(msg) {
	const value = Number(msg?.createdAt ?? msg?.timestamp)
	return Number.isFinite(value) ? value : 0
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

/**
 * Locate the variant on the current path that `incoming` supersedes.
 *
 * Parent ids are the tree identity. Role is included as a corruption guard: a
 * valid chat tree alternates user/assistant at an ordinary turn, and replacing a
 * differently-role sibling would hide data if a malformed frame ever arrived.
 */
function mergeActivePathMessage(messages, incoming) {
	const siblingIndex = incoming?.id && incoming.parentId !== undefined
		? messages.findIndex((message) =>
			message?.id !== incoming.id && message?.parentId === incoming.parentId &&
			message?.role === incoming.role
		)
		: -1
	if (siblingIndex >= 0) {
		// A new id under the same parent is a new variant, not the next turn.
		// Everything below the old sibling is its private subtree and leaves the
		// active path with it. New descendants arrive in subsequent frames.
		messages.splice(siblingIndex, Infinity, incoming)
		return siblingIndex
	}
	const exactIndex = messages.findIndex((message) => message?.id === incoming?.id)
	if (exactIndex >= 0) {
		messages.splice(exactIndex, 1, incoming)
		return exactIndex
	}
	messages.push(incoming)
	return messages.length - 1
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

/**
 * Estimate mixed-language output tokens without shipping a model-specific vocabulary.
 * The badge is explicitly marked as estimated; this is a live reading aid, not billing data.
 */
function estimateOutputTokens(text) {
	let denseCharacters = 0
	let spacedText = ""
	for (const character of String(text || "")) {
		if (/[^\u0000-\u024f\s]/u.test(character)) denseCharacters += 1
		else spacedText += character
	}
	const spacedTokens = (spacedText.match(/\S+/g) || []).reduce(
		(total, piece) => total + Math.max(1, Math.ceil(piece.length / 4)),
		0,
	)
	return denseCharacters + spacedTokens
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
		} else if (part.type === "tool_activity") {
			sig += `|u${part.callId || ""}:${part.name || ""}:${part.status || ""}:${part.detail || ""}:${
				part.message || ""
			}`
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

function messageVisualState(msg) {
	const content = msg?.content || []
	const activity = [...content].reverse().find((part) => part.type === "tool_activity")
	if (activity?.status === "running") return "tool-running"
	const generation = [...content].reverse().find((part) => part.type === "image_generation")
	if (generation) return generation.status === "failed" ? "image-failed" : "image-generating"
	if (content.some((part) => part.type === "error")) return "error"
	if (content.some((part) => part.type === "asset")) return "asset"
	if (!msg?.streaming) return "settled"
	const hasAnswer = content.some((part) => part.type === "text" && part.text)
	if (hasAnswer) return "streaming-answer"
	const hasReasoning = content.some((part) => part.type === "reasoning" && part.text)
	return hasReasoning ? "reasoning" : "thinking"
}

const TOOL_ACTIVITY_COPY = {
	web_search: { running: "正在搜索网页", success: "已搜索网页", error: "网页搜索失败" },
	fetch_url: { running: "正在读取网页", success: "已读取网页", error: "网页读取失败" },
	remember: { running: "正在保存记忆", success: "已保存记忆", error: "记忆保存失败" },
	forget: { running: "正在删除记忆", success: "已删除记忆", error: "记忆删除失败" },
	current_time: { running: "正在读取时间", success: "已读取时间", error: "时间读取失败" },
}

const TOOL_ACTIVITY_ICONS = {
	web_search: "web-search",
	fetch_url: "fetch-url",
	remember: "remember",
	forget: "forget",
	current_time: "current-time",
}

function toolActivityLabel(part) {
	return TOOL_ACTIVITY_COPY[part?.name]?.[part?.status] ||
		(part?.status === "running"
			? "正在使用工具"
			: part?.status === "error"
			? "工具执行失败"
			: "工具执行完成")
}

/** Keep tool context useful at a glance without turning the status into a log dump. */
function compactToolActivityText(value, limit = 96) {
	const text = String(value || "").replace(/\s+/g, " ").trim()
	if (!text) return ""
	const chars = [...text]
	return chars.length > limit ? `${chars.slice(0, limit - 1).join("")}…` : text
}

/**
 * A visited URL is identified by host and path. Query strings and fragments are
 * deliberately omitted: they are mostly tracking noise and can contain tokens.
 */
function readableToolActivityUrl(value) {
	try {
		const url = new URL(String(value || ""))
		if (!/^https?:$/.test(url.protocol)) return ""
		const path = url.pathname === "/" ? "" : url.pathname
		const queryHint = url.search ? (path ? "?…" : "/?…") : ""
		return compactToolActivityText(`${url.host}${path}${queryHint}`)
	} catch {
		return ""
	}
}

function toolActivityDisplayDetail(part) {
	const detail = compactToolActivityText(part?.detail)
	if (!detail) return ""
	switch (part?.name) {
		case "web_search":
		case "remember":
			return `“${detail}”`
		case "fetch_url":
			return readableToolActivityUrl(part.detail)
		case "forget":
			return `记忆 ${detail}`
		default:
			return detail
	}
}

function messageContentSnapshot(element) {
	const snapshot = document.createElement("div")
	snapshot.className = "message-content-outgoing"
	snapshot.setAttribute("aria-hidden", "true")
	snapshot.setAttribute("inert", "")
	for (const child of [...element.childNodes]) {
		if (child instanceof Element && child.classList.contains("message-content-outgoing")) continue
		snapshot.append(child.cloneNode(true))
	}
	return snapshot
}

function inertAskSnapshot(source) {
	if (!source) return null
	const snapshot = source.cloneNode(true)
	snapshot.classList.add("ask-user-swap-outgoing")
	snapshot.setAttribute("inert", "")
	stripReactiveBindings(snapshot)
	return snapshot
}

function stripReactiveBindings(root) {
	for (const element of [root, ...root.querySelectorAll("*")]) {
		for (const attribute of [...element.attributes]) {
			if (
				attribute.name.startsWith("x-") || attribute.name.startsWith(":") ||
				attribute.name.startsWith("@")
			) element.removeAttribute(attribute.name)
		}
	}
}

function renderAnsweredAskUser(part) {
	const answers = new Map(
		(part.answers || []).map((answer) => [answer.questionId, String(answer.value || "")]),
	)
	const items = (part.questions || []).map((question) =>
		`<span class="ask-user-answered-item"><small>${
			escHtml(question.header || question.question || "问题")
		}</small><strong>${escHtml(answers.get(question.id) || "未填写")}</strong></span>`
	).join("")
	if (!items) return ""
	return `<div class="ask-user-answered" role="note" aria-label="问题已回答"><span class="ask-user-answered-mark" aria-hidden="true"></span>${items}</div>`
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
					`<figure class="asset-figure"><button class="asset-preview-trigger" type="button" data-preview-asset-id="${
						escAttr(part.assetId)
					}" aria-label="放大预览：${escAttr(described)}"><img src="${escAttr(part.url)}" alt="${
						escAttr(described)
					}" loading="lazy"><span class="asset-preview-hint" aria-hidden="true">放大</span></button>${caption}</figure>`,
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
		} else if (part.type === "ask_user" && part.status === "answered") {
			html.push(renderAnsweredAskUser(part))
		} else if (part.type === "tool_activity") {
			const status = ["running", "success", "error"].includes(part.status) ? part.status : "error"
			const label = toolActivityLabel(part)
			const diagnostic = status === "error" && part.message ? String(part.message) : ""
			const title = diagnostic ? ` title="${escAttr(diagnostic)}"` : ""
			const detail = toolActivityDisplayDetail(part)
			const context = detail ? `${label}：${detail}` : label
			const ariaLabel = diagnostic ? `${context}；${diagnostic}` : context
			const icon = TOOL_ACTIVITY_ICONS[part.name] || "generic"
			html.push(
				`<div class="tool-status-line is-${status}" role="status" aria-label="${
					escAttr(ariaLabel)
				}"${title}><span class="tool-status-icon is-${
					escAttr(icon)
				}" aria-hidden="true"></span><span class="tool-status-label">${escHtml(label)}</span>${
					detail
						? `<span class="tool-status-separator" aria-hidden="true">·</span><span class="tool-status-detail" title="${
							escAttr(detail)
						}">${escHtml(detail)}</span>`
						: ""
				}</div>`,
			)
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
		"data-fold-key",
		"data-reasoning-id",
		"data-preview-asset-id",
		"type",
		"title",
		"role",
		"aria-label",
		"aria-hidden",
		"aria-expanded",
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
