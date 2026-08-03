
// ── API Adapters ────────────────────────────────────────────────────────────────────
function adaptChannel(ch) {
    const storedOpenAI = ch.compat?.openai, storedAnthropic = ch.compat?.anthropic;
    const openai = storedOpenAI?.level === "none" ? undefined : storedOpenAI;
    const anthropic = storedAnthropic?.level === "none" ? undefined : storedAnthropic;
    let type = "openai";
    if (openai && anthropic) type = anthropic.level==="partial" ? "openai+claude-compatible" : "openai+claude";
    else if (anthropic) type = anthropic.level==="partial" ? "claude-compatible" : "claude";
    return { ...ch, type,
        baseUrl: openai?.baseUrl ?? anthropic?.baseUrl ?? "",
        baseUrlClaude: anthropic?.baseUrl ?? "",
        notes: ch.notes ?? "",
        apiKey: ch.apiKeyMasked ?? "",
        manualModels: openai?.models ?? anthropic?.models ?? [],
        openaiTransport: storedOpenAI?.transport,
        anthropicTransport: storedAnthropic?.transport,
        modelMap: ch.modelMap ?? {},
        pluginExtra: ch.pluginExtra ?? {},
        cooldownDuration: ch.cooldownMs ? formatCooldownDuration(ch.cooldownMs) : "",
    };
}
function adaptHealth(h) {
    // The backend tracks tokens per day and per model, but NOT per channel, so
    // per-channel usage is deliberately left undefined ("no data") rather than a
    // misleading hard 0. See src/store/stats.ts / src/types/stats.ts.
    if (!h) return { status: "available", statusLabel: "可用", cooldownUntil: 0 };
    const labels = { available: "可用", cooldown: "冷却中", dead: "死源", uncertain: "不确定" };
    return { status: h.status??"available", statusLabel: labels[h.status]??h.status, cooldownUntil:h.cooldownUntil??0, lastCheckinAt:h.lastCheckinAt??null, rateLimit:h.rateLimit };
}
function adaptStats(data, range, channels, channelStates) {
    // `today` is a single natural-day bucket; `week` is the trailing-7-day total.
    // The backend does not expose cache-hit tokens, so we don't fabricate them.
    const t = data.today?.counters ?? {}, w = data.week ?? {};
    const series = (range.series ?? []).slice().reverse();
    return {
        summary: {
            today: { inputTokens: t.promptTokens??0, outputTokens: t.completionTokens??0, totalTokens: t.totalTokens??0, requests: t.requests??0 },
            week:  { inputTokens: w.promptTokens??0, outputTokens: w.completionTokens??0, totalTokens: w.totalTokens??0, requests: w.requests??0 },
        },
        history: series.map(s => ({ hour: (s.date??"")+" 00:00", inputTokens: s.counters?.promptTokens??0, outputTokens: s.counters?.completionTokens??0 })),
        models: (data.models??[]).map(m => ({ model: m.model, requestCount: m.counters?.requests??0, inputTokens: m.counters?.promptTokens??0, outputTokens: m.counters?.completionTokens??0 })),
        channels: { total: (channels??[]).length, enabled: (channels??[]).filter(c=>c.enabled).length, cooldown: Object.values(channelStates??{}).filter(s=>s.status==="cooldown").length },
        tokens: { today: t.totalTokens??0, week: w.totalTokens??0 },
    };
}
function adaptRequests(data) {
    const list = Array.isArray(data) ? data : (data.requests ?? []);
    return list.map(r => ({ ...r, inputTokens: r.inputTokens??r.promptTokens??0, outputTokens: r.outputTokens??r.completionTokens??0, cachedInputTokens: r.cachedInputTokens??0 }));
}
function adaptCheckinResult(response) {
    const result = response?.result ?? response ?? {};
    const success = result.success !== false;
    const message = typeof result.message === "string" && result.message
        ? result.message
        : (typeof response?.message === "string" && response.message ? response.message : (success ? "签到成功" : "签到失败"));
    return { success, message: result.reward !== undefined ? `${message} · 奖励 ${result.reward}` : message };
}
function formatBalanceInfo(balance) {
    if (balance === null || balance === undefined) return "余额信息不可用";
    if (typeof balance !== "object") return String(balance);
    if (typeof balance.summary === "string" && balance.summary) return balance.summary;
    if (typeof balance.remaining === "number") {
        const unit = balance.unit ? ` ${balance.unit}` : "";
        const total = typeof balance.total === "number" ? ` / ${balance.total}${unit}` : unit;
        return `${balance.remaining}${total}`;
    }
    return JSON.stringify(balance);
}
function channelDataRequiresApiKey(data) {
    const type = data?.type ?? "openai";
    const usesOpenAI = ["openai", "openai+claude", "openai+claude-compatible"].includes(type);
    const usesAnthropic = ["claude", "claude-compatible", "openai+claude", "openai+claude-compatible"].includes(type);
    const openAIRequiresKey = usesOpenAI && data?.openaiTransport?.auth?.mode !== "none";
    const anthropicRequiresKey = usesAnthropic && data?.anthropicTransport?.auth?.mode !== "none";
    return openAIRequiresKey || anthropicRequiresKey;
}
function flattenSettings(s) {
    if (!s) return {};
    return { ...s, proxyApiKey: s.proxyApiKey??"", smtpHost: s.email?.host ? `${s.email.host}:${s.email.port??587}` : "", smtpUser: s.email?.user??"", smtpPass: s.email?.pass??"", smtpTo: Array.isArray(s.email?.to) ? s.email.to.join(",") : (s.email?.to??""), checkinCron: s.checkinSchedulerEnabled ? `0 ${s.checkinHour??8} * * *` : "", logMaxMb: s.logMaxMb??10, proxyRateLimit: s.rateLimitPerMin??120 };
}
function buildSettingsBody(settings) {
    const hp = (settings.smtpHost??"").trim().split(":"), host=hp[0]??"", port=Number(hp[1]??587);
    const cron = String(settings.checkinCron??"").trim(), cronMatch = /^0\s+([01]?\d|2[0-3])\s+\*\s+\*\s+\*$/.exec(cron);
    if (cron && !cronMatch) throw new Error("签到 Cron 仅支持每天整点格式，例如 0 8 * * *");
    return { email: host && settings.smtpUser ? { enabled:true, host, port: isNaN(port)?587:port, secure:port===465, user:(settings.smtpUser??"").trim(), pass:(settings.smtpPass??"").trim(), from:(settings.smtpUser??"").trim(), to:(settings.smtpTo??"").trim().split(",").map(s=>s.trim()).filter(Boolean) } : { enabled:false }, checkinSchedulerEnabled:Boolean(cronMatch), checkinHour:cronMatch?Number(cronMatch[1]):8, rateLimitPerMin:Number(settings.proxyRateLimit), logMaxMb:Number(settings.logMaxMb) };
}
function buildChannelBody(data, mappingRows) {
    const type = data.type??"openai";
    const OAI = ["openai","openai+claude","openai+claude-compatible"], ANT = ["claude","claude-compatible","openai+claude","openai+claude-compatible"];
    const oUrl=(data.baseUrl??"").trim(), aUrl=(data.baseUrlClaude??"").trim()||oUrl;
    const compat={};
    if (OAI.includes(type)&&oUrl) compat.openai = { baseUrl:oUrl, level:type==="openai+claude-compatible"?"partial":"full", models:data.manualModels?.length?data.manualModels:undefined, transport:data.openaiTransport };
    if (ANT.includes(type)&&aUrl) compat.anthropic = { baseUrl:aUrl, level:(type==="claude-compatible"||type==="openai+claude-compatible")?"partial":"full", models:(data.manualModels?.length&&!OAI.includes(type))?data.manualModels:undefined, transport:data.anthropicTransport };
    if (!OAI.includes(type)&&data.compat?.openai?.level==="none") compat.openai = data.compat.openai;
    if (!ANT.includes(type)&&data.compat?.anthropic?.level==="none") compat.anthropic = data.compat.anthropic;
    const dur=String(data.cooldownDuration??"").trim(), dm=dur.match(/^(\d+)(ms|s|m|h|d)$/);
    const cooldownMs = dm ? Number(dm[1])*{ms:1,s:1e3,m:6e4,h:36e5,d:864e5}[dm[2]] : (dur==="0"?0:null);
    // `version` is the KV version this form was populated from. The API refuses an
    // update without it, so a save built from a stale read is rejected instead of
    // silently reverting whatever another admin changed in the meantime.
    //
    // An empty `apiKey` is sent as `undefined` (omitted) because the field only
    // ever holds a mask for a stored credential, never the credential itself:
    // submitting the empty string would ask the server to overwrite a real key
    // with nothing every time an admin saves an unrelated field. Omission means
    // "keep the stored key", which is what makes the mask safe. The consequence
    // is that emptying the field cannot revoke anything, so the form refuses that
    // save outright (see `collectChannelIssues`) rather than reporting a success
    // that leaves the credential in place.
    return { version:data.version, name:(data.name??"").trim(), notes:(data.notes??"").trim(), enabled:data.enabled, priority:data.priority, apiKey:(data.apiKey??"").trim()||undefined, compat:Object.keys(compat).length?compat:undefined, modelMap:mappingRowsToObject(mappingRows), cooldownMs, treat401AsCooldown:data.treat401AsCooldown, pluginId:data.pluginId||"", pluginExtra:data.pluginExtra??{}, checkinEnabled:data.checkinEnabled };
}
async function runIndependentLoads(loads) {
    const results = await Promise.allSettled(loads.map((load) => load.run()));
    return results.flatMap((result, index) => result.status === "rejected"
        ? [{ label: loads[index].label, error: result.reason }]
        : []);
}
/**
 * The input type index.html renders for a plugin field descriptor. Kept in
 * lockstep with the markup so validation treats each field the same way the
 * control does (notably: `number` fields get range checks, `password` fields
 * are never echoed back in messages).
 */
function pluginFieldInputType(f) {
    if (!f || f.type === 'select' || f.type === 'boolean') return "";
    return f.type === 'password' ? 'password' : (f.type === 'number' ? 'number' : 'text');
}
/**
 * How long a revealed proxy key stays on screen.
 *
 * The reveal exists so the key can be copied, which takes seconds. It is also
 * substituted into the client-config snippets on the Dashboard, so a key left
 * revealed is a live credential sitting on a tab the operator may screen-share
 * without ever going back to Settings. Long enough to copy, short enough that
 * walking away does not leave it exposed.
 */
