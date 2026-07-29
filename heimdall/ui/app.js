
// ── API Adapters ────────────────────────────────────────────────────────────────────
function adaptChannel(ch) {
    const openai = ch.compat?.openai, anthropic = ch.compat?.anthropic;
    let type = "openai";
    if (openai && anthropic) type = anthropic.level==="partial" ? "openai+claude-compatible" : "openai+claude";
    else if (anthropic) type = anthropic.level==="partial" ? "claude-compatible" : "claude";
    return { ...ch, type,
        baseUrl: openai?.baseUrl ?? anthropic?.baseUrl ?? "",
        baseUrlClaude: anthropic?.baseUrl ?? "",
        notes: ch.notes ?? "",
        apiKey: ch.apiKey ?? "",
        manualModels: openai?.models ?? anthropic?.models ?? [],
        modelMap: ch.modelMap ?? {},
        pluginExtra: ch.pluginExtra ?? {},
        cooldownDuration: ch.cooldownMs ? formatCooldownDuration(ch.cooldownMs) : "",
    };
}
function adaptHealth(h) {
    if (!h) return { status: "available", statusLabel: "可用", cooldownUntil: 0, dailyTokens: 0, weeklyTokens: 0 };
    const labels = { available: "可用", cooldown: "冷却中", dead: "死源", uncertain: "不确定" };
    return { status: h.status??"available", statusLabel: labels[h.status]??h.status, cooldownUntil: h.cooldownUntil??0, dailyTokens:0, weeklyTokens:0, lastCheckinAt:null };
}
function adaptStats(data, range, channels, channelStates) {
    const t = data.today?.counters ?? {}, w = data.week ?? {};
    const series = (range.series ?? []).slice().reverse();
    return {
        summary: {
            today: { inputTokens: t.promptTokens??0, outputTokens: t.completionTokens??0, cachedInputTokens:0, totalTokens: t.totalTokens??0 },
            week:  { inputTokens: w.promptTokens??0, outputTokens: w.completionTokens??0, cachedInputTokens:0, totalTokens: w.totalTokens??0 },
        },
        history: series.map(s => ({ hour: (s.date??"")+" 00:00", inputTokens: s.counters?.promptTokens??0, outputTokens: s.counters?.completionTokens??0, cacheHitTokens:0 })),
        models: (data.models??[]).map(m => ({ model: m.model, requestCount: m.counters?.requests??0, inputTokens: m.counters?.promptTokens??0, outputTokens: m.counters?.completionTokens??0, cacheHitTokens:0 })),
        channels: { total: (channels??[]).length, enabled: (channels??[]).filter(c=>c.enabled).length, cooldown: Object.values(channelStates??{}).filter(s=>s.status==="cooldown").length },
        tokens: { today: t.totalTokens??0, week: w.totalTokens??0 },
    };
}
function adaptRequests(data) {
    const list = Array.isArray(data) ? data : (data.requests ?? []);
    return list.map(r => ({ ...r, inputTokens: r.inputTokens??r.promptTokens??0, outputTokens: r.outputTokens??r.completionTokens??0, cachedInputTokens: r.cachedInputTokens??0 }));
}
function flattenSettings(s) {
    if (!s) return {};
    return { ...s, proxyApiKey: s.proxyApiKey??"", smtpHost: s.email?.host ? `${s.email.host}:${s.email.port??587}` : "", smtpUser: s.email?.user??"", smtpPass: s.email?.pass??"", smtpTo: Array.isArray(s.email?.to) ? s.email.to.join(",") : (s.email?.to??""), checkinCron: s.checkinSchedulerEnabled ? "0 8 * * *" : "", logMaxMb: s.logMaxMb??100, proxyRateLimit: s.rateLimitPerMin??120 };
}
function buildSettingsBody(settings) {
    const hp = (settings.smtpHost??"").trim().split(":"), host=hp[0]??"", port=Number(hp[1]??587);
    return { email: host && settings.smtpUser ? { enabled:true, host, port: isNaN(port)?587:port, secure:port===465, user:(settings.smtpUser??"").trim(), pass:(settings.smtpPass??"").trim(), from:(settings.smtpUser??"").trim(), to:(settings.smtpTo??"").trim().split(",").map(s=>s.trim()).filter(Boolean) } : undefined, rateLimitPerMin: settings.proxyRateLimit, logMaxMb: settings.logMaxMb };
}
function buildChannelBody(data, mappingRows) {
    const type = data.type??"openai";
    const OAI = ["openai","openai+claude","openai+claude-compatible"], ANT = ["claude","claude-compatible","openai+claude","openai+claude-compatible"];
    const oUrl=(data.baseUrl??"").trim(), aUrl=(data.baseUrlClaude??"").trim()||oUrl;
    const compat={};
    if (OAI.includes(type)&&oUrl) compat.openai = { baseUrl:oUrl, level:type==="openai+claude-compatible"?"partial":"full", models:data.manualModels?.length?data.manualModels:undefined };
    if (ANT.includes(type)&&aUrl) compat.anthropic = { baseUrl:aUrl, level:(type==="claude-compatible"||type==="openai+claude-compatible")?"partial":"full", models:(data.manualModels?.length&&!OAI.includes(type))?data.manualModels:undefined };
    const dur=String(data.cooldownDuration??"").trim(), dm=dur.match(/^(\d+)(ms|s|m|h|d)$/);
    const cooldownMs = dm ? Number(dm[1])*{ms:1,s:1e3,m:6e4,h:36e5,d:864e5}[dm[2]] : (dur==="0"?0:undefined);
    return { name:(data.name??"").trim(), enabled:data.enabled, priority:data.priority, apiKey:(data.apiKey??"").trim()||undefined, compat:Object.keys(compat).length?compat:undefined, modelMap:mappingRowsToObject(mappingRows), cooldownMs, treat401AsCooldown:data.treat401AsCooldown, pluginId:data.pluginId||undefined, pluginExtra:Object.keys(data.pluginExtra??{}).length?data.pluginExtra:undefined, checkinEnabled:data.checkinEnabled };
}
// deno-lint-ignore-file no-unused-vars
function app() {
    return {
        page: "dashboard",
        pages: [
            { id: "dashboard", label: "总览" },
            { id: "channels", label: "渠道" },
            { id: "checkin", label: "签到" },
            { id: "logs", label: "日志" },
            { id: "settings", label: "设置" },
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
        modal: newChannelModal(),
        channelQuery: "",
        channelStatusFilter: "all",
        channelTypeFilter: "all",
        channelSort: "priority",
        channelSortDir: "asc",
        refreshingStats: false,
        trendChart: null,
        highlightedChannelId: "",
        openActionMenuId: null,

        // ── Init ──────────────────────────────────────────────────────────────────

        async init() {
            // Initialize theme preference
            this.theme = localStorage.getItem("hm_theme") || "dark";
            this.applyTheme();

            // Sync theme changes instantly from other tabs (e.g. Chat page)
            window.addEventListener("storage", (e) => {
                if (e.key === "hm_theme" && e.newValue) {
                    this.theme = e.newValue;
                    this.applyTheme();
                }
            });

            try {
                await Promise.all([
                    this.loadChannels(),
                    this.loadSettings(),
                    this.loadPlugins(),
                    this.loadRecentRequests(),
                ]);
                await this.loadStats();
            } catch (e) {
                this.showToast(`初始化失败: ${e.message}`, "warn");
            }
            setInterval(() => this.refreshStats(), 30_000);
        },

        applyTheme() {
            document.documentElement.setAttribute("data-theme", this.theme);
            this.$nextTick(() => this.renderTrendChart());
        },

        toggleTheme() {
            this.theme = this.theme === "dark" ? "light" : "dark";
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
        },

        async loadChannels() {
            const data = await api("/channels");
            const raw = Array.isArray(data) ? data : (data.channels ?? []);
            this.channels = raw.map(adaptChannel);
            const states = {};
            for (const ch of raw) {
                if (ch.health) states[ch.id] = adaptHealth(ch.health);
            }
            this.channelStates = { ...this.channelStates, ...states };
        },

        async refreshStates() { /* states embedded in channel.health */ },

        async refreshChannelState(id) {
            try {
                const data = await api(`/channels/${id}`);
                const ch = data.channel ?? data;
                const adapted = adaptChannel(ch);
                this.channels = this.channels.map(c => c.id === id ? adapted : c);
                if (ch.health) this.channelStates = { ...this.channelStates, [id]: adaptHealth(ch.health) };
            } catch { /* ignore */ }
        },

        async loadSettings() {
            const _sd = await api("/settings"); this.settings = flattenSettings(_sd.settings ?? _sd);
        },
        async loadPlugins() {
            const _pd = await api("/plugins"); this.plugins = Array.isArray(_pd) ? _pd : (_pd.plugins ?? []);
        },
        async loadStats() {
            const [_st, _rg] = await Promise.all([api("/stats"), api("/stats/range?days=1").catch(() => ({ series: [] }))]);
            this.stats = adaptStats(_st, _rg, this.channels, this.channelStates);
            this.$nextTick(() => this.renderTrendChart());
        },
        async refreshStats() {
            if (this.refreshingStats) return;
            this.refreshingStats = true;
            try {
                const [_st, _rg, _rq] = await Promise.all([
                    api("/stats"),
                    api("/stats/range?days=1").catch(() => ({ series: [] })),
                    api("/logs/requests?limit=12").catch(() => ({})),
                ]);
                this.stats = adaptStats(_st, _rg, this.channels, this.channelStates);
                this.recentRequests = adaptRequests(_rq);
                this.$nextTick(() => this.renderTrendChart());
            } catch (e) {
                this.showToast(`刷新统计失败: ${e.message}`, "warn");
            } finally {
                this.refreshingStats = false;
            }
        },
        async loadRecentRequests() {
            const _rr = await api("/logs/requests?limit=12"); this.recentRequests = adaptRequests(_rr);
        },
        async loadLogs() {
            const _ld = await api("/logs/requests?limit=200");
            const _ll = Array.isArray(_ld) ? _ld : (_ld.requests ?? []);
            this.logs = _ll.map(r => ({ ts: r.ts, level: Number(r.status||200)>=500?"error":Number(r.status||200)>=400?"warn":"info", channel: r.channelName||r.channelId||"-", code: String(r.status||"-"), ms: r.durationMs, msg: `${r.method||"?"} ${r.path||""} → ${r.model||r.requestedModel||"-"}` }));
        },
        async clearLogs() {
            if (!confirm("确认清空所有日志？此操作不可撤销。")) return;
            await api("/logs", { method: "DELETE" });
            this.logs = [];
            this.recentRequests = [];
            this.showToast("日志已清空", "ok");
        },

        // ── Channel CRUD ──────────────────────────────────────────────────────────

        openNew() {
            this.modal = {
                ...newChannelModal(),
                open: true,
            };
            this.captureModalSnapshot();
        },

        openQuickImport() {
            this.modal = {
                ...newChannelModal(),
                open: true,
                tab: "import",
            };
            this.captureModalSnapshot();
        },

        editChannel(ch) {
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
                ...newChannelModal(),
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
            const currentId = this.modal.data.id;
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
            data.id = currentId;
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
            if (!this.validateChannelBeforeSave()) return;
            const method = this.modal.isNew ? "POST" : "PUT";
            const url = this.modal.isNew
                ? "/channels"
                : `/channels/${this.modal.data.id}`;
            const body = buildChannelBody(this.modal.data, this.modal.mappingRows);
            try {
                const resp = await api(url, { method, body });
                const saved = adaptChannel(resp.channel ?? resp);
                this.modal.open = false;
                this.channels = this.modal.isNew
                    ? [...this.channels, saved]
                    : this.channels.map((channel) =>
                        channel.id === saved.id ? saved : channel
                    );
                await this.refreshChannelState(saved.id);
                this.showToast("保存成功", "ok");
            } catch (e) {
                this.showToast(`保存失败: ${e.message}`, "warn");
            }
        },

        async confirmDelete(ch) {
            if (!confirm(`确认删除「${ch.name}」？`)) return;
            await api(`/channels/${ch.id}`, { method: "DELETE" });
            await this.loadChannels();
            this.showToast("已删除", "warn");
        },

        async toggleEnabled(ch) {
            await api(`/channels/${ch.id}`, {
                method: "PUT",
                body: { enabled: !ch.enabled },
            });
            await this.loadChannels();
        },

        loadPluginFields() {
            const id = this.modal.data.pluginId;
            if (!id) { this.modal.pluginFields = []; this.modal.pluginName = ""; return; }
            const plugin = this.plugins.find(p => p.id === id);
            this.modal.pluginFields = plugin?.fields ?? [];
            this.modal.pluginName = plugin?.name ?? id;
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
            return Boolean(
                this.modal.data.baseUrl.trim() &&
                this.modal.data.apiKey.trim() &&
                hasClaudeBase,
            );
        },

        validateChannelBeforeSave() {
            return true;
        },

        async fetchModelSuggestions() {
            if (this.modal.isNew) {
                this.showToast("请先保存渠道，保存时会自动探测模型", "info");
                return;
            }
            this.modal.fetchingModelSuggestions = true;
            this.modal.modelSuggestionsError = "";
            try {
                const r = await api(`/channels/${this.modal.data.id}/probe`, { method: "POST" });
                const ch = r.channel ?? r;
                const caps = ch.capabilities;
                const models = [
                    ...(caps?.openai?.models ?? []),
                    ...(caps?.anthropic?.models ?? []),
                ];
                this.modal.upstreamModels = models;
                this.modal.modelSuggestionsLoaded = true;
                const adapted = adaptChannel(ch);
                this.channels = this.channels.map(c => c.id === adapted.id ? adapted : c);
                this.showToast(`探测完成，发现 ${models.length} 个模型`, models.length ? "ok" : "info");
            } catch (e) {
                this.modal.modelSuggestionsError = e.message;
                this.showToast(`探测失败: ${e.message}`, "warn");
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

        requestCloseModal() {
            if (!this.modal.open) return;
            if (
                this.modalHasUnsavedChanges() &&
                !confirm("当前修改尚未保存，确定关闭吗？")
            ) {
                return;
            }
            this.modal.open = false;
        },

        // ── Actions ───────────────────────────────────────────────────────────────

        async triggerCheckin(id) {
            this.checkinLoading = { ...this.checkinLoading, [id]: true };
            try {
                const r = await api(`/plugins/channels/${id}/checkin`, {
                    method: "POST",
                });
                const _cm = r.result ?? r.message ?? JSON.stringify(r);
                this.checkinLogLines = [{ time: fmtNow(), msg: _cm, cls: r.success===false?"warn":"ok" }, ...this.checkinLogLines].slice(0, 50);
                this.showToast(_cm, r.success===false?"warn":"ok");
            } catch (e) {
                this.showToast(`签到异常: ${e.message}`, "warn");
            } finally {
                this.checkinLoading = { ...this.checkinLoading, [id]: false };
            }
        },

        async resetCooldown(id) {
            const _r = await api(`/channels/${id}/probe`, { method: "POST" });
            const _ch = _r.channel ?? _r;
            if (_ch.health) this.channelStates = { ...this.channelStates, [id]: adaptHealth(_ch.health) };
            this.showToast("探测完成: " + (adaptHealth(_ch.health)?.statusLabel ?? ""), "ok");
        },

        async redeemChannel(id) {
            const _r = await api(`/channels/${id}/probe`, { method: "POST" });
            const _ch = _r.channel ?? _r;
            const _st = _ch.health ? adaptHealth(_ch.health) : {};
            if (_ch.health) this.channelStates = { ...this.channelStates, [id]: _st };
            this.showToast(`探测完成: ${_st.statusLabel ?? ""}`, _st.status === "available" ? "ok" : "info");
        },

        async resetUsage(id) { this.showToast("用量由服务自动统计，无需手动重置", "info"); },

        async refreshBalance(id) {
            const r = await api(`/plugins/channels/${id}/balance`, { method: "POST" });
            this.showToast(r.balance !== undefined ? `余额: ${r.balance}` : (r.result ?? "OK"), "ok");
        },

        // ── Settings ──────────────────────────────────────────────────────────────

        async saveSettings() {
            const body = buildSettingsBody(this.settings);
            const resp = await api("/settings", { method: "PUT", body });
            this.settings = flattenSettings(resp.settings ?? resp);
            this.saveMsg = "已保存";
            setTimeout(() => this.saveMsg = "", 2000);
        },

        async regenKey() { this.showToast("请通过环境变量 PROXY_KEY 设置代理 Key", "info"); },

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
                key === "updated" || key === "usage" || key === "status"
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
                if (this.channelSort === "usage") {
                    const usageDiff =
                        (this.channelStates[b.id]?.weeklyTokens ?? 0) -
                        (this.channelStates[a.id]?.weeklyTokens ?? 0);
                    return (usageDiff || a.priority - b.priority ||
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
            const dt = s.dailyTokens ?? 0;
            const wt = s.weeklyTokens ?? 0;
            return `今日 ${fmtTokens(dt)} · 本周 ${fmtTokens(wt)}`;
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
                            borderColor: "#3b82f6",
                            backgroundColor: "rgba(59,130,246,.16)",
                        },
                        {
                            ...commonDataset,
                            label: "输出",
                            data: history.map((item) => item.outputTokens),
                            borderColor: "#10b981",
                            backgroundColor: "rgba(16,185,129,.16)",
                        },
                        {
                            ...commonDataset,
                            label: "命中",
                            data: history.map((item) => item.cacheHitTokens),
                            borderColor: "#f59e0b",
                            backgroundColor: "rgba(245,158,11,.16)",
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

        formatCount(n) {
            return new Intl.NumberFormat("zh-CN").format(n ?? 0);
        },

        modelTotalTokens(item) {
            return (item?.cacheHitTokens ?? 0) + (item?.inputTokens ?? 0) +
                (item?.outputTokens ?? 0);
        },

        recentRequestChannel(entry) {
            return entry?.channelName || entry?.channelId || "-";
        },

        recentRequestModel(entry) {
            return entry?.model || entry?.requestedModel || "-";
        },

        recentRequestStatusClass(entry) {
            const status = Number(entry?.status ?? 0);
            if (status >= 500) return "error";
            if (status >= 400) return "warn";
            return "ok";
        },

        recentRequestDuration(entry) {
            const ms = Number(entry?.durationMs ?? 0);
            if (ms >= 1000) {
                return `${(ms / 1000).toFixed(ms >= 10_000 ? 0 : 1)}s`;
            }
            return `${ms}ms`;
        },

        recentRequestTime(entry) {
            const ts = Number(entry?.ts ?? 0);
            if (!ts) return "-";
            const date = new Date(ts);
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
            return this.freshProxyKey || this.settings?.proxyApiKey ||
                "<你的代理Key>";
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

        channelTodayPct(id) {
            const total = this.stats?.tokens?.today ?? 0;
            const value = this.channelStates[id]?.dailyTokens ?? 0;
            if (!total || !value) return 0;
            return Math.min(100, Math.round((value / total) * 100));
        },

        channelWeekPct(id) {
            const total = this.stats?.tokens?.week ?? 0;
            const value = this.channelStates[id]?.weeklyTokens ?? 0;
            if (!total || !value) return 0;
            return Math.min(100, Math.round((value / total) * 100));
        },

        cooldownLabel(id) {
            const s = this.channelStates[id];
            if (!s) return "";
            if (s.status === "dead") return "死源";
            if (s.status === "uncertain") return "不确定";
            const until = s.cooldownUntil ?? 0;
            if (s.status !== "cooldown" || until <= Date.now()) {
                return s.statusLabel ?? "";
            }
            const mins = Math.ceil((until - Date.now()) / 60000);
            return `冷却 ${mins}min`;
        },

        lastCheckinLabel(id) {
            const ts = this.channelStates[id]?.lastCheckinAt;
            if (!ts) return "从未签到";
            return `上次: ${fmtTime(ts)}`;
        },

        jumpToChannel(id) {
            this.page = 'channels';
            this.highlightedChannelId = id;
            this.$nextTick(() => {
                const el = document.getElementById(`channel-row-${id}`) || document.getElementById(`channel-card-${id}`);
                if (el) {
                    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
                    el.classList.add('highlight-glow');
                    setTimeout(() => {
                        el.classList.remove('highlight-glow');
                        if (this.highlightedChannelId === id) {
                            this.highlightedChannelId = "";
                        }
                    }, 3000);
                }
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
            this.toast = { show: true, msg, type };
            setTimeout(() => this.toast.show = false, 2500);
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

function newChannelModal() {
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
        aggregateModels: [],
        fetchingModelSuggestions: false,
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
