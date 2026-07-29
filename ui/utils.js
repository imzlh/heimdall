// ── Shared Helper Utilities for Heimdall UI ──────────────────────────────

// ── API Helpers ─────────────────────────────────────────────────────────────

const ADMIN_TOKEN_KEY = "hm_admin_token";

/** Read the optionally-configured admin token from localStorage. */
window.getAdminToken = function () {
    try {
        return localStorage.getItem(ADMIN_TOKEN_KEY) || "";
    } catch {
        return "";
    }
};

/** Persist (or clear) the admin token in localStorage. */
window.setAdminToken = function (token) {
    const trimmed = String(token ?? "").trim();
    try {
        if (trimmed) localStorage.setItem(ADMIN_TOKEN_KEY, trimmed);
        else localStorage.removeItem(ADMIN_TOKEN_KEY);
    } catch { /* storage unavailable */ }
    return trimmed;
};

/**
 * Build a human-readable Error from an API payload, expanding a backend
 * `reasons` array (validation errors) so the caller sees every rejected field
 * rather than just the top-line message.
 */
function describeApiError(payload, fallback) {
    if (payload && typeof payload === "object") {
        const errObj = payload.error && typeof payload.error === "object"
            ? payload.error
            : null;
        const message = errObj?.message ?? payload.error ?? payload.message ??
            fallback;
        const reasons = errObj?.reasons ?? payload.reasons;
        if (Array.isArray(reasons) && reasons.length > 0) {
            return `${message}：${reasons.join("；")}`;
        }
        return typeof message === "string" ? message : fallback;
    }
    return typeof payload === "string" && payload ? payload : fallback;
}

/** Pull a backend `reasons` array out of an error payload, if present. */
function extractApiReasons(payload) {
    if (!payload || typeof payload !== "object") return [];
    const errObj = payload.error && typeof payload.error === "object"
        ? payload.error
        : null;
    const reasons = errObj?.reasons ?? payload.reasons;
    if (!Array.isArray(reasons)) return [];
    return reasons.map((reason) => String(reason)).filter(Boolean);
}

/**
 * Translate a transport/HTTP failure into a short actionable Chinese sentence:
 * what happened, plus what the operator should do next. `action` names the
 * attempted operation (e.g. "保存渠道") so the text stays specific.
 *
 * Recognised cases: offline/unreachable, abort, timeout, 400 (with reasons),
 * 401, 403, 404, 409, 429 (honouring Retry-After), 5xx and 503.
 */
window.explainError = function (error, action = "操作") {
    const status = Number(error?.status ?? 0);
    const detail = String(error?.message ?? "").trim();
    const withDetail = (text) => detail && !text.includes(detail) ? `${text}（${detail}）` : text;

    if (error?.name === "AbortError" || error?.aborted) return `${action}已取消`;
    if (error?.timeout || error?.name === "TimeoutError") {
        return `${action}超时：服务未在预期时间内响应，请稍后重试`;
    }
    if (!status) {
        // No HTTP status at all means the request never completed a round trip.
        if (globalThis.navigator && globalThis.navigator.onLine === false) {
            return `${action}失败：本机网络已断开，请恢复网络后重试`;
        }
        return withDetail(`${action}失败：无法连接服务，请确认服务已启动且地址可达`);
    }
    if (status === 400 || status === 422) {
        const reasons = Array.isArray(error?.reasons) ? error.reasons : [];
        const hint = reasons.length
            ? reasons.join("；")
            : (detail || "请求内容未通过校验");
        return `${action}被拒绝：${hint}，请修正后重试`;
    }
    if (status === 401) {
        return `${action}失败：管理令牌无效或已过期，请在“设置”页更新 Admin Token`;
    }
    if (status === 403) {
        return `${action}被拒绝：来源校验未通过，请通过服务自身地址访问控制台，勿用第三方域名代理`;
    }
    if (status === 404) return withDetail(`${action}失败：目标不存在，可能已被删除，请刷新后重试`);
    if (status === 409) return withDetail(`${action}冲突：数据已被其他操作修改，请刷新后重试`);
    if (status === 429) {
        const wait = Number(error?.retryAfter ?? 0);
        return wait > 0
            ? `${action}过于频繁：已被限流，请等待 ${wait} 秒后重试`
            : `${action}过于频繁：已被限流，请稍后重试`;
    }
    if (status === 503) return `${action}失败：服务暂时不可用，请稍后重试`;
    if (status >= 500) return withDetail(`${action}失败：服务内部错误（${status}），请查看日志排查`);
    return withDetail(`${action}失败：HTTP ${status}`);
};

