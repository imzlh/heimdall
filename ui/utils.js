// ── Shared Helper Utilities for Heimdall UI ──────────────────────────────

// ── API Helpers ─────────────────────────────────────────────────────────────

/**
 * Dashboard API client wrapper (sends JSON, expects JSON/Text, resolves relative to /api/admin)
 */
window.api = async function (path, opts = {}) {
    const { method = "GET", body } = opts;
    const res = await fetch(`/api/admin${path}`, {
        method,
        headers: { "Content-Type": "application/json" },
        body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const contentType = res.headers.get("content-type") ?? "";
    const payload = contentType.includes("application/json")
        ? await res.json().catch(() => null)
        : await res.text().catch(() => "");
    if (!res.ok) {
        if (payload && typeof payload === "object") {
            throw new Error(
                payload.error?.message ?? payload.error ?? payload.message ??
                    res.statusText,
            );
        }
        throw new Error(
            typeof payload === "string" && payload ? payload : res.statusText,
        );
    }
    return payload;
};

/**
 * Chat UI API client wrapper (uses absolute paths)
 */
window.apiJson = async function (url, init = {}) {
    const res = await fetch(url, init);
    const contentType = res.headers.get("content-type") ?? "";
    const isJson = contentType.includes("application/json");
    const payload = isJson ? await res.json() : await res.text();
    if (res.ok) return payload;

    if (payload && typeof payload === "object") {
        throw new Error(
            payload.error?.message ?? payload.error ?? payload.message ??
                `HTTP ${res.status}`,
        );
    }
    throw new Error(
        typeof payload === "string" && payload ? payload : `HTTP ${res.status}`,
    );
};

// ── Formatting Helpers ──────────────────────────────────────────────────────

window.fmtTokens = function (n) {
    if (!n || n <= 0) return "0";
    if (n >= 1_000_000) return (n / 1_000_000).toFixed(1) + "M";
    if (n >= 1_000) return (n / 1_000).toFixed(1) + "K";
    return String(n);
};

window.fmtTime = function (ts) {
    if (!ts) return "-";
    return new Date(ts).toLocaleString("zh-CN", { hour12: false });
};

window.fmtNow = function () {
    return window.fmtTime(Date.now());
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
