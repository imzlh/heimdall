# Heimdall-Next 架构设计

> 一个多上游 LLM 网关：接收 OpenAI / Anthropic 两种协议的请求，按
> **兼容性（compatibility）** 而非固定类型，将其路由到可用的上游渠道，必要时
> 在协议之间做格式转换，并提供管理后台、计费/统计、插件、对话记录等能力。

本项目是对旧实现 (`/data/proj`) 的**全面重写**。旧代码保持只读，不被覆盖。
前端 (`ui/`) 也全新重写：精简的管理控制台 + 直连网关的对话台（见 §10）。

---

## 1. 核心理念：用「兼容性」取代「类型」

旧设计用单一的 `ChannelType`（`openai` / `claude` / `claude-compatible` /
`openai+claude` …）描述一个渠道，枚举爆炸且极易出错。新设计抛弃它。

每个渠道**独立地**对两种 wire protocol 声明兼容性：

```ts
interface ChannelCompat {
  openai?:    { level, baseUrl?, models?, onlyEndpoint? }
  anthropic?: { level, baseUrl?, models?, onlyEndpoint? }
}
```

- `level` ∈ `full | partial | none`
- 两个协议可以**只配其一**，也可以都配（各自独立的 baseUrl）。
- **协议与模型解耦**：协议只描述「会说哪种话」，模型来源另算。

### 1.1 各级别语义

**OpenAI 协议**

| level | 含义 |
|-------|------|
| `full` | `GET /v1/models` 可用 → 模型从这里发现并信任。保证 codex 必备接口：`models`、`completions`、`responses`、`images`、`embeddings`。**不保证** `chat/completions` 存在（纯 codex/responses 上游就没有）。 |
| `partial` | 只兼容一部分。模型需手动声明（`models`），或从同渠道的另一协议继承。可能只懂单一端点（见 `onlyEndpoint`），其余端点需我们转换后再转发。 |
| `none` | 不路由该协议。 |

**Anthropic 协议**

| level | 含义 |
|-------|------|
| `full` | 完全兼容，含相同模型。`/v1/messages` 及其余接口可信。 |
| `partial` | 只保证 `/v1/messages`，模型需手动声明；若同渠道也支持 OpenAI，则**继承 OpenAI `/v1/models` 的模型清单**。 |
| `none` | 不路由该协议。 |

### 1.2 partial 遇到「未知模型」的规则（用户裁定）

> partial 渠道收到一个**不在手动模型清单**里的模型请求时：**不路由**。
> 例外：若该渠道**同时**声明了 OpenAI 兼容，则继承 OpenAI 接口返回的模型列表，
> 用其作为可服务模型的判定依据。

实现见 `core/compat.ts` 的模型可服务性判定（`canServeModel`）。

---

## 2. 协议转换（用户裁定）

即使 OpenAI `full`，也不保证有 `chat` 接口；反之某些 `partial` 只兼容 `chat`，
需要我们把其它形态（如 Anthropic `messages`）**转换**成 `chat` 再转发，回包再转回。

转换层职责单一、可组合，放在 `core/convert/`：

- `anthropic-to-openai.ts`：messages 请求 → chat 请求；chat 回包/SSE → messages 回包/SSE。
- `openai-to-anthropic.ts`：反向。
- `shared.ts`：公共的角色/内容块/工具调用/用量字段映射。

转换只是**格式映射**，工作量不大但必须细致：覆盖 system、多模态内容块、
tool_use / tool_result、stop_reason、流式增量帧、usage 字段。每个映射都配单测。

路由器在选中渠道时计算 `requiresConversion`：当入站端点协议 ≠ 上游所讲协议，
或上游 `onlyEndpoint` 与入站端点不一致时，挂载相应转换器。

---

## 3. 请求生命周期

```
客户端
  │  (a) 入站：按 path 判定 EndpointKind + 入站协议
  ▼
proxy-routes ──► proxy/model.ts        解析请求模型 id（完整读取 body，修正旧版只读 512B 的 bug）
  │                                      ─► modelMap 重映射
  ▼
router/selector ──► core/compat        选出候选渠道：协议可服务 + 模型可服务 + 健康
  │                                      按 priority 排序
  ▼
proxy/attempt ──► (每次尝试)
  │   ├─ proxy/request   构造上游请求（鉴权头、baseUrl、可选转换入站）
  │   ├─ fetch 上游（流式/非流式各自超时）
  │   ├─ streaming/*     流式：转发 + 解析 usage（修正尾帧丢失、512B 截断）
  │   ├─ convert/*       必要时转换回包
  │   └─ router/health   据状态码更新健康（429/503/网络错误/401）
  ▼
store/stats  记录 token 与请求统计（今日 / 近 7 天，修正旧版 24 小时误标）
```