const PROXY_KEY_REVEAL_MS = 60_000;

/**
 * Client-facing model ids the gateway currently serves, across every channel.
 *
 * The `source` side of a model mapping is what a client puts in its request, so
 * the useful suggestions there are the ids already addressable somewhere in the
 * fleet — a mapping is usually added to give an id an operator's clients already
 * send a home on one more channel. That set is the union, per channel, of the
 * models it advertises (probed capabilities, or a manual list where one is
 * configured) and the aliases its own `modelMap` defines, since an alias is
 * itself a requestable id.
 *
 * Deliberately not reachability-filtered the way the server's catalog is: this
 * is an editing aid, and hiding the id of a channel that is merely in cooldown
 * would make the suggestion list flicker with upstream health.
 */
function collectAggregateModels(channels) {
    const models = new Set();
    for (const channel of channels ?? []) {
        const caps = channel?.capabilities;
        const advertised = [
            ...(caps?.openai?.models ?? []),
            ...(caps?.anthropic?.models ?? []),
            ...(channel?.manualModels ?? []),
        ];
        for (const model of advertised) {
            if (typeof model === "string" && model.trim()) models.add(model.trim());
        }
        for (const alias of Object.keys(channel?.modelMap ?? {})) {
            if (alias.trim()) models.add(alias.trim());
        }
    }
    return [...models].sort();
}

