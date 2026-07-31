# Heimdall-Next 架构设计

> 一个多上游 LLM 网关：接收 OpenAI / Anthropic 两种协议的请求，按 **兼容性（compatibility）**
> 而非固定类型，将其路由到可用的上游渠道，必要时
> 在协议之间做格式转换，并提供管理后台、计费/统计、插件、对话记录等能力。

本项目是对旧实现的继续演进。仓库内的 `heimdall/` 是旧实现参考目录：
它可能更乱，但功能覆盖更全，迁移完成前不要把它当作垃圾删除。 `src/` 与 `ui/` 是当前目标实现。

---

## 1. 核心理念：用「兼容性」取代「类型」

旧设计用单一的 `ChannelType`（`openai` / `claude` / `claude-compatible` / `openai+claude`
…）描述一个渠道，枚举爆炸且极易出错。新设计抛弃它。

每个渠道**独立地**对两种 wire protocol 声明兼容性：

```ts
interface ChannelCompat {
	openai?: { level; baseUrl?; models?; onlyEndpoint?; transport? }
	anthropic?: { level; baseUrl?; models?; onlyEndpoint?; transport? }
}
```

- `level` ∈ `full | partial | none`
- 两个协议可以**只配其一**，也可以都配（各自独立的 baseUrl）。
- **协议与模型解耦**：协议只描述「会说哪种话」，模型来源另算。
- `transport` 是高级 HTTP 适配层：集中声明 Azure deployment、base path、 认证头、固定 API version
  与显式流 framing，不把品牌分支散落进转发器。 凭据请求默认拒绝重定向，避免认证头被带到未知 origin。

### 1.1 各级别语义

**OpenAI 协议**

| level     | 含义                                                                                                                                                                                                   |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `full`    | `GET /v1/models` 可用 → 模型从这里发现并信任。保证 codex 必备接口：`models`、`completions`、`responses`、`images`、`embeddings`。**不保证** `chat/completions` 存在（纯 codex/responses 上游就没有）。 |
| `partial` | 只兼容一部分。模型需手动声明（`models`），或从同渠道的另一协议继承。可能只懂单一端点（见 `onlyEndpoint`），其余端点需我们转换后再转发。                                                                |
| `none`    | 不路由该协议。                                                                                                                                                                                         |

**Anthropic 协议**

| level     | 含义                                                                                                      |
| --------- | --------------------------------------------------------------------------------------------------------- |
| `full`    | 完全兼容，含相同模型。`/v1/messages` 及其余接口可信。                                                     |
| `partial` | 只保证 `/v1/messages`，模型需手动声明；若同渠道也支持 OpenAI，则**继承 OpenAI `/v1/models` 的模型清单**。 |
| `none`    | 不路由该协议。                                                                                            |

### 1.2 partial 遇到「未知模型」的规则（用户裁定）

> partial 渠道收到一个**不在手动模型清单**里的模型请求时：**不路由**。 例外：若该渠道**同时**声明了
> OpenAI 兼容，则继承 OpenAI 接口返回的模型列表， 用其作为可服务模型的判定依据。

实现见 `core/compat.ts` 的模型可服务性判定（`canServeModel`）。

---

## 2. 协议转换（用户裁定）

即使 OpenAI `full`，也不保证有 `chat` 接口；反之某些 `partial` 只兼容 `chat`，
需要我们把其它形态（如 Anthropic `messages`）**转换**成 `chat` 再转发，回包再转回。

转换层职责单一、可组合，放在 `core/convert/`：

- `anthropic-to-openai.ts`：messages 请求 → chat 请求；chat 回包/SSE → messages 回包/SSE。
- `openai-to-anthropic.ts`：反向。
- `shared.ts`：公共的角色/内容块/工具调用/用量字段映射。

转换只是**格式映射**，工作量不大但必须细致：覆盖 system、多模态内容块、 tool_use /
tool_result、stop_reason、流式增量帧、usage 字段。每个映射都配单测。