失败重试：同渠道 5xx 重试 `SAME_CHANNEL_5XX_RETRIES` 次，跨渠道最多
`MAX_UPSTREAM_ATTEMPTS` 个渠道，绝对上限 `MAX_TOTAL_ATTEMPTS`。

---

## 4. 目录结构（职责均衡、不臃肿）

```
heimdall-next/
├── main.ts                     组装：env→KV→router→proxy→admin→services→server
├── deno.json
├── ARCHITECTURE.md
├── scripts/
│   ├── migrate.ts              旧 KV → 新结构 的一次性迁移（默认全新）
│   └── migrate.test.ts
├── ui/                         全新前端（见 §10）
│   ├── index.html app.js style.css     管理控制台（Alpine + Chart.js）
│   └── chat.html chat.js chat.css       对话台（直连 /v1，本地保存）
└── src/
    ├── config/    constants.ts env.ts
    ├── types/     protocol.ts channel.ts stats.ts plugin.ts capability.ts
    ├── core/
    │   ├── compat.ts           兼容性/模型可服务性判定（纯函数，易测）
    │   ├── convert/  index.ts to-openai.ts to-anthropic.ts shared.ts stream.ts
    │   ├── models/   cache.ts discovery.ts
    │   └── probe/    capability.ts save.ts
    ├── router/    selector.ts health.ts probe.ts
    ├── proxy/     forward.ts request.ts model.ts attempt.ts
    ├── streaming/ sse.ts usage.ts pump.ts convert.ts
    ├── store/     kv.ts channels.ts settings.ts stats.ts capabilities.ts
    ├── api/
    │   ├── proxy-routes.ts static.ts
    │   └── admin/  index.ts auth.ts channels.ts stats.ts settings.ts plugins.ts logs.ts serialize.ts
    ├── plugins/   base.ts registry.ts context.ts builtin/*
    ├── services/  notify.ts scheduler.ts logger.ts
    └── util/      log.ts time.ts id.ts http.ts auth.ts ratelimit.ts
```

设计约束：单文件单一职责；避免 350 行的「上帝函数」（旧 `proxy.forward`）；
纯逻辑（compat、convert、usage）与 IO（fetch、kv、sqlite）分离，便于测试。

---

## 5. 插件系统（增强，用户裁定）

旧插件只能 `queryBalance` / `doCheckin`，能力太弱。新插件是一等公民：

```ts
interface Plugin {
  name; description?; version?; fields: FieldDef[]
  onLoad?(ctx)
  // 余额（必做）：不同来源类型用不同插件实现（如 openai 兼容、newapi）
  queryBalance?(ctx): Promise<BalanceInfo>
  doCheckin?(ctx): Promise<CheckinResult>
  // 新增能力：
  discoverModels?(ctx): Promise<string[]>          自定义模型发现
  healthProbe?(ctx): Promise<ProbeResult>          自定义健康探测
  transformRequest?(ctx, req): Promise<Request>     请求改写
  transformResponse?(ctx, res): Promise<Response>   响应改写
  signRequest?(ctx, req): Promise<Request>          自定义鉴权/签名
}
```

内置插件：`openai-balance`（openai 兼容余额）、`newapi-balance`、`generic-checkin`。
余额查询是核心能力，插件负责适配不同来源的查询方式。

---

## 6. 存储与迁移（用户裁定：默认全新 + 迁移脚本）

- **Deno KV**：渠道、能力（capabilities）、健康、设置、统计（今日/按日、按模型）、签到状态。
- **对话历史**：不再由后端持久化。新「对话台」完全在浏览器本地（localStorage）保存会话，直连网关 `/v1`。这从根上消除了旧实现「读对话时写库」的缺陷，也让后端更瘦。
- 新项目**默认全新**，不读旧数据。
- `scripts/migrate.ts` 提供从旧 KV 到新结构的一次性迁移（渠道/设置/统计/健康/签到），显式运行；附 `migrate.test.ts` 覆盖纯映射逻辑。

---

## 7. 从旧实现带过来并修复的缺陷

1. 探测死循环：过期 cooldown 落入 uncertain 后再没有被自动探测 → 新健康状态机
   保证 uncertain 一定进入探测队列。
2. 非流式超时过短（10s）→ `NONSTREAM_RESPONSE_TIMEOUT_MS = 120s`。
3. 统计今日/本周被错标为「24 小时」→ 改为自然日「今日 / 近 7 天」。
4. SSE 尾帧 usage 丢失（忽略残留 buffer）→ `finalizeStreamUsage` 处理残留。
5. `extractModel` 只解析前 512B → 完整读取 body 再解析。
6. 管理接口泄露完整 `apiKey` / `pluginExtra` → `serialize.ts` 脱敏。
7. 管理 API 无内建鉴权 → `ADMIN_TOKEN` + `admin/auth.ts`。
8. 其它：400 误判可切换、读对话时写库（新设计移除服务端对话存储，从根上消除）、logger 每次 flush 读 KV、429 误增
   `_failures`、main 与 proxy 重复的请求日志逻辑、四处散落的 channel-type 判断
   （改为集中在 `core/compat.ts`）。