// deno-lint-ignore-file no-unused-vars
function app() {
    return {
        page: "dashboard",
        pages: [
            { id: "dashboard", label: "总览", icon: "layout-dashboard" },
            { id: "channels", label: "渠道", icon: "waypoints" },
            { id: "checkin", label: "签到", icon: "calendar-check" },
            { id: "logs", label: "日志", icon: "scroll-text" },
            { id: "settings", label: "设置", icon: "settings-2" },
        ],
        theme: "dark",

        currentHost: globalThis.location?.host ?? "localhost:8088",
        channels: [],
        stats: null,
        channelStates: {},
        plugins: [],
        logs: [],
        recentRequests: [],
        settings: {},
        freshProxyKey: "",
        saveMsg: "",
        checkinLoading: {},
        checkinLogLines: [],
        toast: { show: false, msg: "", type: "info" },
        // Closed placeholder; every open path rebuilds it from the loaded
        // channels, which is where the model suggestions come from.
        modal: newChannelModal([]),
        channelQuery: "",
        channelStatusFilter: "all",
        channelTypeFilter: "all",
        channelSort: "priority",
        channelSortDir: "asc",
        refreshingStats: false,
		settingsSaving: false,
            proxyKeyRegenerating: false,
            proxyKeyRevealing: false,
            proxyKeyWasRegenerated: false,
            // Seconds left before the revealed key is re-masked; drives the
            // countdown in the reveal panel so the promise the panel makes is
            // visible rather than a surprise.
            proxyKeyHideIn: 0,

		logsLoading: false,
		logsClearing: false,
		recentRequestsLoading: false,
        trendChart: null,
        highlightedChannelId: "",
        adminToken: "",
		channelActionLoading: {},

		// Per-section in-flight flags so one slow call never locks the page.
		channelsLoading: false,
		statsLoading: false,
		adminTokenSaving: false,

		// Last failure per section, kept so the UI can offer a retry instead of
		// forcing a full page reload. Shape: { message, retryable, action }.
		loadErrors: {},

		// Monotonic request generations: a response whose generation is stale is
		// discarded, so a slow earlier reply cannot overwrite fresher data.
		_gen: { channels: 0, stats: 0, logs: 0, recent: 0 },
		_toastTimer: 0,
		_toastLast: { msg: "", at: 0 },
		_statsTimer: 0,
		_proxyKeyTimer: 0,
		_cleanups: [],

        // ── Init ──────────────────────────────────────────────────────────────────

        async init() {
            // Initialize theme preference
            this.theme = localStorage.getItem("hm_theme") || "dark";
            this.applyTheme();

            this.restorePreferences();

            // Load any previously-saved admin token (used as Bearer by window.api).
            this.adminToken = window.getAdminToken();

            // A 401 from any admin call means the token is missing/stale.
            const onUnauthorized = () => {
                this.showToast(
                    this.adminToken
                        ? "管理令牌无效或已过期，请在“设置”页更新 Admin Token"
                        : "该部署已启用管理令牌，请在“设置”页填写 Admin Token",
                    "warn",
                );
            };
            window.addEventListener("hm-admin-unauthorized", onUnauthorized);
            this._cleanups.push(() =>
                window.removeEventListener("hm-admin-unauthorized", onUnauthorized)
            );

            // Sync theme changes instantly from other tabs (e.g. Chat page)
            const onStorage = (e) => {
                if (e.key === "hm_theme" && e.newValue) {
                    this.theme = e.newValue;
                    this.applyTheme();
                }
            };
            window.addEventListener("storage", onStorage);
            this._cleanups.push(() => window.removeEventListener("storage", onStorage));

            this.persistPreferencesOnChange();
            this.hideProxyKeyOnPageChange();
            this.registerShortcuts();
            this.startStatsPolling();

            // Warn before a reload/navigation would silently drop edits.
            const onBeforeUnload = (event) => {
                if (!this.modal.open || !this.modalHasUnsavedChanges()) return;
                event.preventDefault();
                event.returnValue = "";
            };
            window.addEventListener("beforeunload", onBeforeUnload);
            this._cleanups.push(() =>
                window.removeEventListener("beforeunload", onBeforeUnload)
            );

			const failures = await runIndependentLoads([
				{ label: "渠道", run: () => this.loadChannels() },
				{ label: "设置", run: () => this.loadSettings() },
				{ label: "插件", run: () => this.loadPlugins() },
				{ label: "最近请求", run: () => this.loadRecentRequests(false) },
			]);
			failures.push(...await runIndependentLoads([
				{ label: "统计", run: () => this.loadStats() },
			]));
			if (failures.length) {
				const labels = failures.map((failure) => failure.label).join("、");
				this.showToast(
					`${window.explainError(failures[0].error, `加载${labels}`)}${
						failures.length > 1 ? "（可点击对应板块的刷新重试）" : ""
					}`,
					"warn",
				);
			}
        },

        /** Tear down timers and listeners (call on page unload / teardown). */
        destroy() {
            this.stopStatsPolling();
            this.clearProxyKeyTimer();
            for (const cleanup of this._cleanups.splice(0)) {
                try {
                    cleanup();
                } catch { /* ignore teardown errors */ }
            }
            if (this._toastTimer) {
                clearTimeout(this._toastTimer);
                this._toastTimer = 0;
            }
            if (this.trendChart) {
                this.trendChart.destroy();
                this.trendChart = null;
            }
        },

        // ── Preferences ───────────────────────────────────────────────────────────

        /** Restore filter/sort/view preferences saved by a previous session. */
        restorePreferences() {
            const prefs = window.loadPref("dash_prefs", null);
            if (!prefs || typeof prefs !== "object") return;
            const allowedStatus = ["all", "available", "cooldown", "dead", "uncertain", "disabled"];
            const allowedSort = ["priority", "updated", "name", "type", "status"];
            if (typeof prefs.channelQuery === "string") this.channelQuery = prefs.channelQuery;
            if (allowedStatus.includes(prefs.channelStatusFilter)) {
                this.channelStatusFilter = prefs.channelStatusFilter;
            }
            if (typeof prefs.channelTypeFilter === "string") {
                this.channelTypeFilter = prefs.channelTypeFilter;
            }
            if (allowedSort.includes(prefs.channelSort)) this.channelSort = prefs.channelSort;
            if (prefs.channelSortDir === "asc" || prefs.channelSortDir === "desc") {
                this.channelSortDir = prefs.channelSortDir;
            }
            if (this.pages.some((page) => page.id === prefs.page)) this.page = prefs.page;
        },

        /** Persist preferences whenever one of the tracked fields changes. */
        persistPreferencesOnChange() {
            if (typeof this.$watch !== "function") return;
            const fields = [
                "channelQuery",
                "channelStatusFilter",
                "channelTypeFilter",
                "channelSort",
                "channelSortDir",
                "page",
            ];
            for (const field of fields) {
                this.$watch(field, () => this.savePreferences());
            }
        },

        savePreferences() {
            window.savePref("dash_prefs", {
                channelQuery: this.channelQuery,
                channelStatusFilter: this.channelStatusFilter,
                channelTypeFilter: this.channelTypeFilter,
                channelSort: this.channelSort,
                channelSortDir: this.channelSortDir,
                page: this.page,
            });
        },

        /**
         * Re-mask the proxy key as soon as the operator leaves Settings.
         *
         * The revealed key is also substituted into the Dashboard's client-config
         * snippets, so it would otherwise follow the operator onto a tab they
         * open precisely in order to show someone else. Watching `page` catches
         * every route out — nav button, `setPage`, restored preference — instead
         * of only the ones a handler happens to know about.
         */
        hideProxyKeyOnPageChange() {
            if (typeof this.$watch !== "function") return;
            this.$watch("page", () => {
                if (this.page !== "settings" && this.freshProxyKey) this.hideProxyKey();
            });
        },

        // ── Polling lifecycle ─────────────────────────────────────────────────────

        /**
         * Poll stats every 30s, but only while the tab is visible: a hidden tab
         * burns no requests, and becoming visible refreshes immediately so the
         * operator never reads stale numbers.
         */
        startStatsPolling() {
            this.stopStatsPolling();
            this._statsTimer = setInterval(() => {
                if (document.hidden) return;
                this.refreshStats(true);
            }, 30_000);
            const onVisibility = () => {
                if (document.hidden) return;
                this.refreshStats(true);
            };
            document.addEventListener("visibilitychange", onVisibility);
            this._cleanups.push(() =>
                document.removeEventListener("visibilitychange", onVisibility)
            );
        },

        stopStatsPolling() {
            if (this._statsTimer) {
                clearInterval(this._statsTimer);
                this._statsTimer = 0;
            }
        },

        // ── Keyboard shortcuts ────────────────────────────────────────────────────

        /**
         * `/` focuses the channel search, `r` reloads the current page's data.
         * Escape is already bound in markup for the modal, so it is not
         * re-registered here.
         */
        registerShortcuts() {
            const cleanup = window.registerShortcuts({
                "/": () => {
                    if (this.page !== "channels") this.page = "channels";
                    this.$nextTick(() => {
                        document.querySelector("input.search")?.focus();
                    });
                },
                r: () => this.refreshCurrentPage(),
            }, {
                // Never hijack keys while a dialog is open.
                shouldSkip: () => this.modal.open,
            });
            this._cleanups.push(cleanup);
        },

        /** Re-run the reads that back the active page. */
        async refreshCurrentPage() {
            if (this.page === "channels" || this.page === "checkin") {
                await this.loadChannels().catch(() => {});
                return;
            }
            if (this.page === "logs") {
                await this.loadLogs();
                return;
            }
            if (this.page === "settings") {
                await this.loadSettings().catch((e) => this.reportError(e, "加载设置"));
                return;
            }
            await this.refreshStats();
        },

        /**
         * Retry whichever read previously failed for `key`.
         *
         * Bound directly to a button in the error banner, so every path must
         * settle on its own: `loadChannels` and `loadSettings` reject to signal
         * failure to their callers, and an unhandled rejection from a click
         * handler surfaces only in the console where no operator will see it.
         * Each load already reports its own failure and re-arms `loadErrors`.
         */
        retry(key) {
            const swallow = () => {};
            if (key === "channels") return this.loadChannels().catch(swallow);
            if (key === "stats") return this.refreshStats();
            if (key === "logs") return this.loadLogs();
            if (key === "recent") return this.loadRecentRequests();
            if (key === "settings") {
                return this.loadSettings().catch((e) => this.reportError(e, "加载设置"));
            }
            return Promise.resolve(this.refreshCurrentPage()).catch(swallow);
        },

        /** Record a failure so the view can show a retry affordance. */
        setLoadError(key, error, action) {
            this.loadErrors = {
                ...this.loadErrors,
                [key]: {
                    message: window.explainError(error, action),
                    retryable: error?.retryable !== false,
                    action,
                },
            };
            // The banner's rows are created by `x-for`, so their icons did not
            // exist for the pass that ran at init. Without this the warning
            // renders as an empty gap where the alert glyph belongs.
            this.$nextTick(() => globalThis.lucide?.createIcons());
        },

        clearLoadError(key) {
            if (!this.loadErrors[key]) return;
            const next = { ...this.loadErrors };
            delete next[key];
            this.loadErrors = next;
        },

        /**
         * Current failures as a list the markup can iterate, newest key order
         * aside. Alpine cannot destructure `Object.entries` reliably in `x-for`,
         * so the key travels inside each entry.
         */
        get loadErrorList() {
            return Object.keys(this.loadErrors).map((key) => ({
                key,
                ...this.loadErrors[key],
            }));
        },

        /**
         * Whether `key`'s last read failed, i.e. whether whatever is rendered
         * from it is left over from an earlier success. Drives the inline stale
         * markers: the data stays visible, but never unqualified.
         */
        hasLoadError(key) {
            return Boolean(this.loadErrors[key]);
        },

        applyTheme() {
            document.documentElement.setAttribute("data-theme", this.theme);
            this.$nextTick(() => {
                globalThis.lucide?.createIcons();
                this.renderTrendChart();
            });
        },

        toggleTheme() {
            this.setTheme(this.theme === "dark" ? "light" : "dark");
        },

        setTheme(theme) {
            this.theme = theme;
            localStorage.setItem("hm_theme", this.theme);
            this.applyTheme();
        },

        async setPage(id) {
            this.page = id;
            if (id === "logs" && this.logs.length === 0) {
                await this.loadLogs();
            }
            if (id === "dashboard") {
                await this.refreshStats();
            }
            if (id === "channels" && this.channels.length === 0 && !this.channelsLoading) {
                // A failed initial load leaves the list empty; retry on entry
                // instead of stranding the user on a blank page.
                await this.loadChannels().catch(() => {});
            }
        },

        async loadChannels() {
            const gen = ++this._gen.channels;
            this.channelsLoading = true;
            try {
                const data = await api("/channels");
                // A newer load started while this one was in flight; drop it.
                if (gen !== this._gen.channels) return;
                const raw = Array.isArray(data) ? data : (data.channels ?? []);
                this.channels = raw.map(adaptChannel);
                const states = {};
                for (const ch of raw) {
                    const state = adaptHealth(ch.health);
                    state.lastCheckinAt = ch.lastCheckinAt ?? state.lastCheckinAt;
                    states[ch.id] = state;
                }
                this.channelStates = { ...this.channelStates, ...states };
                this.clearLoadError("channels");
                this.$nextTick(() => globalThis.lucide?.createIcons());
            } catch (e) {
                if (gen !== this._gen.channels) return;
                // The rows already rendered stay: a channel list wiped on a
                // transient failure loses the operator's place mid-incident, and
                // the ids they were about to act on. What must not happen is
                // those rows reading as the live fleet — health indicators from
                // the last good read would show dead channels as available — so
                // this failure is surfaced as a banner plus a marker on the list
                // itself.
                this.setLoadError("channels", e, "加载渠道");
                this.reportError(e, "加载渠道");
                throw e;
            } finally {
                if (gen === this._gen.channels) this.channelsLoading = false;
            }
        },

        async refreshStates() { /* states embedded in channel.health */ },

        async refreshChannelState(id) {
            try {
                const data = await api(`/channels/${id}`);
                const ch = data.channel ?? data;
                const adapted = adaptChannel(ch);
                this.channels = this.channels.map(c => c.id === id ? adapted : c);
				const state = adaptHealth(ch.health);
				state.lastCheckinAt = ch.lastCheckinAt ?? state.lastCheckinAt;
				this.channelStates = { ...this.channelStates, [id]: state };
            } catch { /* ignore */ }
        },

        async loadSettings() {
            const _sd = await api("/settings"); this.settings = flattenSettings(_sd.settings ?? _sd);
        },
        async loadPlugins() {
            const _pd = await api("/plugins"); this.plugins = Array.isArray(_pd) ? _pd : (_pd.plugins ?? []);
        },
        async loadStats() {
            const gen = ++this._gen.stats;
            this.statsLoading = true;
            try {
                const [_st, _rg] = await Promise.all([api("/stats"), api("/stats/range?days=1").catch(() => ({ series: [] }))]);
                if (gen !== this._gen.stats) return;
                this.stats = adaptStats(_st, _rg, this.channels, this.channelStates);
                this.clearLoadError("stats");
                this.$nextTick(() => this.renderTrendChart());
            } catch (e) {
                if (gen === this._gen.stats) this.setLoadError("stats", e, "加载统计");
                throw e;
            } finally {
                if (gen === this._gen.stats) this.statsLoading = false;
            }
        },
        /**
         * Re-read the Dashboard's stats.
         *
         * `polled` marks the 30s timer and the visibility-change refresh. Those
         * repeat on their own, so once a failure is already on screen as a
         * banner, another toast every 30 seconds adds nothing and buries
         * whatever the operator is actually doing. A refresh the operator asked
         * for always answers.
         */
        async refreshStats(polled = false) {
            if (this.refreshingStats) return;
            this.refreshingStats = true;
            const gen = ++this._gen.stats;
            try {
                const [_st, _rg, _rq] = await Promise.all([
                    api("/stats"),
                    api("/stats/range?days=1").catch(() => ({ series: [] })),
                    api("/logs/requests?limit=12").catch(() => ({})),
                ]);
                // Discard a response that a newer refresh has already superseded.
                if (gen !== this._gen.stats) return;
                this.stats = adaptStats(_st, _rg, this.channels, this.channelStates);
                this.recentRequests = adaptRequests(_rq);
                this.clearLoadError("stats");
                this.$nextTick(() => this.renderTrendChart());
            } catch (e) {
                if (gen !== this._gen.stats) return;
                const alreadyReported = polled && this.hasLoadError("stats");
                // The numbers on screen are now the previous read's. They stay,
                // because blanking the Dashboard destroys the last known state an
                // operator diagnosing an outage still wants — but the banner and
                // the inline marker this sets are what stop them being read as
                // current.
                this.setLoadError("stats", e, "刷新统计");
                if (!alreadyReported) this.reportError(e, "刷新统计");
            } finally {
                this.refreshingStats = false;
            }
        },
		async loadRecentRequests(notify = true) {
			if (this.recentRequestsLoading) return;
			this.recentRequestsLoading = true;
			const gen = ++this._gen.recent;
			try {
				const _rr = await api("/logs/requests?limit=12");
				if (gen !== this._gen.recent) return;
				this.recentRequests = adaptRequests(_rr);
				this.clearLoadError("recent");
			} catch (e) {
				if (gen !== this._gen.recent) return;
				this.setLoadError("recent", e, "刷新最近请求");
				if (!notify) throw e;
				this.reportError(e, "刷新最近请求");
			} finally {
				this.recentRequestsLoading = false;
			}
		},
		async loadLogs() {
			if (this.logsLoading || this.logsClearing) return;
			this.logsLoading = true;
			const gen = ++this._gen.logs;
			try {
				const _ld = await api("/logs/requests?limit=200");
				if (gen !== this._gen.logs) return;
				const _ll = Array.isArray(_ld) ? _ld : (_ld.requests ?? []);
				this.logs = _ll.map(r => ({ ts: r.ts, level: Number(r.status||200)>=500?"error":Number(r.status||200)>=400?"warn":"info", channel: r.channelName||r.channelId||"-", code: String(r.status||"-"), ms: r.durationMs, msg: `${r.method||"?"} ${r.path||""} → ${r.model||r.requestedModel||"-"}` }));
				this.clearLoadError("logs");
			} catch (e) {
				if (gen !== this._gen.logs) return;
				this.setLoadError("logs", e, "刷新日志");
				this.reportError(e, "刷新日志");
			} finally {
				this.logsLoading = false;
			}
		},
		async clearLogs() {
			if (this.logsClearing || this.logsLoading) return;
			if (!confirm("确认清空所有日志？此操作不可撤销。")) return;
			this.logsClearing = true;
			try {
				await api("/logs", { method: "DELETE" });
				this.logs = [];
				this.recentRequests = [];
				this.showToast("日志已清空", "ok");
			} catch (e) {
				this.reportError(e, "清空日志");
			} finally {
				this.logsClearing = false;
			}
		},

        // ── Channel CRUD ──────────────────────────────────────────────────────────

        openNew() {
            if (!this.confirmDiscardOpenModal()) return;
            this.modal = {
                ...newChannelModal(this.channels),
                open: true,
            };
            this.captureModalSnapshot();
        },

        openQuickImport() {
            if (!this.confirmDiscardOpenModal()) return;
            this.modal = {
                ...newChannelModal(this.channels),
                open: true,
                tab: "import",
            };
            this.captureModalSnapshot();
        },

        editChannel(ch) {
            if (!this.confirmDiscardOpenModal()) return;
            const data = JSON.parse(JSON.stringify(ch));
            const formattedCooldown = formatCooldownDuration(data.cooldownMs);
            data.cooldownDuration = formattedCooldown !== ""
                ? formattedCooldown
                : (data.cooldownMinutes !== undefined &&
                    data.cooldownMinutes !== null
                    ? (Number(data.cooldownMinutes) === 0
                        ? "0"
                        : `${data.cooldownMinutes}m`)
                    : "");
            const caps = ch.capabilities;
            const upstreamModels = [
                ...(caps?.openai?.models ?? []),
                ...(caps?.anthropic?.models ?? []),
            ];
            this.modal = {
                ...newChannelModal(this.channels),
                open: true,
                isNew: false,
                data,
                mappingRows: hydrateModelMapRows(data.modelMap),
                upstreamModels,
                modelSuggestionsLoaded: upstreamModels.length > 0,
            };
            this.captureModalSnapshot();
            if (ch.pluginId) this.loadPluginFields();
        },

        applyChannelTemplate(templateId, options = {}) {
            const template = this.channels.find((channel) =>
                channel.id === templateId
            );
            if (!template) {
                this.showToast("模板渠道不存在", "warn");
                return;
            }
            const { jumpBack = false } = options;

            const currentApiKey = this.modal.data.apiKey ?? "";
            // Whether a credential is stored is a fact about the record being
            // edited, not about the template supplying the other fields. Letting
            // the template's mask through would make an empty field on a
            // key-less channel look like a cleared credential, and hide a real
            // stored key on a channel the template happens not to have one for.
            const currentApiKeyMasked = this.modal.data.apiKeyMasked;
            const currentId = this.modal.data.id;
            // The template's own KV version must not ride along: it identifies the
            // template record, and submitting it would either be rejected or, worse,
            // authorize a write against the wrong record's history.
            const currentVersion = this.modal.data.version;
            const currentCreatedAt = this.modal.data.createdAt;
            const currentUpdatedAt = this.modal.data.updatedAt;
            const currentEnabled = this.modal.data.enabled;
            const currentCheckinEnabled = this.modal.data.checkinEnabled;
            const currentTemplateId = templateId;

            const data = JSON.parse(JSON.stringify(template));
            const formattedCooldown = formatCooldownDuration(data.cooldownMs);
            data.cooldownDuration = formattedCooldown !== ""
                ? formattedCooldown
                : (data.cooldownMinutes !== undefined &&
                    data.cooldownMinutes !== null
                    ? (Number(data.cooldownMinutes) === 0
                        ? "0"
                        : `${data.cooldownMinutes}m`)
                    : "");
            data.apiKey = currentApiKey;
            data.apiKeyMasked = currentApiKeyMasked;
            data.id = currentId;
            data.version = currentVersion;
            data.createdAt = currentCreatedAt;
            data.updatedAt = currentUpdatedAt;
            data.enabled = currentEnabled;
            data.checkinEnabled = currentCheckinEnabled;
            data.templateChannelId = currentTemplateId;
            this.modal.data = {
                ...newChannelData(),
                ...this.modal.data,
                ...data,
            };
            this.modal.mappingRows = hydrateModelMapRows(
                this.modal.data.modelMap,
            );
            this.modal.pluginFields = [];
            this.modal.pluginName = "";
            if (this.modal.data.pluginId) {
                this.loadPluginFields();
            }
            if (jumpBack) {
                this.modal.tab = "manual";
            }
            this.showToast(`已套用模板：${template.name}`, "ok");
        },

        async saveChannel() {
            if (this.modal.saving || this.modal.fetchingModelSuggestions || !this.validateChannelBeforeSave()) return;
            this.modal.saving = true;
            const wasNew = this.modal.isNew;
            const method = this.modal.isNew ? "POST" : "PUT";
            const url = this.modal.isNew
                ? "/channels"
                : `/channels/${this.modal.data.id}`;
            const body = buildChannelBody(this.modal.data, this.modal.mappingRows);
            try {
                const resp = await api(url, { method, body });
                const saved = adaptChannel(resp.channel ?? resp);
                this.modal.open = false;
                this.channels = wasNew
                    ? [...this.channels, saved]
                    : this.channels.map((channel) =>
                        channel.id === saved.id ? saved : channel
                    );
                this.$nextTick(() => globalThis.lucide?.createIcons());
                // The state shown right after saving comes from this follow-up
                // read, so say so rather than a bare "保存成功".
                await this.refreshChannelState(saved.id);
                const label = this.channelStates[saved.id]?.statusLabel;
                const prefix = wasNew ? "已创建渠道并刷新状态" : "已保存并刷新状态";
                this.showToast(label ? `${prefix} · 当前${label}` : prefix, "ok");
            } catch (e) {
                // A rejected stale save must not leave the operator holding a form
                // that can never succeed: reload the current record so the version
                // (and the other admin's changes) are visible before they retry.
                if (Number(e?.status) === 409) {
                    await this.reloadChannelIntoForm(this.modal.data.id);
                    return;
                }
                this.reportError(e, wasNew ? "创建渠道" : "保存渠道");
            } finally {
                this.modal.saving = false;
            }
        },

        /**
         * Re-read one channel and re-point the open form at it after a conflict.
         *
         * The edits in the form are deliberately discarded rather than merged: the
         * stored record now contains someone else's changes, and silently keeping
         * local values on top of a fresh version would re-create the very
         * lost-update the version check just prevented.
         */
        async reloadChannelIntoForm(id) {
            try {
                const data = await api(`/channels/${id}`);
                const fresh = adaptChannel(data.channel ?? data);
                this.channels = this.channels.map((channel) =>
                    channel.id === fresh.id ? fresh : channel
                );
                if (this.modal.open && this.modal.data?.id === fresh.id) {
                    this.modal.open = false;
                    this.editChannel(fresh);
                }
                this.showToast("该渠道已被其他操作修改，已载入最新配置，请确认后重新保存", "warn");
            } catch (e) {
                this.reportError(e, "重新载入渠道");
            }
        },

        async confirmDelete(ch) {
			if (this.channelActionLoading[ch.id]) return;
            if (!confirm(`确认删除「${ch.name}」？此操作不可撤销。`)) return;
			this.channelActionLoading = { ...this.channelActionLoading, [ch.id]: true };
			try {
				// Deleting from a stale row would discard changes made since this list
				// was loaded, so the version goes with the request.
				await api(`/channels/${ch.id}?version=${encodeURIComponent(ch.version ?? "")}`, { method: "DELETE" });
				this.channels = this.channels.filter((channel) => channel.id !== ch.id);
				this.showToast(`已删除「${ch.name}」`, "ok");
				await this.loadChannels().catch(() => {});
			} catch (e) {
				if (Number(e?.status) === 409) {
					await this.loadChannels().catch(() => {});
					this.showToast(`「${ch.name}」已被其他操作修改，已刷新列表，请确认后重试`, "warn");
					return;
				}
				this.reportError(e, `删除「${ch.name}」`);
			} finally {
				this.channelActionLoading = { ...this.channelActionLoading, [ch.id]: false };
			}
        },

        async toggleEnabled(ch) {
			if (this.channelActionLoading[ch.id]) return;
			this.channelActionLoading = { ...this.channelActionLoading, [ch.id]: true };
			const turningOn = !ch.enabled;
			try {
				await api(`/channels/${ch.id}`, {
					method: "PUT",
					body: { version: ch.version, enabled: turningOn },
				});
				await this.loadChannels().catch(() => {});
				this.showToast(
					turningOn ? "渠道已启用，将参与后续调度" : "渠道已停用，不再接收新请求",
					"ok",
				);
			} catch (e) {
				// The row this toggle was built from is out of date; a reload gives
				// the operator the real current state instead of a failed toggle.
				if (Number(e?.status) === 409) {
					await this.loadChannels().catch(() => {});
					this.showToast(`「${ch.name}」已被其他操作修改，已刷新列表，请确认后重试`, "warn");
					return;
				}
				this.reportError(e, turningOn ? "启用渠道" : "停用渠道");
			} finally {
				this.channelActionLoading = { ...this.channelActionLoading, [ch.id]: false };
			}
        },

        loadPluginFields() {
            const id = this.modal.data.pluginId;
            if (!id) { this.modal.pluginFields = []; this.modal.pluginName = ""; return; }
            const plugin = this.plugins.find(p => p.id === id);
            this.modal.pluginFields = plugin?.fields ?? [];
            this.modal.pluginName = plugin?.name ?? id;
        },

		changePlugin() {
			this.modal.data.pluginExtra = {};
			this.loadPluginFields();
		},

        importChannelConfig() {
            this.modal.importError = "";
            let imported;
            try {
                imported = parseQuickImport(
                    this.modal.importFormat,
                    this.modal.importRaw,
                    this.modal.importType,
                );
            } catch (e) {
                this.modal.importError = e.message;
                return;
            }

            this.modal.data = {
                ...this.modal.data,
                ...imported,
            };
            this.modal.mappingRows = hydrateModelMapRows(
                this.modal.data.modelMap,
            );
            this.modal.pluginFields = [];
            this.modal.pluginName = "";
            this.modal.tab = "manual";
            this.showToast("已导入到表单，请检查后保存", "ok");
        },

        async addModelMappingRow() {
            if (
                !this.modal.modelSuggestionsLoaded &&
                this.canFetchModelSuggestions()
            ) {
                await this.fetchModelSuggestions();
            }
            this.modal.mappingRows.push(newMappingRow());
            const rowIndex = this.modal.mappingRows.length - 1;
            this.openMappingSuggestions(rowIndex, "source");
        },

        removeModelMappingRow(index) {
            this.modal.mappingRows.splice(index, 1);
            if (this.modal.activeMapping.rowIndex === index) {
                this.closeMappingSuggestions();
            }
        },

        addManualModel() {
            const model = this.modal.manualModelInput.trim();
            if (!model) return;
            const list = this.modal.data.manualModels ?? [];
            if (!list.includes(model)) list.push(model);
            this.modal.data.manualModels = list;
            this.modal.manualModelInput = "";
        },

        removeManualModel(index) {
            this.modal.data.manualModels.splice(index, 1);
        },

        canFetchModelSuggestions() {
            const needsClaudeBase = this.modal.data.type === "openai+claude" ||
                this.modal.data.type === "openai+claude-compatible";
            const hasClaudeBase = !needsClaudeBase ||
                this.modal.data.baseUrlClaude.trim();
            const hasCredential = !this.modalRequiresApiKey() ||
                this.modal.data.apiKey.trim();
            return Boolean(
                this.modal.data.baseUrl.trim() &&
                hasCredential &&
                hasClaudeBase,
            );
        },

        modalRequiresApiKey() {
            return channelDataRequiresApiKey(this.modal.data);
        },

        /**
         * Whether the record behind this form already holds a credential.
         *
         * The API reports a stored key only as `apiKeyMasked`, which is present
         * exactly when `channel.apiKey` is non-empty, so the mask doubles as the
         * "a credential exists upstream of this form" flag. It travels with the
         * record and not with the form's contents: the field can be emptied, but
         * that does not change what KV holds.
         */
        modalStoresApiKey() {
            return Boolean(this.modal.data?.apiKeyMasked);
        },

        /**
         * Client-side pre-flight for the channel form. Returns a list of
         * `{ field, message }` so the caller can report the first problem and
         * focus the offending control — cheaper and clearer than a 400 round trip.
         */
        collectChannelIssues() {
            const data = this.modal.data ?? {};
            const issues = [];
            const OAI = ["openai", "openai+claude", "openai+claude-compatible"];
            const ANT = ["claude", "claude-compatible", "openai+claude", "openai+claude-compatible"];
            const type = data.type ?? "openai";

            if (!String(data.name ?? "").trim()) {
                issues.push({ field: "name", message: "渠道名称不能为空" });
            }

            const primaryLabel = OAI.includes(type) ? "Base URL" : "Claude Base URL";
            const primaryError = window.checkHttpUrl(data.baseUrl);
            if (primaryError) {
                issues.push({ field: "baseUrl", message: `${primaryLabel} ${primaryError}` });
            }
            // A dual-protocol channel needs its own Anthropic endpoint; for
            // single-protocol types the field is optional and falls back.
            const needsClaudeBase = type === "openai+claude" || type === "openai+claude-compatible";
            const claudeRaw = String(data.baseUrlClaude ?? "").trim();
            if (needsClaudeBase && !claudeRaw) {
                issues.push({ field: "baseUrlClaude", message: "双协议渠道需填写 Claude Base URL" });
            } else if (claudeRaw && ANT.includes(type)) {
                const claudeError = window.checkHttpUrl(claudeRaw);
                if (claudeError) {
                    issues.push({ field: "baseUrlClaude", message: `Claude Base URL ${claudeError}` });
                }
            }

            // Two different problems share this field, so they get two different
            // messages. An empty field on a channel that already stores a key is
            // not a revocation: the request omits the key, the server keeps the
            // stored one, and a plain success toast would tell an operator
            // clearing a leaked credential that it is gone while it is still in
            // KV and still being used to sign upstream calls. Name the actions
            // that do remove it instead of accepting a save that changes nothing.
            const apiKeyBlank = !String(data.apiKey ?? "").trim();
            if (apiKeyBlank && this.modalStoresApiKey()) {
                issues.push({
                    field: "apiKey",
                    message: "清空 API Key 不会删除已保存的凭据：请填入新 Key 覆盖，或停用/删除该渠道",
                });
            } else if (apiKeyBlank && this.modalRequiresApiKey()) {
                issues.push({ field: "apiKey", message: "该渠道的鉴权方式需要填写 API Key" });
            }

            const priority = window.toFiniteNumber(data.priority);
            if (priority === null || priority < 1 || priority > 999 || !Number.isInteger(priority)) {
                issues.push({ field: "priority", message: "优先级需为 1–999 之间的整数" });
            }

            const cooldown = String(data.cooldownDuration ?? "").trim();
            if (cooldown && cooldown !== "0" && !/^\d+(ms|s|m|h|d)$/.test(cooldown)) {
                issues.push({
                    field: "cooldownDuration",
                    message: "冷却时长格式应为 0 或数字+单位，例如 30s / 5m / 2h / 1d",
                });
            }

            for (const issue of this.collectPluginFieldIssues()) issues.push(issue);
            return issues;
        },

        /**
         * Validate plugin-specific inputs against the field descriptors the
         * backend advertises, mirroring how index.html renders each control.
         */
        collectPluginFieldIssues() {
            const fields = Array.isArray(this.modal.pluginFields) ? this.modal.pluginFields : [];
            if (!fields.length) return [];
            const extra = this.modal.data?.pluginExtra ?? {};
            const issues = [];
            for (const f of fields) {
                if (!f?.key) continue;
                const value = extra[f.key];
                const label = f.label || f.key;
                const isBlank = value === undefined || value === null || String(value).trim() === "";
                const inputType = pluginFieldInputType(f);
                // Booleans always carry a value (checkbox), so nothing to check.
                if (f.type === 'boolean') continue;
                if (f.required && isBlank) {
                    issues.push({ field: `plugin:${f.key}`, message: `插件字段「${label}」为必填` });
                    continue;
                }
                if (isBlank) continue;
                if (f.type === 'select') {
                    const options = Array.isArray(f.options) ? f.options : [];
                    const values = options.map((o) => String(o?.value ?? o));
                    if (values.length && !values.includes(String(value))) {
                        issues.push({ field: `plugin:${f.key}`, message: `插件字段「${label}」取值不在可选范围内` });
                    }
                    continue;
                }
                if (inputType === "number") {
                    const n = window.toFiniteNumber(value);
                    if (n === null) {
                        issues.push({ field: `plugin:${f.key}`, message: `插件字段「${label}」需为数字` });
                        continue;
                    }
                    const min = window.toFiniteNumber(f.min);
                    const max = window.toFiniteNumber(f.max);
                    if (min !== null && n < min) {
                        issues.push({ field: `plugin:${f.key}`, message: `插件字段「${label}」不能小于 ${min}` });
                    } else if (max !== null && n > max) {
                        issues.push({ field: `plugin:${f.key}`, message: `插件字段「${label}」不能大于 ${max}` });
                    }
                }
            }
            return issues;
        },

        validateChannelBeforeSave() {
            const issues = this.collectChannelIssues();
            if (issues.length === 0) {
                this.modal.modelSuggestionsError = "";
                return true;
            }
            const [first] = issues;
            const suffix = issues.length > 1 ? `（另有 ${issues.length - 1} 项待修正）` : "";
            this.showToast(`${first.message}${suffix}`, "warn");
            // Validation problems live on the manual tab; jump there and focus
            // the field so the fix is one keystroke away.
            if (this.modal.tab !== "manual") this.modal.tab = "manual";
            this.focusModalField(first.field);
            return false;
        },

        /** Focus a form control by its Alpine binding, best-effort. */
        focusModalField(field) {
            if (!field) return;
            this.$nextTick(() => {
                const root = this.$refs.channelModal;
                if (!root) return;
                let target = null;
                if (field.startsWith("plugin:")) {
                    // Plugin controls are bound via :value/@change rather than
                    // x-model, so fall back to the plugin block itself.
                    const block = root.querySelector(".plugin-fields");
                    target = block?.querySelector("input,select,textarea") ?? block;
                } else {
                    const selector = [
                        `[x-model="modal.data.${field}"]`,
                        `[x-model\\.trim="modal.data.${field}"]`,
                        `[x-model\\.number="modal.data.${field}"]`,
                    ].join(",");
                    try {
                        target = root.querySelector(selector);
                    } catch { /* unsupported selector */ }
                }
                if (!target) return;
                target.focus?.();
                target.scrollIntoView?.({ block: "center", behavior: "smooth" });
            });
        },

        async fetchModelSuggestions() {
            if (this.modal.fetchingModelSuggestions || this.modal.saving) return;
            if (!this.canFetchModelSuggestions()) {
                this.modal.modelSuggestionsError = this.modalRequiresApiKey()
                    ? "请先填写完整的 Base URL 和 API Key"
                    : "请先填写完整的 Base URL";
                return;
            }
            this.modal.fetchingModelSuggestions = true;
            this.modal.modelSuggestionsError = "";
            try {
                const body = {
                    ...buildChannelBody(this.modal.data, this.modal.mappingRows),
                    id: this.modal.isNew ? undefined : this.modal.data.id,
                };
                const r = await api("/channels/probe", { method: "POST", body });
                const caps = r.capabilities ?? {};
                const models = [...new Set([
                    ...(caps?.openai?.models ?? []),
                    ...(caps?.anthropic?.models ?? []),
                ])].sort();
                this.modal.upstreamModels = models;
                this.modal.modelSuggestionsLoaded = true;
                this.showToast(`探测完成，发现 ${models.length} 个模型`, models.length ? "ok" : "info");
            } catch (e) {
                this.modal.modelSuggestionsError = window.explainError(e, "探测模型");
                this.showToast(this.modal.modelSuggestionsError, "warn");
            } finally {
                this.modal.fetchingModelSuggestions = false;
            }
        },

        openMappingSuggestions(rowIndex, field) {
            this.modal.activeMapping = { rowIndex, field };
        },

        closeMappingSuggestions() {
            this.modal.activeMapping = { rowIndex: -1, field: "" };
        },

        isMappingSuggestionsOpen(rowIndex, field) {
            return this.modal.activeMapping.rowIndex === rowIndex &&
                this.modal.activeMapping.field === field;
        },

        filteredMappingSuggestions(rowIndex, field) {
            const row = this.modal.mappingRows[rowIndex];
            if (!row) return [];
            const query = String(field === "source" ? row.source : row.target)
                .trim()
                .toLowerCase();
            const base = field === "source"
                ? toSuggestionItems(this.modal.aggregateModels, "聚合")
                : mergeSuggestionItems(
                    toSuggestionItems(this.modal.upstreamModels, "上游"),
                    toSuggestionItems(this.modal.aggregateModels, "聚合"),
                );
            return base
                .filter((item) =>
                    !query || item.value.toLowerCase().includes(query)
                )
                .slice(0, 8);
        },

        applyMappingSuggestion(rowIndex, field, value) {
            const row = this.modal.mappingRows[rowIndex];
            if (!row) return;
            row[field] = value;
            this.closeMappingSuggestions();
        },

        handleMappingKeydown(event, rowIndex, field) {
            if (event.key !== "Enter") return;
            const suggestions = this.filteredMappingSuggestions(
                rowIndex,
                field,
            );
            if (suggestions.length === 0) return;
            event.preventDefault();
            this.applyMappingSuggestion(rowIndex, field, suggestions[0].value);
        },

        captureModalSnapshot() {
            this.modal.initialSnapshot = JSON.stringify(
                buildModalSnapshot(this.modal),
            );
        },

        modalHasUnsavedChanges() {
            return JSON.stringify(buildModalSnapshot(this.modal)) !==
                (this.modal.initialSnapshot ?? "");
        },

        trapModalFocus(event) {
            window.trapFocus(event, this.$refs.channelModal);
        },

        focusModal() {
            this.$nextTick(() => window.focusFirstElement(this.$refs.channelModal));
        },

        requestCloseModal() {
            if (!this.modal.open) return;
            if (this.modal.saving) {
                this.showToast("正在保存，请稍候", "info");
                return;
            }
            if (this.modal.fetchingModelSuggestions) {
                this.showToast("正在探测模型，请稍候或等待完成", "info");
                return;
            }
            if (
                this.modalHasUnsavedChanges() &&
                !confirm("当前修改尚未保存，确定关闭吗？")
            ) {
                return;
            }
            this.modal.open = false;
        },

        /**
         * Guard the every-entry-point case that `requestCloseModal` cannot see:
         * replacing an already-open dirty form with a fresh one.
         */
        confirmDiscardOpenModal() {
            if (!this.modal.open) return true;
            if (this.modal.saving) {
                this.showToast("正在保存，请稍候", "info");
                return false;
            }
            if (!this.modalHasUnsavedChanges()) return true;
            return confirm("当前修改尚未保存，确定放弃并打开新表单吗？");
        },

        // ── Actions ───────────────────────────────────────────────────────────────

		async triggerCheckin(id) {
			if (this.checkinLoading[id]) return;
			this.checkinLoading = { ...this.checkinLoading, [id]: true };
            try {
                const r = await api(`/plugins/channels/${id}/checkin`, {
                    method: "POST",
                });
				const result = adaptCheckinResult(r);
				if (result.success && r.lastCheckinAt) {
					const current = this.channelStates[id] ?? adaptHealth();
					this.channelStates = { ...this.channelStates, [id]: { ...current, lastCheckinAt: r.lastCheckinAt } };
				}
				this.checkinLogLines = [{ time: fmtNow(), msg: result.message, cls: result.success ? "ok" : "warn" }, ...this.checkinLogLines].slice(0, 50);
				this.showToast(result.message, result.success ? "ok" : "warn");
			} catch (e) {
				this.checkinLogLines = [{ time: fmtNow(), msg: window.explainError(e, "签到"), cls: "warn" }, ...this.checkinLogLines].slice(0, 50);
				this.reportError(e, "签到");
			} finally {
				this.checkinLoading = { ...this.checkinLoading, [id]: false };
			}
        },

        async resetCooldown(id) {
			if (this.channelActionLoading[id]) return;
			this.channelActionLoading = { ...this.channelActionLoading, [id]: true };
			try {
				const _r = await api(`/channels/${id}/probe`, { method: "POST" });
				const _ch = _r.channel ?? _r;
				const _st = _ch.health ? adaptHealth(_ch.health) : null;
				if (_st) this.channelStates = { ...this.channelStates, [id]: _st };
				this.showToast(
					_st ? `探测完成 · 当前${_st.statusLabel}` : "探测完成",
					_st && _st.status !== "available" ? "info" : "ok",
				);
			} catch (e) {
				this.reportError(e, "探测渠道");
			} finally {
				this.channelActionLoading = { ...this.channelActionLoading, [id]: false };
			}
        },

        async redeemChannel(id) {
			if (this.channelActionLoading[id]) return;
			this.channelActionLoading = { ...this.channelActionLoading, [id]: true };
			try {
				const _r = await api(`/channels/${id}/probe`, { method: "POST" });
				const _ch = _r.channel ?? _r;
				const _st = _ch.health ? adaptHealth(_ch.health) : {};
				if (_ch.health) this.channelStates = { ...this.channelStates, [id]: _st };
				this.showToast(
					_st.statusLabel ? `探测完成 · 当前${_st.statusLabel}` : "探测完成",
					_st.status === "available" ? "ok" : "info",
				);
			} catch (e) {
				this.reportError(e, "探测渠道");
			} finally {
				this.channelActionLoading = { ...this.channelActionLoading, [id]: false };
			}
        },

        async resetUsage(id) { this.showToast("用量由服务自动统计，无需手动重置", "info"); },

        async refreshBalance(id) {
			if (this.channelActionLoading[id]) return;
			this.channelActionLoading = { ...this.channelActionLoading, [id]: true };
			try {
				const r = await api(`/plugins/channels/${id}/balance`, { method: "POST" });
				if (r.snapshot) {
					this.channels = this.channels.map(ch => ch.id === id ? { ...ch, balance: r.snapshot } : ch);
				}
				this.showToast(`余额: ${formatBalanceInfo(r.balance ?? r.result)}`, "ok");
			} catch (e) {
				await this.refreshChannelState(id);
				this.reportError(e, "查询余额");
			} finally {
				this.channelActionLoading = { ...this.channelActionLoading, [id]: false };
			}
        },


        // ── Settings ──────────────────────────────────────────────────────────────

		async saveSettings() {
			if (this.settingsSaving || this.proxyKeyRegenerating) return;
			const issues = this.collectSettingsIssues();
			if (issues.length) {
				this.saveMsg = issues[0];
				this.showToast(issues[0], "warn");
				return;
			}
			this.settingsSaving = true;
			try {
				// Local format errors surface as plain Errors and already read
				// as guidance, so they are reported verbatim.
				let body;
				try {
					body = buildSettingsBody(this.settings);
				} catch (localError) {
					this.saveMsg = localError.message;
					this.showToast(this.saveMsg, "warn");
					return;
				}
				const resp = await api("/settings", { method: "PUT", body });
				this.settings = flattenSettings(resp.settings ?? resp);
				this.saveMsg = "已保存，新配置立即生效";
				setTimeout(() => this.saveMsg = "", 2000);
				this.showToast("设置已保存并立即生效", "ok");
			} catch (e) {
				this.saveMsg = window.explainError(e, "保存设置");
				this.showToast(this.saveMsg, "warn");
			} finally {
				this.settingsSaving = false;
			}
        },

		/** Pre-flight the settings form so obvious mistakes never hit the API. */
		collectSettingsIssues() {
			const issues = [];
			const rate = window.toFiniteNumber(this.settings.proxyRateLimit);
			if (rate === null || rate < 1 || rate > 100_000) {
				issues.push("每分钟请求上限需为 1–100000 之间的数字");
			}
			const logMax = window.toFiniteNumber(this.settings.logMaxMb);
			if (logMax === null || logMax < 1 || logMax > 10_240) {
				issues.push("日志上限需为 1–10240 MB 之间的数字");
			}
			const host = String(this.settings.smtpHost ?? "").trim();
			if (host) {
				const [hostname, port] = host.split(":");
				if (!hostname) issues.push("SMTP 地址缺少主机名，格式为 host:port");
				else if (port !== undefined && port !== "") {
					const p = window.toFiniteNumber(port);
					if (p === null || p < 1 || p > 65535) {
						issues.push("SMTP 端口需为 1–65535 之间的数字");
					}
				}
				if (!String(this.settings.smtpUser ?? "").trim()) {
					issues.push("已填写 SMTP 地址时，发件账号不能为空");
				}
				const recipients = String(this.settings.smtpTo ?? "").split(",")
					.map((s) => s.trim()).filter(Boolean);
				if (recipients.some((to) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to))) {
					issues.push("收件人中存在格式不正确的邮箱地址");
				}
			}
			const cron = String(this.settings.checkinCron ?? "").trim();
			if (cron && !/^0\s+([01]?\d|2[0-3])\s+\*\s+\*\s+\*$/.test(cron)) {
				issues.push("签到 Cron 仅支持每天整点格式，例如 0 8 * * *");
			}
			return issues;
		},

		/**
		 * Start (or restart) the countdown that re-masks the revealed key.
		 *
		 * One interval drives both the visible countdown and the hide, so the
		 * number on screen cannot disagree with when the key actually disappears.
		 */
		armProxyKeyHide() {
			this.clearProxyKeyTimer();
			this.proxyKeyHideIn = Math.round(PROXY_KEY_REVEAL_MS / 1000);
			this._proxyKeyTimer = setInterval(() => {
				this.proxyKeyHideIn -= 1;
				if (this.proxyKeyHideIn <= 0) this.hideProxyKey();
			}, 1000);
		},

		clearProxyKeyTimer() {
			if (!this._proxyKeyTimer) return;
			clearInterval(this._proxyKeyTimer);
			this._proxyKeyTimer = 0;
		},

		/**
		 * Drop the plaintext key from state.
		 *
		 * This is what returns the field and every Dashboard config snippet to a
		 * placeholder, so it runs on the timeout, on leaving the Settings page,
		 * and on an explicit "隐藏".
		 */
		hideProxyKey() {
			this.clearProxyKeyTimer();
			this.proxyKeyHideIn = 0;
			this.freshProxyKey = "";
			this.proxyKeyWasRegenerated = false;
		},

		async revealKey() {
			if (this.settingsSaving || this.proxyKeyRevealing || this.proxyKeyRegenerating) return;
			this.proxyKeyRevealing = true;
			try {
				const resp = await api("/settings/proxy-key");
				this.freshProxyKey = resp.proxyApiKey;
				this.proxyKeyWasRegenerated = false;
				this.armProxyKeyHide();
			} catch (e) {
				this.reportError(e, "显示代理 Key");
			} finally {
				this.proxyKeyRevealing = false;
			}
		},

		async regenKey() {
			if (this.settingsSaving || this.proxyKeyRegenerating) return;
			if (!confirm("重新生成后，使用旧 Key 的客户端会立即失效。确定继续吗？")) return;
			this.proxyKeyRegenerating = true;
			try {
				const resp = await api("/settings/proxy-key/regenerate", { method: "POST" });
				this.freshProxyKey = resp.proxyApiKey;
				this.proxyKeyWasRegenerated = true;
				// A regenerated key is re-masked on the same schedule; it stays
				// retrievable through 显示, so hiding it loses nothing.
				this.armProxyKeyHide();
				this.settings = flattenSettings(resp.settings ?? this.settings);
				this.showToast("代理 Key 已重新生成，请立即复制并更新客户端配置", "ok");
			} catch (e) {
				this.reportError(e, "重新生成代理 Key");
			} finally {
				this.proxyKeyRegenerating = false;
			}
		},

        async saveAdminToken() {
            if (this.adminTokenSaving) return;
            this.adminTokenSaving = true;
            const saved = window.setAdminToken(this.adminToken);
            this.adminToken = saved;
            // Verify the credential immediately so the user gets instant feedback.
            try {
                await api("/settings");
                this.showToast(saved ? "管理令牌已保存并校验通过" : "已清除管理令牌", "ok");
            } catch (e) {
                if (e.status === 401) {
                    this.showToast("管理令牌无效，请核对后重新填写", "warn");
                } else {
                    this.showToast(
                        `令牌已保存，但校验请求未完成：${window.explainError(e, "校验令牌")}`,
                        "warn",
                    );
                }
            } finally {
                this.adminTokenSaving = false;
            }
        },

        copyFreshProxyKey() {
            if (!this.freshProxyKey) return;
            copyText(this.freshProxyKey)
                .then(() => {
                    this.showToast("新 Key 已复制", "ok");
                })
                .catch(() => {
                    this.showToast("当前环境不支持自动复制", "warn");
                });
        },

        // ── Computed ──────────────────────────────────────────────────────────────

        get checkinChannels() {
            return this.channels.filter((c) => c.checkinEnabled);
        },

        setChannelSort(key) {
            if (this.channelSort === key) {
                this.channelSortDir = this.channelSortDir === "asc"
                    ? "desc"
                    : "asc";
                return;
            }
            this.channelSort = key;
            this.channelSortDir =
                key === "updated" || key === "status"
                    ? "desc"
                    : "asc";
        },

        channelSortIndicator(key) {
            if (this.channelSort !== key) return "";
            return this.channelSortDir === "asc" ? "↑" : "↓";
        },

        channelStatus(ch) {
            if (!ch?.enabled) return "disabled";
            const status = this.channelStates[ch.id]?.status;
            return status || "available";
        },

        get visibleChannels() {
            const query = String(this.channelQuery ?? "").trim().toLowerCase();
            const statusFilter = this.channelStatusFilter;
            const typeFilter = this.channelTypeFilter;
            const sorted = [...this.channels].filter((channel) => {
                if (
                    statusFilter !== "all" &&
                    this.channelStatus(channel) !== statusFilter
                ) return false;
                if (typeFilter !== "all" && channel.type !== typeFilter) {
                    return false;
                }
                if (!query) return true;
                const haystack = [
                    channel.name,
                    channel.id,
                    channel.type,
                    channel.baseUrl,
                    channel.baseUrlClaude,
                    channel.notes,
                    channel.pluginId,
                    Object.keys(channel.modelMap ?? {}).join(" "),
                    Object.values(channel.modelMap ?? {}).join(" "),
                ]
                    .filter(Boolean)
                    .join(" ")
                    .toLowerCase();
                return haystack.includes(query);
            });

            const direction = this.channelSortDir === "desc" ? -1 : 1;
            sorted.sort((a, b) => {
                if (this.channelSort === "priority") {
                    return ((a.priority - b.priority) ||
                        (b.enabled ? 1 : 0) - (a.enabled ? 1 : 0) ||
                        a.name.localeCompare(b.name, "zh-CN")) * direction;
                }
                if (this.channelSort === "updated") {
                    return (((b.updatedAt ?? 0) - (a.updatedAt ?? 0)) ||
                        a.priority - b.priority ||
                        a.name.localeCompare(b.name, "zh-CN")) * direction;
                }
                if (this.channelSort === "name") {
                    return (a.name.localeCompare(b.name, "zh-CN") ||
                        a.priority - b.priority) * direction;
                }
                if (this.channelSort === "type") {
                    return ((a.type.localeCompare(b.type, "zh-CN")) ||
                        a.priority - b.priority ||
                        a.name.localeCompare(b.name, "zh-CN")) * direction;
                }
                if (this.channelSort === "status") {
                    const order = {
                        dead: 0,
                        cooldown: 1,
                        uncertain: 2,
                        available: 3,
                        disabled: 4,
                    };
                    return (((order[this.channelStatus(a)] ?? 99) -
                        (order[this.channelStatus(b)] ?? 99)) ||
                        a.priority - b.priority ||
                        a.name.localeCompare(b.name, "zh-CN")) * direction;
                }
                return 0;
            });

            return sorted;
        },

        statusClass(ch) {
            if (!ch.enabled) return "card-disabled";
            const s = this.channelStates[ch.id];
            if (s?.status === "dead") return "card-dead";
            if (s?.status === "cooldown") return "card-cooldown";
            if (s?.status === "uncertain") return "card-backoff";
            return "card-ok";
        },

        usageLabel(ch) {
            const s = this.channelStates[ch.id];
            if (!s) return "暂无数据";
            // Per-channel token usage is not tracked by the backend; show an
            // honest placeholder instead of a misleading "0".
            const dt = s.dailyTokens, wt = s.weeklyTokens;
            if (dt === undefined && wt === undefined) return "用量未按渠道统计";
            return `今日 ${fmtTokens(dt ?? 0)} · 本周 ${fmtTokens(wt ?? 0)}`;
        },

		balanceLabel(ch) {
			if (!ch?.pluginId) return "—";
			const balance = ch.balance;
			if (!balance) return "未查询";
			if (!balance.checkedAt) return balance.lastError ? "查询失败" : "未查询";
			const value = formatBalanceInfo(balance);
			return balance.lastError ? `${value} · 上次刷新失败` : value;
		},

		balanceTitle(ch) {
			const balance = ch?.balance;
			if (!balance) return "";
			const parts = [];
			if (balance.checkedAt) parts.push(`成功时间 ${window.fmtTimeWithRelative(balance.checkedAt)}`);
			if (balance.lastAttemptAt && balance.lastAttemptAt !== balance.checkedAt) {
				parts.push(`尝试时间 ${window.fmtTimeWithRelative(balance.lastAttemptAt)}`);
			}
			if (balance.lastError) parts.push(balance.lastError);
			return parts.join(" · ");
		},

		rateLimitLabel(id) {
			const limit = this.channelStates[id]?.rateLimit;
			if (!limit) return "";
			const parts = [];
			for (const [label, window] of [["请求", limit.requests], ["Token", limit.tokens]]) {
				if (!window || typeof window.remaining !== "number") continue;
				parts.push(typeof window.limit === "number"
					? `${label} ${window.remaining}/${window.limit}`
					: `${label} ${window.remaining}`);
			}
			return parts.join(" · ");
		},

        usageBarPct(value, max) {
            if (!value || !max) return 0;
            return Math.max(6, Math.min(100, Math.round((value / max) * 100)));
        },

        historyMax(key) {
            const history = this.stats?.history ?? [];
            return history.reduce(
                (max, day) => Math.max(max, day[key] ?? 0),
                0,
            );
        },

        historyBarPct(value, max) {
            if (!value || !max) return 8;
            return Math.max(8, Math.min(100, Math.round((value / max) * 100)));
        },

        renderTrendChart() {
            const canvas = this.$refs.trendCanvas;
            const history = this.stats?.history ?? [];
            if (!canvas || !globalThis.Chart) return;

            if (this.trendChart) {
                this.trendChart.destroy();
                this.trendChart = null;
            }
            if (history.length === 0) return;

            const labels = history.map((item) => this.shortHour(item.hour));
            const commonDataset = {
                tension: 0.36,
                cubicInterpolationMode: "monotone",
                pointRadius: 0,
                pointHoverRadius: 4,
                pointHitRadius: 18,
                borderWidth: 2.5,
                fill: false,
            };

            // Dynamic grid and labels styling according to the active theme
            const isLight = this.theme === "light";
            const labelColor = isLight ? "#64748b" : "#94a3b8";
            const gridColor = isLight ? "rgba(0, 0, 0, 0.05)" : "rgba(255, 255, 255, 0.05)";

            this.trendChart = new globalThis.Chart(canvas, {
                type: "line",
                data: {
                    labels,
                    datasets: [
                        {
                            ...commonDataset,
                            label: "输入",
                            data: history.map((item) => item.inputTokens),
                            borderColor: "#2b89ff",
                            backgroundColor: "rgba(43,137,255,.12)",
                        },
                        {
                            ...commonDataset,
                            label: "输出",
                            data: history.map((item) => item.outputTokens),
                            borderColor: "#7d838e",
                            backgroundColor: "rgba(125,131,142,.12)",
                        },
                    ],
                },
                options: {
                    responsive: true,
                    maintainAspectRatio: false,
                    animation: false,
                    interaction: {
                        mode: "index",
                        intersect: false,
                    },
                    plugins: {
                        legend: {
                            display: true,
                            align: "start",
                            labels: {
                                color: labelColor,
                                usePointStyle: true,
                                pointStyle: "line",
                                boxWidth: 28,
                                boxHeight: 8,
                                padding: 18,
                            },
                        },
                        tooltip: {
                            backgroundColor: isLight ? "rgba(255, 255, 255, .96)" : "rgba(17, 22, 34, .96)",
                            borderColor: isLight ? "rgba(0, 0, 0, .08)" : "rgba(255,255,255,.08)",
                            borderWidth: 1,
                            titleColor: isLight ? "#0f172a" : "#f1f5f9",
                            bodyColor: isLight ? "#475569" : "#94a3b8",
                            padding: 12,
                            callbacks: {
                                label: (ctx) =>
                                    `${ctx.dataset.label} ${fmtTokens(ctx.parsed.y)
                                    }`,
                            },
                        },
                    },
                    scales: {
                        x: {
                            grid: {
                                display: false,
                            },
                            ticks: {
                                color: labelColor,
                                maxRotation: 0,
                                autoSkip: true,
                                maxTicksLimit: 12,
                            },
                            border: {
                                display: false,
                            },
                        },
                        y: {
                            grid: {
                                color: gridColor,
                                drawTicks: false,
                            },
                            ticks: {
                                color: labelColor,
                                padding: 10,
                                callback: (value) => fmtTokens(Number(value)),
                            },
                            border: {
                                display: false,
                            },
                        },
                    },
                },
            });
        },

        /** Grouped integer for display; unusable input degrades to "—". */
        formatCount(n) {
            return window.fmtCount(n);
        },

        /** Byte size for display, e.g. "12.5 MB". */
        formatBytes(value) {
            return window.fmtBytes(value);
        },

        /** Millisecond duration for display, e.g. "1.5s". */
        formatDuration(value) {
            return window.fmtDuration(value);
        },

        /** Relative time for display, e.g. "3 分钟前". */
        formatRelative(ts) {
            return window.fmtRelativeTime(ts);
        },

        modelTotalTokens(item) {
            return (item?.cacheHitTokens ?? 0) + (item?.inputTokens ?? 0) +
                (item?.outputTokens ?? 0);
        },

        recentRequestChannel(entry) {
            return entry?.channelName || entry?.channelId || window.EMPTY_VALUE;
        },

        recentRequestModel(entry) {
            return entry?.model || entry?.requestedModel || window.EMPTY_VALUE;
        },

        recentRequestStatusClass(entry) {
            const status = Number(entry?.status ?? 0);
            if (status >= 500) return "error";
            if (status >= 400) return "warn";
            return "ok";
        },

        recentRequestDuration(entry) {
            return window.fmtDuration(entry?.durationMs);
        },

        recentRequestTime(entry) {
            const ts = window.toFiniteNumber(entry?.ts);
            if (!ts) return window.EMPTY_VALUE;
            const date = new Date(ts);
            if (Number.isNaN(date.getTime())) return window.EMPTY_VALUE;
            const mm = String(date.getMonth() + 1).padStart(2, "0");
            const dd = String(date.getDate()).padStart(2, "0");
            const hh = String(date.getHours()).padStart(2, "0");
            const mi = String(date.getMinutes()).padStart(2, "0");
            const ss = String(date.getSeconds()).padStart(2, "0");
            return `${mm}/${dd} ${hh}:${mi}:${ss}`;
        },

        rankedModels() {
            const models = Array.isArray(this.stats?.models)
                ? this.stats.models
                : [];
            return [...models].sort((a, b) =>
                this.modelTotalTokens(b) - this.modelTotalTokens(a) ||
                (b?.requestCount ?? 0) - (a?.requestCount ?? 0) ||
                (b?.outputTokens ?? 0) - (a?.outputTokens ?? 0) ||
                String(a?.model ?? "").localeCompare(String(b?.model ?? ""))
            );
        },

        visibleProxyKey() {
            // settings.proxyApiKey is the mask ("••••••••"), so it must never be
            // substituted into a config snippet the operator copies — pasting it
            // produces a client that fails to authenticate with no clue why.
            // Show the placeholder until the key is actually revealed.
            return this.freshProxyKey || "<你的代理Key>";
        },

        openaiClientConfig() {
            return [
                'model_provider = "main"',
                'preferred_auth_method = "apikey"',
                'model = "gpt-5.4"',
                'model_reasoning_effort = "medium"',
                "[model_providers.main]",
                'name = "Heimdall OpenAI"',
                `base_url = "http://${this.currentHost}/v1/"`,
                `experimental_bearer_token = "${this.visibleProxyKey()}"`,
            ].join("\n");
        },

        claudeCodeSettingsConfig() {
            return [
                "{",
                '  "env": {',
                `    "ANTHROPIC_API_KEY": "${this.visibleProxyKey()}",`,
                `    "ANTHROPIC_BASE_URL": "http://${this.currentHost}"`,
                "  }",
                "}",
            ].join("\n");
        },

        claudeCodeEnvConfig() {
            return [
                `export ANTHROPIC_API_KEY="${this.visibleProxyKey()}"`,
                `export ANTHROPIC_BASE_URL="http://${this.currentHost}"`,
                "claude",
            ].join("\n");
        },

        shortDate(date) {
            if (!date) return "";
            const parts = date.split("-");
            return `${parts[1]}/${parts[2]}`;
        },

        shortHour(value) {
            if (!value) return "";
            const parts = String(value).split(" ");
            return parts[1]?.slice(0, 5) ?? "";
        },

        cooldownLabel(id) {
            const s = this.channelStates[id];
            if (!s) return "";
            if (s.status === "dead") return "死源";
            if (s.status === "uncertain") return "不确定";
            const until = window.toFiniteNumber(s.cooldownUntil) ?? 0;
            if (s.status !== "cooldown" || until <= Date.now()) {
                return s.statusLabel ?? "";
            }
            return `冷却 ${window.fmtDuration(until - Date.now())}`;
        },

        lastCheckinLabel(id) {
            const ts = this.channelStates[id]?.lastCheckinAt;
            if (!ts) return "从未签到";
            const relative = window.fmtRelativeTime(ts);
            return relative === window.EMPTY_VALUE
                ? `上次: ${fmtTime(ts)}`
                : `上次: ${fmtTime(ts)}（${relative}）`;
        },

        jumpToChannel(id) {
            this.page = 'channels';
            this.highlightedChannelId = id;
            this.$nextTick(() => {
                // Match whichever layout is currently rendered (desktop row or
                // mobile card); both bind these ids and the highlight class.
                const el = document.getElementById(`channel-row-${id}`) ||
                    document.getElementById(`channel-card-${id}`);
                if (el) {
                    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
                }
                setTimeout(() => {
                    if (this.highlightedChannelId === id) {
                        this.highlightedChannelId = "";
                    }
                }, 3000);
            });
        },

        applyMappingPreset(provider) {
            const presets = {
                openai: [
                    { source: "gpt-5.2-codex", target: "gpt-5.2-codex" },
                    { source: "gpt-5.5", target: "gpt-5.5" },
                    { source: "gpt-5.5-pro", target: "gpt-5.5-pro" },
                    { source: "gpt-5.4-mini", target: "gpt-5.4-mini" },
                    { source: "gpt-5.4", target: "gpt-5.4" },
                    { source: "gpt-4o", target: "gpt-4o" },
                    { source: "gpt-4o-mini", target: "gpt-4o-mini" },
                ],
                claude: [
                    { source: "claude-mythos-5", target: "claude-mythos-5" },
                    { source: "claude-fable-5", target: "claude-fable-5" },
                    { source: "claude-opus-4-8", target: "claude-opus-4-8" },
                    { source: "claude-sonnet-4-6", target: "claude-sonnet-4-6" },
                    { source: "claude-haiku-4-5", target: "claude-haiku-4-5-20251001" }
                ],
                deepseek: [
                    { source: "deepseek-v4-pro", target: "deepseek-v4-pro" },
                    { source: "deepseek-v4-flash", target: "deepseek-v4-flash" }
                ],
                gemini: [
                    { source: "gemini-3.0-pro", target: "gemini-3.0-pro" },
                    { source: "gemini-3.0-flash", target: "gemini-3.0-flash" },
                    { source: "gemini-3.0-flash-lite", target: "gemini-3.0-flash-lite" },
                    { source: "gemini-3.1-pro", target: "gemini-3.1-pro" },
                    { source: "gemini-3.5-flash", target: "gemini-3.5-flash" },
                    { source: "gemini-3.5-flash-lite", target: "gemini-3.5-flash-lite" }
                ]
            };
            const items = presets[provider] ?? [];
            const existingSources = new Set(this.modal.mappingRows.map(r => r.source.trim()).filter(Boolean));
            let added = 0;
            for (const item of items) {
                if (!existingSources.has(item.source)) {
                    this.modal.mappingRows.push({ source: item.source, target: item.target });
                    added++;
                }
            }
            this.showToast(`已添加 ${added} 个 ${provider.toUpperCase()} 预设映射`, "ok");
        },

        clearAllMappings() {
            if (this.modal.mappingRows.length > 0 && confirm("确定清空所有当前映射配置吗？")) {
                this.modal.mappingRows = [];
                this.showToast("已清空映射配置", "info");
            }
        },

        showToast(msg, type = "info") {
            const text = String(msg ?? "").trim();
            if (!text) return;
            const now = Date.now();
            // Suppress an identical repeat in quick succession (e.g. a polling
            // failure firing every tick) so the corner never floods.
            if (
                this._toastLast.msg === text &&
                now - this._toastLast.at < 3000
            ) {
                this._toastLast.at = now;
                return;
            }
            this._toastLast = { msg: text, at: now };
            this.toast = { show: true, msg: text, type };
            if (this._toastTimer) clearTimeout(this._toastTimer);
            // Errors need reading time; confirmations should get out of the way.
            const duration = type === "warn" || type === "error"
                ? 6000
                : type === "ok"
                ? 1800
                : 2500;
            this._toastTimer = setTimeout(() => {
                this.toast.show = false;
                this._toastTimer = 0;
            }, duration);
        },

        /**
         * Surface a failed call as an actionable message. Returns the text so
         * callers can also park it in an inline slot.
         */
        reportError(error, action) {
            const text = window.explainError(error, action);
            this.showToast(text, "warn");
            return text;
        },
    };
}