/**
 * Dashboard API client wrapper (sends JSON, expects JSON/Text, resolves relative to /api/admin).
 * When an admin token is configured it is sent as a Bearer credential; a 401
 * broadcasts `hm-admin-unauthorized` so the UI can prompt for a token.
 */

/**
 * Dashboard API client wrapper (sends JSON, expects JSON/Text, resolves relative to /api/admin).
 * When an admin token is configured it is sent as a Bearer credential; a 401
 * broadcasts `hm-admin-unauthorized` so the UI can prompt for a token.
 */
window.api = async function (path, opts = {}) {
    const { method = "GET", body, signal, timeoutMs = 30_000 } = opts;
    const headers = { "Content-Type": "application/json" };
    const token = window.getAdminToken();
    if (token) headers.Authorization = `Bearer ${token}`;

    // Abort on timeout so a hung upstream cannot leave the button spinning
    // forever; an externally supplied signal still wins.
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    let timedOut = false;
    let timer = 0;
    if (controller && timeoutMs > 0) {
        timer = setTimeout(() => {
            timedOut = true;
            controller.abort();
        }, timeoutMs);
    }
    const onExternalAbort = () => controller?.abort();
    if (signal && controller) {
        if (signal.aborted) controller.abort();
        else signal.addEventListener("abort", onExternalAbort, { once: true });
    }

    let res;
    try {
        res = await fetch(`/api/admin${path}`, {
            method,
            headers,
            body: body !== undefined ? JSON.stringify(body) : undefined,
            signal: controller?.signal,
        });
    } catch (cause) {
        // fetch() only rejects for transport-level problems (offline, DNS,
        // refused connection) or an abort — never for a 4xx/5xx response.
        const aborted = cause?.name === "AbortError";
        const error = new Error(
            timedOut ? "请求超时" : aborted ? "请求已取消" : "网络请求失败",
        );
        error.status = 0;
        error.timeout = timedOut;
        error.aborted = aborted && !timedOut;
        error.retryable = !error.aborted;
        error.cause = cause;
        throw error;
    } finally {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener?.("abort", onExternalAbort);
    }

    const contentType = res.headers.get("content-type") ?? "";
    const payload = contentType.includes("application/json")
        ? await res.json().catch(() => null)
        : await res.text().catch(() => "");
    if (!res.ok) {
        if (res.status === 401) {
            globalThis.dispatchEvent?.(new CustomEvent("hm-admin-unauthorized"));
        }
        const error = new Error(describeApiError(payload, res.statusText));
        error.status = res.status;
        error.reasons = extractApiReasons(payload);
        error.payload = payload;
        // 429/5xx are transient: the same request may well succeed on retry.
        error.retryable = res.status === 429 || res.status >= 500;
        if (res.status === 429) {
            const raw = res.headers.get("retry-after");
            const seconds = Number(raw);
            if (Number.isFinite(seconds) && seconds > 0) error.retryAfter = Math.ceil(seconds);
            else if (raw) {
                const at = Date.parse(raw);
                if (!Number.isNaN(at)) {
                    error.retryAfter = Math.max(1, Math.ceil((at - Date.now()) / 1000));
                }
            }
        }
        throw error;
    }
    return payload;
};

/**
 * Chat UI API client wrapper (uses absolute paths). Carries the admin token as
 * a Bearer credential when configured, so a token-gated deployment still works.
 */
window.apiJson = async function (url, init = {}) {
    const token = window.getAdminToken();
    const options = token
        ? {
            ...init,
            headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
        }
        : init;
    const res = await fetch(url, options);
    const contentType = res.headers.get("content-type") ?? "";
    const isJson = contentType.includes("application/json");
    const payload = isJson ? await res.json() : await res.text();
    if (res.ok) return payload;

    throw new Error(describeApiError(payload, `HTTP ${res.status}`));
};

