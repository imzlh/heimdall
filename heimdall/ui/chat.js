// deno-lint-ignore-file no-unused-vars

// ── marked setup ──────────────────────────────────────────────────────────────

marked.setOptions({ breaks: true, gfm: true });

const renderer = new marked.Renderer();

renderer.code = ({ text, lang }) => {
    const language = lang && hljs.getLanguage(lang) ? lang : "plaintext";
    let highlighted;
    try {
        highlighted = language === "plaintext"
            ? escHtml(text)
            : hljs.highlight(text, { language }).value;
    } catch {
        highlighted = escHtml(text);
    }
    const escapedText = escHtml(text);
    return `<div class="code-block">
    <div class="code-header">
      <span class="code-lang">${escHtml(lang ?? "")}</span>
      <button class="code-copy" onclick="copyCode(this, \`${
        escapedText.replace(/`/g, "\\`")
    }\`)">复制</button>
    </div>
    <pre><code class="hljs language-${
        escHtml(language)
    }">${highlighted}</code></pre>
  </div>`;
};

renderer.codespan = ({ text }) =>
    `<code class="inline-code">${escHtml(text)}</code>`;

marked.use({ renderer });

// ── Alpine component ──────────────────────────────────────────────────────────

function chat() {
    return {
        // State
        conversations: [],
        currentId: null,
        model: "gpt-4o",
        systemPrompt: "",
        input: "",
        streaming: false,
        loading: true,
        conversationLoading: false,
        error: "",
        showSys: false,
        sidebarCollapsed: false,
        toastMsg: "",
        theme: "dark",
        editor: { open: false, idx: -1, text: "", role: "user", saving: false },
        modelList: [
            { id: "gpt-4o", name: "GPT-4o" },
            { id: "gpt-4o-mini", name: "GPT-4o Mini" },
            { id: "gpt-4-turbo", name: "GPT-4 Turbo" },
            { id: "claude-3-opus", name: "Claude 3 Opus" },
            { id: "claude-3-sonnet", name: "Claude 3 Sonnet" },
            { id: "claude-3-haiku", name: "Claude 3 Haiku" },
        ],

        // Active abort controller for stop button
        _abortCtrl: null,
        _initialized: false,
        _savePromise: null,
        _saveQueued: false,
        _saveToastQueued: false,

        // ── Init ────────────────────────────────────────────────────────────────

        async init() {
            if (this._initialized) return;
            this._initialized = true;

            // Load theme
            this.theme = localStorage.getItem("hm_theme") || "dark";
            this.applyTheme();

            // Sync theme changes instantly from other tabs
            window.addEventListener("storage", (e) => {
                if (e.key === "hm_theme" && e.newValue) {
                    this.theme = e.newValue;
                    this.applyTheme();
                }
            });

            // Load settings
            this.model = localStorage.getItem("hm_model") || "gpt-4o";
            this.systemPrompt = localStorage.getItem("hm_sys") || "";

            // Load model list from channels
            await this.loadModelList();

            // Load conversations from backend
            await this.loadConversations();

            this.loading = false;

            // Watchers
            this.$watch("model", (v) => localStorage.setItem("hm_model", v));
            this.$watch(
                "systemPrompt",
                (v) => localStorage.setItem("hm_sys", v),
            );
        },

        // ── Theme ───────────────────────────────────────────────────────────────

        toggleTheme() {
            this.theme = this.theme === "dark" ? "light" : "dark";
            localStorage.setItem("hm_theme", this.theme);
            this.applyTheme();
        },

        applyTheme() {
            document.documentElement.setAttribute("data-theme", this.theme);
            const darkLink = document.getElementById("hljs-dark");
            const lightLink = document.getElementById("hljs-light");
            if (darkLink && lightLink) {
                darkLink.disabled = this.theme === "light";
                lightLink.disabled = this.theme === "dark";
            }
        },

        saveSettings() {
            localStorage.setItem("hm_model", this.model);
            localStorage.setItem("hm_sys", this.systemPrompt);
        },

        // ── Model List ───────────────────────────────────────────────────────────

        async loadModelList() {
            try {
                const data = await apiJson("/api/admin/chat/models");
                if (data.data && Array.isArray(data.data)) {
                    this.modelList = data.data.map((m) => ({
                        id: m.id,
                        name: m.id,
                    }));
                }
            } catch {
                // keep default list
            }
        },

        // ── Conversations API ────────────────────────────────────────────────────

        async loadConversations() {
            try {
                this.conversations = await apiJson("/api/admin/conversations");
                if (this.conversations.length === 0) {
                    await this.newConversation();
                } else {
                    await this.switchConversation(this.conversations[0].id);
                }
            } catch {
                this.error = "无法加载对话列表";
            }
        },

        async newConversation() {
            try {
                this.loading = true;
                const conv = await apiJson("/api/admin/conversations", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ model: this.model }),
                });
                this.conversations.unshift(conv);
                await this.switchConversation(conv.id, conv);
                this.error = "";
                this.loading = false;
            } catch {
                this.error = "创建对话失败";
                this.loading = false;
            }
        },

        async switchConversation(id, prefetched = null) {
            this.currentId = id;
            this.error = "";
            await this.ensureConversationLoaded(id, prefetched);
            if (this.currentConv?.model) this.model = this.currentConv.model;
            this.$nextTick(() => this.scrollToBottom());
        },

        async ensureConversationLoaded(id, prefetched = null) {
            const conv = this.conversations.find((c) => c.id === id);
            if (!conv) return;
            if (Array.isArray(conv.messages)) return;

            this.conversationLoading = true;
            try {
                const full = sanitizeConversation(
                    prefetched ??
                        await apiJson(`/api/admin/conversations/${id}`),
                );
                const idx = this.conversations.findIndex((c) => c.id === id);
                if (idx >= 0) this.conversations.splice(idx, 1, full);
            } catch {
                this.error = "加载对话失败";
            } finally {
                this.conversationLoading = false;
            }
        },

        async deleteConversation(id) {
            if (!confirm("确定删除此对话？")) return;
            try {
                await apiJson(`/api/admin/conversations/${id}`, {
                    method: "DELETE",
                });
                this.conversations = this.conversations.filter((c) =>
                    c.id !== id
                );
                if (this.currentId === id) {
                    this.currentId = this.conversations[0]?.id ?? null;
                    if (!this.currentId) await this.newConversation();
                    else await this.switchConversation(this.currentId);
                }
                this.toastMsg = "已删除";
                setTimeout(() => this.toastMsg = "", 1500);
            } catch (err) {
                this.error = `删除对话失败: ${err.message}`;
            }
        },

        async editConvTitle(conv) {
            const newTitle = prompt("编辑对话标题:", conv.title);
            if (newTitle && newTitle.trim() && newTitle !== conv.title) {
                conv.title = newTitle.trim();
                await this.saveCurrentConversation(false);
                this.toastMsg = "标题已更新";
                setTimeout(() => this.toastMsg = "", 1500);
            }
        },

        async saveCurrentConversation(showToast = true) {
            if (!this.currentConv) return;
            this._saveQueued = true;
            this._saveToastQueued = this._saveToastQueued || showToast;
            if (this._savePromise) {
                await this._savePromise;
                return;
            }

            while (this._saveQueued && this.currentConv) {
                this._saveQueued = false;
                const shouldToast = this._saveToastQueued;
                this._saveToastQueued = false;
                this._savePromise = (async () => {
                    this.currentConv.model = this.model;
                    await apiJson(
                        `/api/admin/conversations/${this.currentConv.id}`,
                        {
                            method: "PUT",
                            headers: { "Content-Type": "application/json" },
                            body: JSON.stringify({
                                title: this.currentConv.title,
                                model: this.currentConv.model,
                                messages: this.currentConv.messages,
                            }),
                        },
                    );
                    const idx = this.conversations.findIndex((c) =>
                        c.id === this.currentConv.id
                    );
                    if (idx > 0) {
                        const conv = this.conversations.splice(idx, 1)[0];
                        this.conversations.unshift(conv);
                    }
                    if (shouldToast) {
                        this.toastMsg = "已保存";
                        setTimeout(() => this.toastMsg = "", 1500);
                    }
                })();

                try {
                    await this._savePromise;
                } catch (err) {
                    this.error = `保存失败: ${err.message}`;
                } finally {
                    this._savePromise = null;
                }
            }
        },

        get currentConv() {
            return this.conversations.find((c) => c.id === this.currentId);
        },

        get currentMessages() {
            return this.currentConv?.messages ?? [];
        },

        // ── Send ─────────────────────────────────────────────────────────────────

        async ensureConversation() {
            if (this.currentConv) {
                await this.ensureConversationLoaded(this.currentConv.id);
                return;
            }
            try {
                this.loading = true;
                const conv = await apiJson("/api/admin/conversations", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ model: this.model }),
                });
                this.conversations.unshift(conv);
                await this.switchConversation(conv.id, conv);
                this.loading = false;
            } catch {
                this.loading = false;
                throw new Error("无法创建对话");
            }
        },

        async send() {
            const text = this.input.trim();
            if (!text || this.streaming) return;
            try {
                await this.ensureConversation();
            } catch (e) {
                this.error = e.message;
                return;
            }

            this.error = "";
            this.input = "";
            this.$nextTick(() => this.autoResize(this.$refs.inputEl));

            // Append user message
            this.pushMsg("user", text);
            this.currentConv.model = this.model;
            if (this.currentConv.title === "新对话") {
                this.currentConv.title = text.slice(0, 24) +
                    (text.length > 24 ? "…" : "");
            }

            // Placeholder for assistant
            await this.runAssistantTurn();
        },

        async runAssistantTurn(existingIdx = null) {
            const assistantIdx = existingIdx ?? this.currentMessages.length;
            if (existingIdx === null) {
                this.pushMsg("assistant", "", true);
            } else {
                this.currentMessages.splice(assistantIdx, 1, {
                    role: "assistant",
                    content: "",
                    timestamp: Date.now(),
                    streaming: true,
                });
                this.$nextTick(() => this.scrollToBottom());
            }

            this.streaming = true;
            this._abortCtrl = new AbortController();

            try {
                await this.streamCompletion(assistantIdx);
            } catch (err) {
                if (err.name !== "AbortError") {
                    this.error = `请求失败: ${err.message}`;
                    this.currentMessages.splice(assistantIdx, 1);
                }
            } finally {
                this.streaming = false;
                if (this.currentMessages[assistantIdx]) {
                    this.currentMessages[assistantIdx].streaming = false;
                }
                await this.saveCurrentConversation(false);
            }
        },

        async streamCompletion(assistantIdx) {
            const messages = this.buildMessages();

            const res = await fetch("/api/admin/chat/completions", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    model: this.model,
                    messages,
                    stream: true,
                }),
                signal: this._abortCtrl.signal,
            });

            if (!res.ok) {
                let errorMsg = `HTTP ${res.status}`;
                try {
                    const err = await res.json();
                    errorMsg = err.error?.message ?? err.error ?? err.message ??
                        errorMsg;
                } catch {
                    // If JSON parsing fails, try to get text
                    try {
                        const text = await res.text();
                        if (text) errorMsg = text;
                    } catch {
                        errorMsg = res.statusText || errorMsg;
                    }
                }
                throw new Error(errorMsg);
            }

            // Extract channel info from response headers
            const channelName = res.headers.get("X-Heimdall-Channel");
            if (channelName) {
                this.currentMessages[assistantIdx].channelName =
                    decodeHeaderValue(
                        channelName,
                    );
            }

            const contentType = res.headers.get("content-type") ?? "";
            if (!contentType.includes("text/event-stream")) {
                const data = await res.json();
                const content = extractMessageContent(data);
                if (!content) throw new Error("empty completion response");
                this.currentMessages[assistantIdx].content = content;
                this.scrollToBottom();
                return;
            }

            if (!res.body) throw new Error("response body is empty");
            const reader = res.body.getReader();
            const decoder = new TextDecoder();
            let buffer = "";

            while (true) {
                const { done, value } = await reader.read();
                if (done) break;

                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split("\n");
                buffer = lines.pop() ?? "";

                for (const line of lines) {
                    if (!line.startsWith("data: ")) continue;
                    const payload = line.slice(6).trim();
                    if (payload === "[DONE]") return;
                    try {
                        const chunk = JSON.parse(payload);
                        const delta = chunk.choices?.[0]?.delta?.content;
                        if (delta) {
                            this.currentMessages[assistantIdx].content += delta;
                            this.scrollToBottom();
                        }
                    } catch { /* malformed chunk, ignore */ }
                }
            }
        },

        stopStream() {
            this._abortCtrl?.abort();
            this.streaming = false;
        },

        buildMessages() {
            const msgs = [];
            if (this.systemPrompt.trim()) {
                msgs.push({
                    role: "system",
                    content: this.systemPrompt.trim(),
                });
            }
            for (
                const m of this.currentMessages.filter((m) =>
                    !m.streaming || m.content
                )
            ) {
                msgs.push({ role: m.role, content: m.content });
            }
            return msgs;
        },

        pushMsg(role, content, streaming = false) {
            this.currentConv.messages.push({
                role,
                content,
                timestamp: Date.now(),
                streaming,
            });
            this.$nextTick(() => this.scrollToBottom());
        },

        async deleteMsg(idx) {
            this.currentConv.messages.splice(idx, 1);
            await this.saveCurrentConversation(false);
        },

        cloneMessagesThrough(idx) {
            return this.currentMessages
                .slice(0, idx)
                .map((msg) => ({
                    role: msg.role,
                    content: msg.content,
                    timestamp: msg.timestamp,
                    channelName: msg.channelName,
                    streaming: false,
                }));
        },

        async createBranchedConversation(
            { idx, title, messageOverride = null },
        ) {
            const messages = this.cloneMessagesThrough(idx);
            const source = this.currentMessages[idx];
            if (!source) throw new Error("source message not found");
            messages.push({
                role: source.role,
                content: messageOverride ?? source.content,
                timestamp: Date.now(),
                streaming: false,
            });

            const model = this.currentConv?.model ?? this.model;
            const conv = await apiJson("/api/admin/conversations", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    title,
                    model,
                    messages,
                }),
            });
            this.conversations.unshift(conv);
            await this.switchConversation(conv.id, conv);
            return conv;
        },

        async forkMessage(idx) {
            const source = this.currentMessages[idx];
            if (!source) return;
            const content = source.content.trim();
            if (!content) {
                this.toastMsg = "消息不能为空";
                setTimeout(() => this.toastMsg = "", 1500);
                return;
            }

            const titleBase = content.slice(0, 24) +
                (content.length > 24 ? "…" : "");
            const title =
                this.currentConv?.title && this.currentConv.title !== "新对话"
                    ? `${this.currentConv.title} · fork`
                    : titleBase || "新分叉对话";

            try {
                await this.createBranchedConversation({
                    idx,
                    title,
                    messageOverride: content,
                });
                this.toastMsg = "已分叉新对话";
                setTimeout(() => this.toastMsg = "", 1500);
            } catch {
                this.error = "分叉对话失败";
            }
        },

        openMessageEditor(idx) {
            const source = this.currentMessages[idx];
            if (!source || this.streaming) return;
            this.editor = {
                open: true,
                idx,
                text: source.content ?? "",
                role: source.role ?? "user",
                saving: false,
            };
            this.$nextTick(() => this.$refs.editorEl?.focus());
        },

        closeMessageEditor() {
            if (this.editor.saving) return;
            this.editor = {
                open: false,
                idx: -1,
                text: "",
                role: "user",
                saving: false,
            };
        },

        async submitMessageEdit() {
            if (this.editor.saving) return;
            const idx = this.editor.idx;
            const source = this.currentMessages[idx];
            const content = this.editor.text.trim();
            if (!source || idx < 0 || !content) return;

            const titleBase = content.slice(0, 24) +
                (content.length > 24 ? "…" : "");
            const title =
                this.currentConv?.title && this.currentConv.title !== "新对话"
                    ? `${this.currentConv.title} · edit`
                    : titleBase || "新编辑对话";

            this.editor.saving = true;
            try {
                await this.createBranchedConversation({
                    idx,
                    title,
                    messageOverride: content,
                });
                this.editor = {
                    open: false,
                    idx: -1,
                    text: "",
                    role: "user",
                    saving: false,
                };
                if (source.role === "user") {
                    await this.runAssistantTurn();
                    this.toastMsg = "已编辑并续聊";
                } else {
                    this.toastMsg = "已编辑并分叉";
                }
                setTimeout(() => this.toastMsg = "", 1500);
            } catch {
                this.error = "编辑分叉失败";
            } finally {
                this.editor = { ...this.editor, saving: false };
            }
        },

        async retryMessage(idx) {
            const source = this.currentMessages[idx];
            if (!source || source.role !== "assistant" || this.streaming) {
                return;
            }

            if (idx === this.currentMessages.length - 1) {
                const original = {
                    role: source.role,
                    content: source.content,
                    timestamp: source.timestamp,
                    channelName: source.channelName,
                    streaming: false,
                };
                await this.runAssistantTurn(idx);
                const failed = !this.currentMessages[idx] ||
                    !this.currentMessages[idx].content;
                if (failed) {
                    this.currentMessages.splice(idx, 1, original);
                    await this.saveCurrentConversation(false);
                    return;
                }
                this.toastMsg = "已重试";
                setTimeout(() => this.toastMsg = "", 1500);
                return;
            }

            const title =
                this.currentConv?.title && this.currentConv.title !== "新对话"
                    ? `${this.currentConv.title} · retry`
                    : "新重试对话";

            try {
                await this.createBranchedConversation({ idx, title });
                await this.runAssistantTurn();
                this.toastMsg = "已分叉并重试";
                setTimeout(() => this.toastMsg = "", 1500);
            } catch {
                this.error = "重试失败";
            }
        },

        // ── UI helpers ───────────────────────────────────────────────────────────

        scrollToBottom() {
            const el = this.$refs.msgContainer;
            if (el) el.scrollTop = el.scrollHeight;
        },

        autoResize(el) {
            el.style.height = "auto";
            el.style.height = Math.min(el.scrollHeight, 200) + "px";
        },

        renderMd(text) {
            if (!text) return "";
            return marked.parse(text);
        },

        escHtml(text) {
            return escHtml(text);
        },

        copyMsg(text) {
            navigator.clipboard.writeText(text).then(() => {
                this.toastMsg = "已复制";
                setTimeout(() => this.toastMsg = "", 1500);
            });
        },

        formatTime(ts) {
            if (!ts) return "";
            const d = new Date(ts);
            const now = new Date();
            const isToday = d.toDateString() === now.toDateString();
            const time = d.toLocaleTimeString("zh-CN", {
                hour: "2-digit",
                minute: "2-digit",
            });
            if (isToday) return time;
            return d.toLocaleDateString("zh-CN", {
                month: "short",
                day: "numeric",
            }) +
                " " + time;
        },
    };
}