---

## 8. 主动能力探测（probe-on-save，用户裁定）

不让用户手填“这个源支持什么”——**保存渠道时主动探测**，因为用户不一定清楚且麻烦。
手动 `level/onlyEndpoint/models` 降级为“高级模式”可选覆盖，自动探测优先。

- **探测什么**：每协议探测各端点是否存在 — OpenAI 侧重点是 `chat` vs `completions` 谁可用、是否支持画图（images）；若是 OpenAI 兼容源，连带探测 `responses`/`embeddings`/`models`。Anthropic 侧探测 `messages` 与 `models`。`/v1/models` 命中即拉取模型列表。
- **成本**：端点“是否存在”用空 body 请求靠 `404`(missing) vs 其它(exists) 判定 — 空/畸形 body 会在产生任何生成前被 400/422 拒绝，**几乎 0 token**；`/v1/models` 是免费 GET。预算控制在用户许可的 ≤100 token 内（当前实现实际不触发真实推理）。
- **结果**：写入 `capabilities`（与 health 分离存储），`core/compat.ts` 据此推导 effective level / endpoints / models。
- **触发时机**：添加/保存渠道时（后续可加周期刷新与后台手动按钮）。
- **打回（拒绝）规则**（探测后在 `validateChannel` 中校验，不过不入库）：
	- OpenAI 源无 `/v1/models` 且未手动指定模型 → 无法枚举，无效 OpenAI 源，**打回**。
	- Anthropic 源未手动指定模型，且既无可继承的 OpenAI 兄弟、也非完全兼容（不可枚举）→ **打回**。
	- 至少一个协议需可服务（有 baseUrl）。
	- 由于有效 OpenAI 源必须可枚举，Anthropic “继承 OpenAI”即继承其具体模型清单；不再有“信任任意模型（any）”的宽松回退。
- **保存编排**：`core/probe/save.ts` 中 `saveChannelWithProbe()` = 探测 → 校验 →（通过才）先写 capabilities 再写 channel；失败抛 `ChannelValidationError`（admin 映射为 400 + 原因）。
- **代码**：`core/probe/capability.ts`（探测器）、`store/capabilities.ts`（持久化）、`types/capability.ts`（`EndpointSupport`/`ProbedProtocol`/`ChannelCapabilities`）。

## 9. 验证

沙箱暂无 Deno（用户稍后上传）。在此之前以**静态检查 + 单元测试设计**为主：
纯函数模块编写 `*.test.ts`，待 Deno 就位后 `deno task check` + `deno test` 一并验证。

已就位的测试：`core/compat.test.ts`、`core/convert/convert.test.ts`、
`core/convert/stream.test.ts`、`core/models/cache.test.ts`、`router/health.test.ts`、
`store/stats.test.ts`、`streaming/streaming.test.ts`、`scripts/migrate.test.ts`。

## 10. 前端（全新重写）

纯静态资源，由 `api/static.ts` 从 CWD 下的 `./ui` 提供；`/` 重定向到
`/ui/index.html`。无构建步骤，CDN 引入 Alpine 3（两个页面）与 Chart.js 4（仅控制台）。
明暗主题存于 `localStorage.hm_theme`，两页共享。

**管理控制台**（`index.html` + `app.js` + `style.css`）——纯走 `/api/admin`：

- 总览：今日/近 7 日计数卡、用量趋势折线（`/stats` + `/stats/range`，counters
  在前端摊平）、模型调用排行、最近请求表、渠道状态卡。
- 渠道：按状态/协议/关键字过滤的表格；**按「兼容性」而非「类型」展示**——每个
  协议一个徽章，并标注探测到的模型数。新增/编辑走一个紧凑弹窗：逐协议开关 +
  baseUrl，高级模式才暴露手动 level/模型清单/onlyEndpoint；保存即触发探测，
  后端打回时把 `reasons` 原样列出。再探测/启停/删除/余额内联操作。
- 签到、日志（`/logs/requests` + `/logs/file`）、插件（`/plugins`）、设置
  （代理密钥只读展示、邮件通知、每日签到时刻）。
- 密钥从不回显：`apiKeyMasked`/`hasApiKey`，保存时省略 apiKey 即保留原值。

**对话台**（`chat.html` + `chat.js` + `chat.css`）——直连公共网关 `/v1`：

- 用网关代理密钥（`localStorage.hm_proxy_key`）调 `/v1/models` 与
  `/v1/chat/completions`，支持 SSE 流式（可中断）与非流式。
- 多会话、系统提示词、温度等参数均存 `localStorage`；轻量 Markdown 渲染。
- 不依赖任何后端对话存储，契合 §6 的瘦后端取向。