window.uploadFilesIndependently = async function (files, upload, onUploaded) {
    const failures = [];
    for (const file of files) {
        try {
            const asset = await upload(file);
            onUploaded(asset);
        } catch (error) {
            failures.push({ file, error });
        }
    }
    return failures;
};

// ── Accessibility Helpers ────────────────────────────────────────────────────

const FOCUSABLE_SELECTOR = [
    "a[href]",
    "button:not([disabled])",
    "input:not([disabled])",
    "select:not([disabled])",
    "textarea:not([disabled])",
    '[tabindex]:not([tabindex="-1"])',
].join(",");

/**
 * Keep Tab focus cycling inside `container` (a simple focus trap for dialogs).
 * Call from a `keydown` handler; it only acts on the Tab key.
 */
window.trapFocus = function (event, container) {
    if (event.key !== "Tab" || !container) return;
    const focusable = Array.from(
        container.querySelectorAll(FOCUSABLE_SELECTOR),
    ).filter((el) => el.offsetParent !== null || el === document.activeElement);
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    if (event.shiftKey) {
        if (active === first || !container.contains(active)) {
            event.preventDefault();
            last.focus();
        }
    } else if (active === last) {
        event.preventDefault();
        first.focus();
    }
};

/** Focus the first interactive element inside `container`. */
window.focusFirstElement = function (container) {
    if (!container) return;
    const target = container.querySelector(FOCUSABLE_SELECTOR);
    target?.focus();
};

/** True when the event originated in a text field / editable node. */
window.isTypingTarget = function (target) {
    if (!target || typeof target !== "object") return false;
    if (target.isContentEditable) return true;
    const tag = String(target.tagName ?? "").toLowerCase();
    return tag === "input" || tag === "textarea" || tag === "select";
};

/**
 * Register single-key shortcuts on `document`. `map` is keyed by lowercase key
 * (e.g. `{ "/": fn, r: fn }`). Keys never fire while the user is typing, while
 * a modifier is held, or during IME composition — so browser and input
 * behaviour is left untouched. Returns a cleanup function.
 */