// ── Dashboard Controller Kept Utilities ───────────────────────────────────────────

function newChannelData() {
    return {
        name: "",
        notes: "",
        type: "openai",
        baseUrl: "",
        baseUrlClaude: "",
        apiKey: "",
        modelMap: {},
        manualModels: [],
        treat401AsCooldown: false,
        cooldownDuration: "",
        templateChannelId: "",
        priority: 50,
        enabled: true,
        pluginId: "",
        pluginExtra: {},
        checkinEnabled: false,
    };
}

/**
 * Fresh modal state. `channels` supplies the aggregate model suggestions, and is
 * a parameter rather than a later assignment so every entry point into the form
 * gets them — the combo panel for 请求模型 renders only when the list is
 * non-empty, so a caller that forgot to fill it in would silently produce a
 * dead autocomplete.
 */
function newChannelModal(channels) {
    return {
        open: false,
        isNew: true,
        tab: "manual",
        importFormat: "newapi",
        importType: "openai+claude",
        importRaw: "",
        importError: "",
        templateError: "",
        data: newChannelData(),
        mappingRows: [],
        upstreamModels: [],
        aggregateModels: collectAggregateModels(channels),
        fetchingModelSuggestions: false,
        saving: false,
        modelSuggestionsLoaded: false,
        modelSuggestionsError: "",
        activeMapping: { rowIndex: -1, field: "" },
        initialSnapshot: "",
        pluginFields: [],
        pluginName: "",
        manualModelInput: "",
    };
}

function buildModalSnapshot(modal) {
    return {
        tab: modal.tab,
        importFormat: modal.importFormat,
        importType: modal.importType,
        importRaw: modal.importRaw,
        data: {
            ...modal.data,
            pluginExtra: { ...(modal.data?.pluginExtra ?? {}) },
        },
        mappingRows: (modal.mappingRows ?? []).map((row) => ({
            source: String(row?.source ?? ""),
            target: String(row?.target ?? ""),
        })),
    };
}