路由器在选中渠道时计算 `requiresConversion`：当入站端点协议 ≠ 上游所讲协议， 或上游 `onlyEndpoint`
与入站端点不一致时，挂载相应转换器。

运行时健康以 `(channelId, upstreamProtocol)` 为路由粒度，渠道级 health 只是供管理界面
和调度器使用的聚合视图。split-origin 渠道的一侧失败不会屏蔽另一侧；如果原生协议 正在
cooldown/dead，selector 会保留同渠道的另一协议；原生请求现场出现可切换失败 时也会尝试该 alternate
route。只有其能力和健康都满足时才选择该路由并挂载双向转换， 同渠道两种协议不会重复消耗
distinct-channel attempt 预算。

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
  │   ├─ core/upstream-transport 统一构造路径、query 与鉴权（真实请求/探测共用）
  │   ├─ proxy/request   构造上游 body（模型映射、可选转换入站）
  │   ├─ fetch 上游（headers 与 body 都有硬 deadline，且不依赖上游配合 abort）
	│   ├─ proxy/rate-limit 归一化 OpenAI/Anthropic limit、remaining、reset；429 退避优先 Retry-After
  │   ├─ streaming/*     流式：严格校验事件；标准 SSE 透传；显式 single-line/NDJSON 规范化；解析 usage
  │   ├─ convert/*       必要时转换回包
  │   └─ router/health   据状态码更新健康（429/503/网络错误/401）
  ▼
store/stats  记录 token 与请求统计（今日 / 近 7 天，修正旧版 24 小时误标）
```

失败重试：只有 GET/HEAD 或带 idempotency key 的可重放请求才会在同渠道使用
`SAME_CHANNEL_5XX_RETRIES`；候选同时包含 native/alternate route，跨渠道最多 `MAX_UPSTREAM_ATTEMPTS`
个 distinct channel（同渠道 alternate 不重复计数），绝对上限 `MAX_TOTAL_ATTEMPTS`。路由快照读取受
`ROUTE_SELECTION_TIMEOUT_MS` 限制。

上游 `404`/`405` 视为「该渠道端点配置错误」而非客户端错误，会继续 failover 到其它
候选渠道；只有整池都返回 404 时才把上游 404 透传给客户端。其余 4xx（400/422 等）
是请求本身的问题，立刻返回，不浪费其它渠道的配额。所有候选都失败时返回 503 并带
`Retry-After`，让客户端知道何时重试而不是立即重压。

非流式成功响应必须是 JSON object，且满足目标端点的最小数组 shape（`choices`、 `output`、`data` 或
`content`）。上游即使返回 HTTP 200，只要 body 是 HTML、非法 JSON、JSON scalar、负向 wrapper 或错误
shape，网关就返回 502、记录 upstream failure 并更新实际使用协议的 health，不能把
WAF/代理错误页误算成成功。已完成的 200 generation 不做透明重放，以免产生重复费用。上游 4xx
会转换为入站协议的安全 JSON envelope，限制消息长度、脱敏 channel key 并设置 `nosniff`。

流式 relay 在看到第一个 `[DONE]`、`message_stop` 或 Responses terminal event 后主动 取消上游并丢弃同
chunk 尾部；error/畸形 JSON、comment-only/无 data event 的 body 不会记成功。客户端在 headers
返回后断开时，relay 只取消上游一次、回调 `client_cancel`/499，并不降低渠道 health。

selector 的 channel/capability/health 三路 KV 扫描会等待所有分支 settle；一次读取 超过路由 deadline
后可以启动恢复代际，但最多保留两个底层 generation，永久卡住的 KV iterator
不会随请求持续累积。模型目录的 `TtlCache` 使用同样的双代际上限和 generation token：invalidate 后的旧
load 可以完成自己的 caller，却不能覆盖新缓存； channel/capability 两路目录扫描也会完整 settle。

**同优先级负载均衡**：priority 排序是稳定的，但同一 priority 内的候选按进程内轮转
游标（`balanceSorted`）旋转，否则排序第一的渠道会独自承担全部流量、其余同级渠道 形同备份。**冷却
jitter**：健康冷却在 backoff 之上叠加 `COOLDOWN_JITTER_RATIO` 的
随机偏移，避免一次共同故障后所有渠道在同一毫秒同时恢复、再一起被打挂 （thundering herd）。

**限流维度**是 (凭据, 真实传输层 peer IP)，peer 取自 `getConnInfo(c).remote.address`
而非可伪造的转发头；否则任何客户端都能靠伪造 `X-Forwarded-For` 绕过配额，或者 反过来用一个共享 IP
拖垮其它调用方。

health 与 stats 都是 best-effort 控制面数据。health sink 固定 4 个 worker、总 pending 上限
64，单个调用最多等待 `HEALTH_UPDATE_TIMEOUT_MS`；stats sink 固定 4 个 worker、 总 pending 上限
256，调用路径 fire-and-forget。KV 永久卡住或队列满时丢弃后续观测
更新并限频告警，真实上游响应、fallback 和客户端 SLA 不依赖这些写入成功。 OpenAI/Anthropic 响应中的
request/token 配额快照随协议 health 保存，管理面可观察， 但 remaining 数值不直接决定路由；只有 429
的标准 Retry-After 或 reset 兜底会进入冷却。

插件 account hook 的总 deadline 为 60s，并限制全局及每渠道的 cancellation-ignoring generation；SMTP
通知把 settings+sendMail 纳入 10s 总 deadline和固定 active cap。 每日签到使用 4 个
worker，manual/scheduled 共享 channel singleflight；整批 settings+ 签到 sweep 有 2min
deadline，失败按 5min backoff 重试，只有所有 due channel 成功才写入 当日完成标记。

### 3.1 Web Chat 请求生命周期

Web 产品主入口不是 `/v1`，而是 `/api/chat/*`。部署时由 nginx basic auth 保护
`/ui`、`/api`，后端不做多用户权限隔离。

```
ui/chat.html
  ├─ GET/POST /api/chat/conversations
  ├─ POST    /api/chat/assets
  ├─ GET     /api/chat/assets/:id
  └─ WS      /api/chat/message
            └─ chat/ChatOrchestrator
               ├─ SQLite: conversations/messages/runs/events/assets metadata
               ├─ data/files: 上传图片、附件、生成图片二进制
               └─ proxy/forward: 复用 /v1/chat/completions 与 /v1/images/generations
```

`/v1/chat/message` 仍保留，但定位是轻量兼容入口：proxy key 鉴权， 接受 `messages`
风格请求，复用同一底层 forwarding；不承诺 OpenAI Threads/Assistants 语义，也不承接 Web
会话和资产模型。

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
│   └── chat.html chat.js chat.css       对话台（/api/chat + WS，后端持久化）
└── src/
    ├── config/    constants.ts env.ts
    ├── types/     protocol.ts channel.ts stats.ts plugin.ts capability.ts
    ├── core/
    │   ├── compat.ts           兼容性/模型可服务性判定（纯函数，易测）
    │   ├── upstream-transport.ts 路径/query/认证/部署适配（探测与转发共用）
    │   ├── convert/  index.ts to-openai.ts to-anthropic.ts shared.ts stream.ts
    │   ├── models/   cache.ts discovery.ts
    │   └── probe/    capability.ts save.ts
    ├── router/    selector.ts health.ts probe.ts
    ├── proxy/     forward.ts request.ts model.ts attempt.ts
    ├── streaming/ sse.ts usage.ts pump.ts convert.ts
    ├── store/     kv.ts channels.ts settings.ts stats.ts capabilities.ts chat.ts
    ├── chat/      orchestrator.ts
    ├── api/
    │   ├── proxy-routes.ts static.ts
    │   └── admin/  index.ts auth.ts channels.ts stats.ts settings.ts plugins.ts logs.ts serialize.ts
    ├── plugins/   base.ts registry.ts context.ts builtin/*
    ├── services/  notify.ts scheduler.ts logger.ts readiness.ts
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

内置插件：`openai-balance`（openai 兼容余额）、`newapi-balance`、
`generic-checkin`、`custom-model-discovery`、`custom-health-probe`。
余额查询是核心能力，插件负责适配不同来源的查询方式。手动查询把 remaining/total/unit/ summary
和时间写入独立 balance 快照，raw payload 不持久化；失败保留最后成功值并记录 有界错误。快照绑定
channel `updatedAt`，旧配置查询结果不会跟随新凭据，且不参与路由。

`discoverModels` 与 `healthProbe` 已接入保存渠道和后台周期探测。模型发现失败时 保留标准 `/v1/models`
结果；健康钩子与默认协议探测并行，单次受 `PLUGIN_HEALTH_PROBE_TIMEOUT_MS` 硬时限和 `AbortSignal`
约束。只有结构有效的 结果才覆盖 `reachable`，且不会伪造端点或模型能力；健康结果也不能掩盖推理端点
明确返回的 401/403。结果只作用于与健康 URL 同源的协议，避免 split-origin 渠道
互相污染。插件异常、超时或非法结果回退默认探测。有效结果随 capabilities 的 `pluginHealth` 持久化。

`custom-health-probe` 支持 GET/HEAD、Bearer/x-api-key/自定义认证头、指定状态码
和有限响应关键词检查；健康 URL 必须与渠道 base URL 同源、禁止重定向，避免凭据
跨源泄露。插件在进程内运行且能读取渠道密钥，只允许静态注册的可信代码，不能把 `PluginContext`
当安全沙箱。

管理 API 回显的 `pluginExtra` 密钥只保留 mask。更新时，mask 仅能在原凭据作用域内 复用：插件的
check-in/balance/catalog/health URL（或其依赖的渠道 base URL）一旦换到 另一
origin，password/token/cookie/API-key 类字段必须重新提交；同源路径变化仍可 保留。这避免管理员只改
URL 时把不可见的旧凭据发送给新站点。

`transformRequest`、`transformResponse`、`signRequest`（以及 `onLoad`）仍只是
保留契约，代理数据面不调用。启用前必须定义重试时的 body 重放、每次尝试的签名 顺序、跨源 header
策略、流式响应所有权和严格 deadline，详见 `UPSTREAM_COMPATIBILITY.md`。

---

## 6. 存储与迁移（用户裁定：默认全新 + 迁移脚本）

- **Deno KV**：渠道、能力（capabilities）、健康、设置、统计（今日/按日、按模型）、签到状态。
  默认位于 `DATA_DIR/heimdall.db`；可用 `KV_PATH` 指向独立持久卷，或为临时实例设为 `:memory:`。
- **SQLite Chat Store**：Web 对话产品的会话、消息、资产元数据、消息资产关联、 run/event
  记录。实现使用 Deno 内置的 `node:sqlite`，启动和离线验证都不需要下载 平台动态库。二进制资产不进
  DB，落盘到 `DATA_DIR/files`。
- **浏览器 localStorage**：只保存 UI 偏好，例如主题、侧栏状态、最后选用模型。
  会话历史、上传图片、生成图结果都以后端为准。浏览器本地保存完整对话会在图片/
  附件场景下迅速失控，不作为产品存储层。
- 新项目**默认全新**，不读旧数据。
- `scripts/migrate.ts` 提供从旧 KV 到新结构的一次性迁移（渠道/设置/统计/健康/签到），显式运行；附
  `migrate.test.ts` 覆盖纯映射逻辑。

health 同时保存 `['health', channelId, protocol]` 路由状态与 `['health', channelId]`
聚合状态；探测时 capabilities、各协议 health 与聚合 health 在一个 KV atomic transaction
中发布。渠道配置重新保存会清空旧 health，删除渠道会 同时清理
capability/health/check-in/balance，避免旧控制面结论套到新配置。

### 6.1 后台维护（有界回收）

没有回收的存储只会单调增长，最终由运维在磁盘写满时发现。`services/scheduler.ts` 的
`runMaintenance()` 每 `MAINTENANCE_INTERVAL_MS`（6h）执行三步回收，**每步独立
try/catch**：任何一步失败都只记日志，不影响其余两步，因为它们回收的是互不相关的 资源。

1. **统计回收**：`pruneOldStats()` 删除超过 `STATS_RETENTION_DAYS`（90 天）的按日与
   按模型统计。单轮最多删 `STATS_PRUNE_MAX_DELETES`（1000）个 key、最多
   `STATS_PRUNE_MAX_ROUNDS`（20）轮，避免一次维护长时间占住 KV。
2. **僵尸流清理**：`sweepStaleStreamingMessages()` 把 `updated_at` 超过
   `STALE_STREAMING_MS`（60s）仍处于 streaming 状态的消息落定。进程在流式生成中途
   被杀会留下永远「正在输入」的消息，读路径**只做展示层修正而不写库**
   （`presentStaleStreamingMessages`），真正的收敛交给这里。
3. **孤儿资产回收**：`reconcileOrphanAssetFiles()` 删除 `DATA_DIR/files` 中已无 DB
   记录引用的文件（带最小存留期，避免与正在进行的上传竞态）。

### 6.2 管理面信任边界

`ADMIN_TOKEN` 未配置时并不代表管理 API 对外开放：判定依据是**真实传输层 peer
地址**（`getConnInfo(c).remote.address`）必须是 `127.0.0.0/8` 或 `::1`（含 IPv4-mapped）。
**绝不信任客户端可伪造的 `Host`/URL authority 来判定 loopback**，否则远程攻击者发送
`Host: localhost` 即可绕过（DNS-rebinding）。`Host`/`Origin` 一致性校验仅作为额外的 CSRF/same-origin
辅助：无论是否配置 token，`Host` 都必须与请求 URL authority 一致； 浏览器携带 `Origin`
时必须完整匹配 scheme、host 和 port。远程管理必须配置 `ADMIN_TOKEN`，可用 Bearer 或 Basic
提交，同时仍受同源校验。

---

## 7. 从旧实现带过来并修复的缺陷

1. 探测死循环：过期 cooldown 落入 uncertain 后再没有被自动探测 → 新健康状态机 保证 uncertain
   一定进入探测队列。
2. 非流式超时过短（10s）→ `NONSTREAM_RESPONSE_TIMEOUT_MS = 120s`。
3. 统计今日/本周被错标为「24 小时」→ 改为自然日「今日 / 近 7 天」。
4. SSE 尾帧 usage 丢失（忽略残留 buffer）→ 增量 parser 在 EOF flush 残留；显式 `sse-single-line` /
   `ndjson` 在转发前规范化为标准 SSE。
5. `extractModel` 只解析前 512B → 完整读取 body 再解析。
6. 管理接口泄露完整 `apiKey` / `pluginExtra` → `serialize.ts` 脱敏。
7. 管理 API 无内建鉴权 → `ADMIN_TOKEN` + `admin/auth.ts`。
8. 其它：400 误判可切换、读对话时写库、logger 每次 flush 读 KV、429 误增 `_failures`、main 与 proxy
   重复的请求日志逻辑、四处散落的 channel-type 判断 （改为集中在 `core/compat.ts`）。
9. split-origin 渠道一侧失败会错误屏蔽另一侧 → health 改为协议粒度，并允许 native cooldown
   时选择另一协议做转换回退。
10. 200 HTML/非法 JSON/scalar 被误报成功 → 非流式响应现在必须是 JSON object， 否则 502
    并计入上游失败。
11. 控制面永久 stall 会积累未决 Promise → selector/model cache、health、stats 都增加有界
    generation/worker/pending 上限，观测失败不阻断数据面。
12. 上游在 headers 后忽略取消、或以 HTTP 200 包装失败 → HTTP/body 使用硬 deadline， stream
    终态主动截断，非流 shape/wrapper 严格校验并返回安全 envelope。
13. split-origin native 现场失败后无法使用 sibling → selector 保留两种协议，forward 按 distinct
    channel 计数并在同一请求内尝试 alternate。
14. 远程图片抓取存在 DNS-rebinding SSRF：先校验 URL、再由 fetch 重新解析 DNS，
    两次解析之间攻击者可把域名切到 `169.254.169.254` 等内网地址 → 改为**对已校验的 IP
    建连**（`Deno.connect` + `Deno.startTls`，SNI/证书仍按原 hostname 校验），
    并禁止跟随重定向（`RedirectPolicy` 从类型上排除 `"follow"`，且 `redirect` 在 `...init`
    **之后**应用，调用方无法用自带的 `redirect` 键降级该不变量）。
15. 管理面脱敏是 fail-open 的（未知插件字段原样返回）→ 改为 **fail-closed**：未知 插件的 extra
    全部遮蔽，settings 走 `SETTINGS_KEYS` 白名单，URL 里的凭据用 `maskUrlCredentials`
    清除。新增一个字段不该默认等于泄露一个字段。
16. `log.warn`/`log.error` 只进 console、从不落盘（`setLogSink` 从未注册）→ `configureLogger` 注册
    sink 并安装 `unload` 同步 flush，因此**连强制超时退出的 原因也会写入日志文件**（`Deno.exit` 不跑
    pending microtask，异步 flush 在那条 路径上必然丢数据）。`internalError()` 带防递归标记，避免
    sink 自身的失败再次进 sink。
17. 对话历史无上限，长会话会把整个 transcript 发给上游 → `MAX_HISTORY_MESSAGES = 40`。
18. 统计与资产只增不减 → 见 6.1 后台维护。

---

## 8. 主动能力探测（probe-on-save，用户裁定）

不让用户手填“这个源支持什么”——**保存渠道时主动探测**，因为用户不一定清楚且麻烦。 手动
`level/onlyEndpoint/models` 降级为“高级模式”可选覆盖，自动探测优先。

- **探测什么**：每协议探测各端点是否存在 — OpenAI 侧重点是 `chat` vs `completions`
  谁可用、是否支持画图（images）；若是 OpenAI 兼容源，连带探测
  `responses`/`embeddings`/`models`。Anthropic 侧探测 `messages` 与 `models`。`/v1/models`
  命中即拉取模型列表。
- **成本**：端点“是否存在”用空 body 请求区分
  `404`(missing)、`401/403`(unauthorized)、`400/409/415/422`(请求校验但端点存在) 与
  `429/5xx`(暂时不可用) — 空/畸形 body 会在产生任何生成前被拒绝，**几乎 0 token**；`/v1/models`
  是免费 GET。Azure 的每个 deployment 都会检查，预算仍控制在用户许可的 ≤100 token
  内（当前实现实际不触发真实推理）。
- **时间与取消**：一个渠道的 OpenAI/Anthropic、Azure deployment wave、模型发现和健康插件共享
  `CHANNEL_PROBE_TIMEOUT_MS = 5s` 总墙钟 deadline；调用方的 `AbortSignal`
  会联动取消上游请求。手动/后台 `probeOne` 在返回后再次检查 caller abort，取消结果不写入
  capabilities 或 health。
- **结果**：写入 `capabilities`（与 health 分离存储），`core/compat.ts` 据此推导 effective level /
  endpoints / models。
- **并发代际**：发布 capabilities、协议 health 和聚合 health 时同时检查 channel/versionstamp、旧
  snapshot versionstamp 以及 probe 时间戳。较新的配置、删除操作或较新的 probe 一旦先提交，旧 probe
  即丢弃；因此慢 probe 不能回写旧配置或重建孤儿状态。
- **触发时机**：添加渠道、连接/插件/模型映射配置变化、后台周期刷新或手动探测；仅元数据变化不重复访问上游。
- **打回（拒绝）规则**（探测后在 `validateChannel` 中校验，不过不入库）：
  - OpenAI 源无 `/v1/models` 且未手动指定模型 → 无法枚举，无效 OpenAI 源，**打回**。
  - Anthropic 源未手动指定模型，且既无可继承的 OpenAI 兄弟、也非完全兼容（不可枚举）→ **打回**。
  - 至少一个协议需可服务（有 baseUrl）。
  - 由于有效 OpenAI 源必须可枚举，Anthropic “继承
    OpenAI”即继承其具体模型清单；不再有“信任任意模型（any）”的宽松回退。
- **保存编排**：`core/probe/save.ts` 中 `saveChannelWithProbe()` = 探测 → 校验 →（通过才）用一个
  atomic transaction 写 capabilities/channel 并清理旧 health；更新时检查管理员最初读取的 channel
  versionstamp，旧表单慢探测不能覆盖已提交的新配置，冲突返回 409。管理员 DELETE 同样携带读取到的
  versionstamp 做 CAS；并发 PUT 已改变配置时返回 409，不删除新记录。校验失败抛
  `ChannelValidationError`（admin 映射为 400 + 原因）。
- **代码**：`core/probe/capability.ts`（探测器）、`store/capabilities.ts`（持久化）、`types/capability.ts`（`EndpointSupport`/`ProbedProtocol`/`ChannelCapabilities`）。

## 9. 验证

当前实现可直接运行 Deno 验证：`deno task verify`（格式、lint、类型检查和
单元测试）。纯函数与上游交互边界均有 `*.test.ts`，测试默认不依赖外网。

当前共 58 个 `*.test.ts`、532 个测试用例全绿，覆盖 `src/` 各层与 `scripts/migrate.ts`。
上游交互一律用注入的 fetch/connect 替身，因此离线可跑、也不会因为外部服务抖动而 假红。控制面的
fire-and-forget 写入（stats/health sink）在测试里通过 `drainStatsSinkForTesting()` 与轮询 deadline
汇合，而不是靠固定 sleep —— 后者既慢又 会在 CI 上偶发 flake（写入落到已关闭的 KV 上会抛
`BadResource`）。

## 10. 前端（全新重写）

纯静态资源，由 `api/static.ts` 从 CWD 下的 `./ui` 提供；`/` 重定向到
`/ui/index.html`。无构建步骤，CDN 引入 Alpine 3（两个页面）与 Chart.js 4（仅控制台）。 明暗主题存于
`localStorage.hm_theme`，两页共享。

**管理控制台**（`index.html` + `app.js` + `style.css`）——纯走 `/api/admin`：

- 总览：今日/近 7 日计数卡、用量趋势折线（`/stats` + `/stats/range`，counters
  在前端摊平）、模型调用排行、最近请求表、渠道状态卡。
- 渠道：按状态/协议/关键字过滤的表格；**按「兼容性」而非「类型」展示**——每个
  协议一个徽章，并标注探测到的模型数。新增/编辑走一个紧凑弹窗：逐协议开关 +
  baseUrl，高级模式才暴露手动 level/模型清单/onlyEndpoint；保存即触发探测， 后端打回时把 `reasons`
  原样列出。再探测/启停/删除/余额内联操作。
- 签到、日志（`/logs/requests` + `/logs/file`）、插件（`/plugins`）、设置
  （代理密钥只读展示、邮件通知、每日签到时刻）。
- 密钥从不回显：`apiKeyMasked`/`hasApiKey`，保存时省略 apiKey 即保留原值。

**对话台**（`chat.html` + `chat.js` + `chat.css`）——走 `/api/chat/*`：

- `GET /api/chat/models` 加载可用模型，`GET/POST/PUT/DELETE /api/chat/conversations`
  管理会话，`POST /api/chat/assets` 上传图片/附件，`WS /api/chat/message` 发送消息并接收
  token、资产、错误、完成、中止事件。
- 多会话、消息历史、图片预览、上传队列、生成图结果均来自后端。前端只保留 UI 偏好。
- 支持停止生成、重试、编辑后分叉、复制、删除消息。重试/分叉/删除会写入 SQLite， 不做只改 DOM
  的假状态。
- Markdown 渲染后再 sanitize；代码复制使用事件委托，不使用 inline `onclick`。