window.registerShortcuts = function (map, options = {}) {
    const { shouldSkip } = options;
    const handler = (event) => {
        if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return;
        if (window.isTypingTarget(event.target)) return;
        if (typeof shouldSkip === "function" && shouldSkip(event)) return;
        const action = map[String(event.key).toLowerCase()];
        if (typeof action !== "function") return;
        event.preventDefault();
        action(event);
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
};

// ── Formatting Helpers ──────────────────────────────────────────────────────

/** Placeholder used everywhere a value is missing/unparseable. */
window.EMPTY_VALUE = "—";

/** Coerce to a finite number, or null when the input is not usable. */
window.toFiniteNumber = function (value) {
    if (value === null || value === undefined || value === "") return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
};

window.fmtTokens = function (n) {
    if (!n || n <= 0) return "0";
    if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + "M";
    if (n >= 1_000) return (n / 1_000).toFixed(1) + "K";
    return String(n);
};

window.fmtTime = function (ts) {
    if (!ts) return "-";
    const n = window.toFiniteNumber(ts) ?? Date.parse(ts);
    if (!Number.isFinite(n)) return "-";
    const date = new Date(n);
    if (Number.isNaN(date.getTime())) return "-";
    return date.toLocaleString("zh-CN", { hour12: false });
};

window.fmtNow = function () {
    return window.fmtTime(Date.now());
};

/** Grouped integer, e.g. 1234567 → "1,234,567". Falsy/NaN → "—". */
window.fmtCount = function (value) {
    const n = window.toFiniteNumber(value);
    if (n === null) return window.EMPTY_VALUE;
    return new Intl.NumberFormat("zh-CN").format(n);
};

/** Human byte size, e.g. 1536 → "1.5 KB". */
window.fmtBytes = function (value) {
    const n = window.toFiniteNumber(value);
    if (n === null || n < 0) return window.EMPTY_VALUE;
    if (n < 1024) return `${n} B`;
    const units = ["KB", "MB", "GB", "TB"];
    let size = n / 1024;
    let unit = 0;
    while (size >= 1024 && unit < units.length - 1) {
        size /= 1024;
        unit++;
    }
    return `${size.toFixed(size >= 100 ? 0 : 1)} ${units[unit]}`;
};

/** Millisecond duration, e.g. 1500 → "1.5s", 90000 → "1m30s". */
window.fmtDuration = function (value) {
    const ms = window.toFiniteNumber(value);
    if (ms === null || ms < 0) return window.EMPTY_VALUE;
    if (ms < 1000) return `${Math.round(ms)}ms`;
    if (ms < 60_000) return `${(ms / 1000).toFixed(ms >= 10_000 ? 0 : 1)}s`;
    const totalSeconds = Math.round(ms / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    if (minutes < 60) return seconds ? `${minutes}m${seconds}s` : `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    const restMinutes = minutes % 60;
    return restMinutes ? `${hours}h${restMinutes}m` : `${hours}h`;
};

/** Relative time in Chinese, e.g. "3 分钟前" / "刚刚" / "2 天后". */
window.fmtRelativeTime = function (ts, now = Date.now()) {
    const value = window.toFiniteNumber(ts) ?? Date.parse(ts);
    if (!Number.isFinite(value) || value <= 0) return window.EMPTY_VALUE;
    const diff = now - value;
    const future = diff < 0;
    const abs = Math.abs(diff);
    if (abs < 45_000) return "刚刚";
    let label = "";
    if (abs < 3_600_000) label = `${Math.round(abs / 60_000)} 分钟`;
    else if (abs < 86_400_000) label = `${Math.round(abs / 3_600_000)} 小时`;
    else if (abs < 2_592_000_000) label = `${Math.round(abs / 86_400_000)} 天`;
    else return window.fmtTime(value);
    return future ? `${label}后` : `${label}前`;
};

/** Absolute time plus a relative hint, e.g. "2026/7/28 10:00:00（3 分钟前）". */
window.fmtTimeWithRelative = function (ts) {
    const absolute = window.fmtTime(ts);
    if (absolute === "-") return window.EMPTY_VALUE;
    const relative = window.fmtRelativeTime(ts);
    return relative === window.EMPTY_VALUE ? absolute : `${absolute}（${relative}）`;
};

// ── Preference Persistence ──────────────────────────────────────────────────

const PREF_PREFIX = "hm_";

/** Read a JSON-serialised UI preference; returns `fallback` on any failure. */
window.loadPref = function (key, fallback = null) {
    try {
        const raw = localStorage.getItem(`${PREF_PREFIX}${key}`);
        if (raw === null) return fallback;
        return JSON.parse(raw);
    } catch {
        return fallback;
    }
};

/** Persist a UI preference as JSON; silently ignores storage errors. */
window.savePref = function (key, value) {
    try {
        localStorage.setItem(`${PREF_PREFIX}${key}`, JSON.stringify(value));
    } catch { /* storage unavailable or quota exceeded */ }
};

window.formatCooldownDuration = function (value) {
    const ms = Number(value);
    if (!Number.isFinite(ms) || ms < 0) return "";
    if (ms === 0) return "0";
    if (ms % (24 * 60 * 60 * 1000) === 0) {
        return `${ms / (24 * 60 * 60 * 1000)}d`;
    }
    if (ms % (60 * 60 * 1000) === 0) return `${ms / (60 * 60 * 1000)}h`;
    if (ms % (60 * 1000) === 0) return `${ms / (60 * 1000)}m`;
    if (ms % 1000 === 0) return `${ms / 1000}s`;
    return `${ms}ms`;
};

// ── Model Mapping Helpers ───────────────────────────────────────────────────

window.newMappingRow = function (source = "", target = "") {
    return { source, target };
};

window.hydrateModelMapRows = function (modelMap) {
    if (!modelMap || typeof modelMap !== "object") return [];
    return Object.entries(modelMap)
        .filter(([source, target]) =>
            String(source ?? "").trim() && String(target ?? "").trim()
        )
        .map(([source, target]) =>
            window.newMappingRow(String(source).trim(), String(target).trim())
        );
};

window.mappingRowsToObject = function (rows) {
    const result = {};
    for (const row of rows ?? []) {
        const source = String(row?.source ?? "").trim();
        const target = String(row?.target ?? "").trim();
        if (!source || !target) continue;
        result[source] = target;
    }
    return result;
};

window.toSuggestionItems = function (values, source) {
    if (!Array.isArray(values)) return [];
    return values
        .filter((value) => typeof value === "string" && value.trim())
        .map((value) => ({ value: value.trim(), source }));
};

window.mergeSuggestionItems = function (...groups) {
    const seen = new Set();
    const result = [];
    for (const group of groups) {
        for (const item of group) {
            if (seen.has(item.value)) continue;
            seen.add(item.value);
            result.push(item);
        }
    }
    return result;
};

// ── Clipboard Copy Helper ───────────────────────────────────────────────────

window.copyText = function (text) {
    if (globalThis.navigator?.clipboard?.writeText) {
        return globalThis.navigator.clipboard.writeText(text);
    }

    return new Promise((resolve, reject) => {
        try {
            const textarea = document.createElement("textarea");
            textarea.value = text;
            textarea.setAttribute("readonly", "");
            textarea.style.position = "fixed";
            textarea.style.opacity = "0";
            textarea.style.pointerEvents = "none";
            document.body.appendChild(textarea);
            textarea.focus();
            textarea.select();
            const ok = document.execCommand("copy");
            document.body.removeChild(textarea);
            if (ok) resolve();
            else reject(new Error("copy failed"));
        } catch (err) {
            reject(err);
        }
    });
};

// ── Quick Import Helpers ────────────────────────────────────────────────────

window.normalizeImportUrl = function (value) {
    const normalized = String(value ?? "").trim().replace(/\/+$/, "");
    if (!normalized) throw new Error("缺少 url");
    try {
        new URL(normalized);
    } catch {
        throw new Error("url 格式不合法");
    }
    return normalized;
};

/**
 * Validate a user-entered endpoint. Returns "" when acceptable, otherwise a
 * short Chinese reason naming the problem.
 */
window.checkHttpUrl = function (value) {
    const raw = String(value ?? "").trim();
    if (!raw) return "不能为空";
    let url;
    try {
        url = new URL(raw);
    } catch {
        return "格式不合法，需以 http:// 或 https:// 开头";
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
        return "仅支持 http:// 或 https:// 协议";
    }
    if (!url.hostname) return "缺少主机名";
    return "";
};

window.buildImportedChannelName = function (url, type) {
    try {
        const host = new URL(url).host;
        const suffix = type === "openai"
            ? "OpenAI"
            : type === "claude"
            ? "Claude"
            : "Dual";
        return `${host} ${suffix}`;
    } catch {
        return "";
    }
};

window.parseNewApiImport = function (raw, importType) {
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch {
        throw new Error("导入内容不是合法 JSON");
    }
    if (!parsed || typeof parsed !== "object") {
        throw new Error("导入内容格式不正确");
    }
    if (parsed._type !== "newapi_channel_conn") {
        throw new Error("暂只支持 _type = newapi_channel_conn");
    }
    if (typeof parsed.key !== "string" || !parsed.key.trim()) {
        throw new Error("缺少 key");
    }
    const rootUrl = window.normalizeImportUrl(parsed.url);
    const openaiUrl = `${rootUrl}/v1`;
    const name = window.buildImportedChannelName(rootUrl, importType);

    if (importType === "openai") {
        return {
            name,
            type: "openai",
            baseUrl: openaiUrl,
            baseUrlClaude: "",
            apiKey: parsed.key.trim(),
        };
    }
    if (importType === "claude") {
        return {
            name,
            type: "claude",
            baseUrl: rootUrl,
            baseUrlClaude: "",
            apiKey: parsed.key.trim(),
        };
    }
    return {
        name,
        type: "openai+claude",
        baseUrl: openaiUrl,
        baseUrlClaude: rootUrl,
        apiKey: parsed.key.trim(),
    };
};

window.parseQuickImport = function (format, raw, importType) {
    const trimmed = String(raw ?? "").trim();
    if (!trimmed) throw new Error("请先粘贴配置内容");
    if (format === "newapi") {
        return window.parseNewApiImport(trimmed, importType);
    }
    throw new Error("暂不支持该导入格式");
};