// ── Utilities ─────────────────────────────────────────────────────────────────

function escHtml(text) {
    const div = document.createElement("div");
    div.textContent = text;
    return div.innerHTML;
}

function copyCode(btn, text) {
    navigator.clipboard.writeText(text).then(() => {
        const orig = btn.textContent;
        btn.textContent = "已复制";
        setTimeout(() => btn.textContent = orig, 1500);
    });
}

function extractMessageContent(payload) {
    const message = payload?.choices?.[0]?.message?.content;
    if (typeof message === "string") return message;
    if (Array.isArray(message)) {
        return message
            .map((part) => typeof part === "string" ? part : part?.text ?? "")
            .filter(Boolean)
            .join("");
    }
    return "";
}

function decodeHeaderValue(value) {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

function sanitizeConversation(conv) {
    if (!conv || typeof conv !== "object") return conv;
    return {
        ...conv,
        title: typeof conv.title === "string" && conv.title.trim()
            ? conv.title.trim()
            : "新对话",
        model: typeof conv.model === "string" && conv.model.trim()
            ? conv.model.trim()
            : "gpt-4o",
        messages: Array.isArray(conv.messages)
            ? conv.messages
                .filter((msg) =>
                    msg && typeof msg.content === "string" && msg.content.trim()
                )
                .map((msg) => ({
                    ...msg,
                    streaming: false,
                }))
            : [],
    };
}
