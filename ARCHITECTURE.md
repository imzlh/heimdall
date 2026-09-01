# Heimdall-Next 架构设计

> 一个多上游 LLM 网关：接收 OpenAI / Anthropic 两种协议的请求，按 **兼容性（compatibility）**
> 而非固定类型，将其路由到可用的上游渠道，必要时
> 在协议之间做格式转换，并提供管理后台、计费/统计、插件、对话记录等能力。

本项目是对旧实现的继续演进，但迁移已经结束：仓库里不再有 `heimdall/` 参考目录， `src/` 与 `ui/`
是唯一实现。运行时数据目录（`DATA_DIR`，默认 `./data`，已 gitignore）下若出现一份
旧代码快照，那是过期残留而**不是**事实来源——它的目录结构与转换层文件名都与本文档所述不一致，
照它改代码只会改到一份谁都不加载的副本。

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

转换层职责单一、可组合，放在 `core/convert/`。**非流式与流式是两套代码**，按「产出哪种形状」
而不是按「哪个方向」分文件：

- `to-openai.ts`：产出 OpenAI Chat 形状的非流式转换——messages 请求 → chat 请求，以及 Anthropic
  上游回包 → 交给客户端的 OpenAI 回包。
- `to-anthropic.ts`：反向，产出 Anthropic Messages 形状。
- `stream.ts`：SSE 转换与它的派发口。与上面两个纯映射不同，这里是有状态事件机 （`OpenAIToAnthropic`
  / `AnthropicToOpenAI`）：消费解析后的上游事件、产出已编码的客户端帧，块 index 与 tool-call index
  都要跨事件维护。`getStreamConverter()` 按 `inbound → target` 选一个， Responses 那一对取自
  `responses.ts`。
- `responses.ts`：Chat ↔ Responses——`chatRequestToResponses`（顺带把图片上传成 `file_id`）、
  `responsesResponseToChat`，以及流式的 `ResponsesToChatStream`。
- `shared.ts`：公共的角色/内容块/工具调用/用量字段映射。
- `types.ts`：两种协议的请求/回包形状，只覆盖我们真的会转换的字段；`index.ts` 的 `getConverter()` 按
  `inbound → target` 挑非流式转换对。

转换只是**格式映射**，工作量不大但必须细致：覆盖 system、多模态内容块、 tool_use /
tool_result、stop_reason、流式增量帧、usage 字段。每个映射都配单测。

路由器在选中渠道时计算 `requiresConversion`：当入站端点协议 ≠ 上游所讲协议， 或上游 `onlyEndpoint`
与入站端点不一致时，挂载相应转换器。

运行时健康以 `(channelId, upstreamProtocol)` 为路由粒度，渠道级 health 只是供管理界面
和调度器使用的聚合视图。split-origin 渠道的一侧失败不会屏蔽另一侧；如果原生协议 正在
cooldown/dead，selector 会保留同渠道的另一协议；原生请求现场出现可切换失败 时也会尝试该 alternate
route。只有其能力和健康都满足时才选择该路由并挂载双向转换， 同渠道两种协议不会重复消耗
distinct-channel attempt 预算。

### 2.1 推理内容（thinking / reasoning）双向透传

推理模型把思维链放在 `content` **之外**：OpenAI 兼容侧用 `reasoning_content`（DeepSeek、GLM） 或
`reasoning`（SenseNova），Anthropic 侧则是 `thinking` 内容块。两种拼写都要认，因为只认一种
就会在另一批上游上静默丢内容。转换层必须双向映射这个字段——对推理模型来说，思维链往往就是
用户付费得到的大部分产出，转换时丢掉它等于把响应削掉一半。

- **非流式**：`to-anthropic.ts` 把 `reasoning_content` / `reasoning` 变成 `{type:"thinking"}`
  块，并**排在文本块之前**（Anthropic 自己就是这个顺序）；`to-openai.ts` 反向把 thinking 块 汇聚回
  `message.reasoning_content`。
- **流式**（`convert/stream.ts`）：`reasoning_content` / `reasoning` 增量映射为
  `thinking_delta`；反向 `thinking_delta` 映射回 `reasoning_content` 增量，而**不是**折进
  `content`（折进去会污染正文答案）。thinking 块在首个推理增量到达时才分配 index 并
  `content_block_start`，因此它**先于**文本块打开；`closeBlocks()` 也**先关 thinking 再关
  文本**，让客户端看到的块顺序与 Anthropic 原生流一致。

流式与非流式走同一套语义是硬要求：否则同一个请求会**仅因为 `stream` 取值不同**而决定有没有
推理内容，客户端无法解释这种差异。

### 2.2 用量与缓存 token 的跨协议换算

两个协议对「缓存输入是否已被计入」的约定**相反**，这是 `convert/shared.ts` 里
`anthropicUsageFromOpenAI` / `openAIUsageFromAnthropic` 存在的全部理由：

| 协议      | 输入字段        | 缓存是否已包含在内                                                                           |
| --------- | --------------- | -------------------------------------------------------------------------------------------- |
| OpenAI    | `prompt_tokens` | **含**缓存；`prompt_tokens_details.cached_tokens` 只是再单独列出以供参考                     |
| Anthropic | `input_tokens`  | **不含**缓存；`cache_read_input_tokens` / `cache_creation_input_tokens` 与之相加才是计费输入 |

因此两个方向都要做**相反**的调整，直接搬字段两边都错：

- **OpenAI → Anthropic**：`input_tokens = prompt_tokens - cached_tokens`，缓存部分单独放进
  `cache_read_input_tokens`。若原样搬 `prompt_tokens`，任何按 Anthropic 规范求和的客户端都会
  **虚高**——100 token 里 80 命中缓存会被读成 180。上游报出的 cached 超过自身总数时钳到 0，
  不产生负值。
- **Anthropic → OpenAI**：`prompt_tokens = input_tokens + cache_read + cache_creation`，缓存
  部分再通过 `prompt_tokens_details.cached_tokens` 暴露一次（OpenAI 客户端在这里找它）。丢掉 两个
  cache 字段会把输入**少算整个缓存量**。

流式路径按同一规则累计：Anthropic 流的 `message_start` / `message_delta` 都可能重述用量，
`anthropicInputTokens()` 把三个字段求和作为 cache-inclusive 的 `prompt_tokens`，仅当三者
全缺时才返回 undefined、以保留先前观测值。这两个换算同时决定计费展示与 `store/stats`
记录，算错的后果是账目长期系统性偏差，而不是一次请求出错。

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

health 与 stats 都是 best-effort 控制面数据。health sink 固定 4 个 worker、总 pending 上限
64，单个调用最多等待 `HEALTH_UPDATE_TIMEOUT_MS`；stats sink 固定 4 个 worker、 总 pending 上限
256，调用路径 fire-and-forget（stats 写进哪个桶、一批能带多少模型见 §3.8）。KV
永久卡住或队列满时丢弃后续观测 更新并限频告警，真实上游响应、fallback 和客户端 SLA
不依赖这些写入成功。 OpenAI/Anthropic 响应中的 request/token 配额快照随协议 health
保存，管理面可观察， 但 remaining 数值不直接决定路由；只有 429 的标准 Retry-After 或 reset
兜底会进入冷却。

插件 account hook 的总 deadline 为 60s，并限制全局及每渠道的 cancellation-ignoring generation；SMTP
通知把 settings+sendMail 纳入 10s 总 deadline和固定 active cap。 每日签到使用 4 个
worker，manual/scheduled 共享 channel singleflight；整批 settings+ 签到 sweep 有 2min
deadline，失败按 5min backoff 重试，只有所有 due channel 成功才写入 当日完成标记，且每天的失败重试
次数受 `MAX_CHECKIN_ATTEMPTS_PER_DAY` 约束（见 §6.5）。

### 3.1 健康状态机：配额耗尽不等于凭据失效

`classifyFailure`（`router/health.ts`）把失败归类成 cooldown 种类，并额外给出「这类失败是否
属于持久性故障证据」。其中最容易出错的是 **401/403**：

有些网关（尤其是共享免费池）用 **403 而不是 429** 表达「配额暂时用尽」，并在 body 里明说
——`error.type` 为 `rate_limit_error`、`code` 含 `quota`/`exhaust`，同时带一个指明重置时刻的
`Retry-After`。若只看状态码就 drain 掉 body，一个一小时后自动回满的共享池会被判成**永久坏
凭据**：渠道因一个自愈条件被长期下架，上游主动给出的「何时重试」也被丢弃。

因此 `proxy/attempt.ts` 在 401/403 上**读取 body**（上限
`MAX_AUTH_ERROR_BODY_BYTES = 8 KiB`——足够装一个错误信封，绝不至于读进一个 payload），交给
`declaresRateLimit()` 判定，并把结论作为 `FailureInfo.quotaExhausted` 上报。`classifyFailure` 见到
`quotaExhausted` 就返回 `{ kind: "rate_limit", dead: false }`——**冷却渠道，而不是标记 其 key
死亡**。

判定只认**显式、机器可读**的声明（`error.type` / `code` 上的
`rate[_-]?limit|quota|exhaust`），**不做散文匹配**：靠文案猜测等于替上游的措辞打赌，一旦猜错就
会把一个**真正被吊销**的 key 悄悄降级成临时冷却——那正是这段逻辑最不能造成的后果。

**`dead` 是会衰减的状态，不是永久陷阱。** 没有面向运维的 health 重置入口，所以渠道能在无人干预
下进入的状态，也必须能在无人干预下离开：

- `promoteExpired()` 把已过期 cooldown 提升为 `uncertain`，同样把已在 bench 上待满
  `DEAD_RECOVERY_MS`（30min）的 `dead` 衰减回 `uncertain`；锚点是 `lastFailureAt`，所以持续失败
  的渠道会被重新 bench 满一个完整窗口，而不是每个周期抖回来一次。没有 `lastFailureAt` 的记录
  无法度量 bench 时长，保持 `dead`。
- 这个衰减是 `dead` 可恢复的**唯一**原因：`consecutiveFailures` 只在成功时清零，而 `dead` 渠道
  被排除在实时选择之外、拿不到能产生成功的流量，于是探测成功成为唯一出口。当探测本就无法成功
  （上游停摆、对探测不友好，或探测预算比上游真实延迟更紧）时这个出口并不存在，渠道就会一直死到
  有人删掉重建。衰减到 `uncertain` 只是把它放回选择序列末尾，让**一次真实请求**用真实流量的证据
  决定是恢复还是重新 bench。
- 升级到 `dead` 的阈值分两档：一般失败需 `DEAD_ESCALATION_THRESHOLD`（8）次连续失败，而 auth
  类持久证据只需 `AUTH_DEAD_THRESHOLD`（**2**）次。坏 key 确实是持久的，快速失败是刻意 设计——等满 8
  次只是持续把注定失败的流量喂给一个答不了的渠道。但**单次 401 不构成坏 key 的
  证据**：飞行中观测到的一次 key 轮换、只对某种异常请求形状回 401 的中继、短暂用 401 顶替 429
  的上游，都恰好只产生一次。要求第二次连续 auth 失败，既保住了两击而非八击的快速失败，也让
  一次抖动只值一个 cooldown、而不是渠道在池中的席位。
- **探测失败本身绝不定罪**：`escalate` 要求 `!opts.probe`。探测是廉价的合成活性检查，其请求形状
  与真实请求不同（拒绝空 probe body 的 401、走另一条鉴权路径的探测，都不能证明线上凭据是坏的）；
  且没有成功就没有东西清零 `consecutiveFailures`，历史上约 8 轮纯空闲扫描就能永久移除一个从未被
  真实请求打失败过的渠道。探测失败仍然参与放大 backoff——上游看起来不可达时延长 bench 是对的
  ——但**把渠道整体移出选择的裁决要等真实流量**。

任何失败转换产生的 cooldown 都不低于 `MIN_COOLDOWN_MS`：写下即已过期的 cooldown 会被
`promoteExpired` 立刻提升，刚失败的渠道在下一次选择就回到轮转，把硬失败上游变成热重试循环。
`Retry-After: 0` 按「未设置」处理并回落到计算出的 backoff；管理员显式配置的 `cooldownMs: 0`
则表示**完全不 bench**：失败渠道立即以较低优先级的 `uncertain` 状态回到路由池，
且**不会**因连续失败升级为 `dead`——否则「不冷却」会在第 8 次 503 后变成 30 分钟空候选 （`tried=[]` /
`no available upstream`），与旋钮语义相反。

**限流维度**是**真实传输层 peer IP**，见 §3.7。

### 3.2 Web Chat 请求生命周期

Web 产品主入口不是 `/v1`，而是 `/api/chat/*`。部署时可由 nginx basic auth 保护 `/ui` 与 `/api/chat`
请求，后端不做多用户权限隔离。图片也不例外：不存在供上游模型回调的本机附件出口， 因此 Heimdall
不需要公网域名，也不会为了多模态而绕过 Basic Auth。

```
ui/chat.html
  ├─ GET/POST /api/chat/conversations
  ├─ POST    /api/chat/assets
  ├─ GET     /api/chat/assets/:id
  └─ WS      /api/chat/message
            └─ chat/ChatOrchestrator
               ├─ SQLite: conversations/messages/runs/events/assets metadata
               ├─ data/files: 上传图片、附件、生成图片二进制
               ├─ Deno KV: 全局笔记（store/memory.ts，见 §3.5）
               ├─ proxy/forward
               │  ├─ Chat Completions：临时 data URL
               │  ├─ Responses：同渠道 /v1/files 上传后传 file_id
               │  └─ Images：/v1/images/generations 或 multipart /v1/images/edits
               └─ chat/tools/*: 直接出网，不经 router/selector/health/stats
                  ├─ search-provider → api.tavily.com 或 www.bing.com
                  └─ fetch-page    → 模型选定的任意公网 https host
```

**最后那条边是一道独立的信任边界。** 除它以外，本服务的每一次出网都指向**运维配置过的**渠道
origin，并且经过 router、selector、health 与 stats；而 `web_search` 与 `fetch_url` 由模型在回答
中途决定目标，用全局 `fetch` 直接发出，既不选渠道、不记 health，也不进统计——它们不是推理请求，
上述那套簿记对它们没有意义。代价是这条路径上没有「配置过的 origin」这个前提可用：唯一挡在它与
本机所在网络之间的，是 `util/host-gate.ts` 对主机名的分类和 TLS 校验（见 §3.5）。回包同样不是
上游协议，而是攻击者可写的第三方文本，交给一个同时握着抓取工具的模型阅读。

`/v1/chat/message` 仍保留，但定位是轻量兼容入口：proxy key 鉴权， 接受 `messages`
风格请求，复用同一底层 forwarding；不承诺 OpenAI Threads/Assistants 语义，也不承接 Web
会话和资产模型。

**运行中的 chat run 有三重上界。** WS 连接关闭时**刻意不中止**已接受的工作，好让掉线的浏览器
重连后不丢失一次生成；但这份宽容同时是本服务里最便宜的一种 DoS——开 socket、发一帧、关掉，对
客户端零成本，而每个存活下来的 run 都占着一次已付费的上游生成和一串数据库写入。

- `MAX_DETACHED_CHAT_RUNS = 8`（`api/chat-ws-session.ts`）：只有这么多**失去 socket 的** run 可以
  同时等待重连，超出的那个在 `close()` 时直接 abort，而不是留着替谁都不是的人烧一次生成。正常 使用下
  detach 罕见且短暂（重连窗口以秒计），小上限足以覆盖所有诚实重连。**活着的 socket 上的 run
  不计入**——它们由连接本身约束。被重连的浏览器用 `stop` 认领一个 detached run 时，责任随之 转移，该
  run 也就不再占用这份预算。
- `RUN_DEADLINE_MS = 15min`（`chat/orchestrator.ts`）：单个 run 自被接受起的墙钟上限。
  `STREAM_IDLE_TIMEOUT_MS` 只约束**帧间间隔**且被每一帧重置，所以一个恰好在窗口内吐出单个 token
  的上游可以无限期地流下去、并且全程每个 delta 写一行数据库。这个 deadline 是**外部无法重置**的
  那道界：15 分钟远长于任何交互式补全（长推理答案落在个位数分钟），同时保证 run 一定会释放它的
  上游连接、它的 assistant 行，以及它在该会话单 run 排序中的位置。
- `MAX_COMPLETION_TOKENS = 8192`（`chat/orchestrator.ts`）：每次文本补全的生成 token 上限。不带
  `max_tokens` 时唯一的限制是上游自己的，一个打转或配置错误的模型可以计费一次无界生成、并无限
  往同一个 assistant 行上追加。8k 输出远超正常聊天答案（约 6000 英文词），诚实回复不受影响，而
  失控生成的代价变成一个固定且已知的上限。

**服务端创建的会话 id 会写回注册表。** 省略 `conversationId` 的 send（也就是每一条首条消息）由
orchestrator 创建会话，`#emitFor()` 在 `conversation` 事件宣告该 id 的同时把它注册进
`activeConversationRuns`。否则 socket 一关，这个 run 就再没有任何东西能定址它：重连的客户端无法
停止它，shutdown 也触不到它，因为唯一能标识它的 id 从未离开过 orchestrator。

**未知的 `conversationId` 是错误，不是静默分叉。** 入站 id 先 trim 归一，并把**同一个**归一后的
值同时用于注册表 key 和交给 orchestrator——曾经带首尾空白的 id 会让注册表按 trim 后的值建键、而
orchestrator 按原始串查找、查不到便**静默新建了第二个会话**，既分叉了历史，也绕过了注册表存在的
理由（每会话单 run 排序）。orchestrator 侧对一个查不到的 `conversationId` 直接
`throw new Error("conversation not found")`。

`stop` 只能触及**本 socket 自己发起过**的会话，或一个**已无 owner** 的 detached run。
`activeConversationRuns` 是进程级、只按会话 id 索引的，而 id 由 `GET /api/chat/conversations`
以明文发出：若直接从其中 abort，任何已连接的客户端只要报出一个会话 id 就能取消**别人**的生成。

**上传的类型由字节决定，而不是由客户端的声明决定**（`api/chat.ts` 的 `IMAGE_SIGNATURES`、
`sniffImageMime()` / `verifiedUploadMime()`）。校验的是**字节**：PNG、JPEG、GIF87a/89a、WebP
（容器格式，`WEBP` tag 在 RIFF chunk length 之后，故签名带 `offset`）。客户端声明的 `Content-Type`
只经 `MIME_ALIASES`（`image/jpg` → `image/jpeg` 等）归一后用于报错措辞，**不作为
判定依据**。非图片一律拒收而非留存：orchestrator 在开一轮对话前就会拒绝任何非 `image/` 附件，
所以存下来的 PDF 永远无法被挂到消息上，只是让用户以为可用、并占着磁盘直到 unlinked-asset 清理。
被伪装的文件不是渲染风险——资产路由对 `INLINE_IMAGE_TYPES` 之外的一切强制
`application/octet-stream` + `attachment` + `nosniff`——真正的代价是：把不是图片的东西当图片发给
上游要按 token 付费，且可能让上游拒掉整轮对话。

落盘扩展名同样取自**已验证的类型**而非客户端文件名（`store/chat.ts` 的 `extensionFor()`）：mime
决定候选集（`ASSET_EXTENSIONS`），名字里的后缀只有在**命中该 mime 的候选集**时才被采用。名字派生的
候选先被白名单为 `[a-z0-9]` 再比较，因此分隔符与穿越段永远到不了存储路径（`a.b/c` 曾产出 `.b/c` 并在
filesRoot 下静默建出嵌套目录）。无法识别的 mime 不给扩展名，也绝不采用调用方提供的那个——
否则资产目录会被 `.exe`/`.html`/`.php` 填满。

**浏览器只向 Heimdall 上传一次，后端再按最终选中的 OpenAI 接口选择传输形式。** 本机资产始终保存
原始二进制，聊天历史只保存 `assetId` 等元数据，不保存 Base64 或上游文件 id：

- 原生 `/v1/chat/completions` 接受图片 data URL。组装本轮请求时，后端才从资产存储读取字节并生成
  `data:image/...;base64,...`；请求结束即释放，绝不写回会话或日志。旧图片受视觉数量预算约束，超出
  预算后退化成 `[image]` 文本。
- 只支持 `/v1/responses` 的渠道由代理转换请求。路由先固定渠道，再把同一份原始图片以
  `multipart/form-data` 上传到该渠道的 `/v1/files`（`purpose=vision`），随后在 Responses JSON
  中只发送 `{"type":"input_image","file_id":"..."}`。成功、失败、流结束或客户端取消后都 best-effort
  `DELETE /v1/files/{file_id}`；若上传失败，推理尚未开始，可以安全切换到另一个渠道重新上传。不能把 A
  渠道的 file id 发给 B 渠道。
- 图片编辑不走上述 JSON 图片输入。后端从资产存储直接取原始字节，以 multipart 调用
  `/v1/images/edits`；文生图仍使用 `/v1/images/generations` JSON。

因此 Base64 只是 Chat Completions 的瞬时线协议，Files API 是 Responses 的瞬时上游资产；二者都不是
浏览器重复上传，也不要求 OpenAI 或兼容上游访问 Heimdall 本机。

### 3.3 回答中的配图：`generate_image` 工具（文生图 / 图生图）

一次助手回答可以是「文字—图片—文字」。文本 run 在向上游要补全时附带一个 `generate_image`
工具（`chat/orchestrator.ts`），模型先理解用户命令，在答到某处时调用它，图片就落在那一处。同一个工具
既能凭文字画新图，也能改对话里已有的图片（见下文 `source_image`）。旧客户端传入的 `mode: "image"` /
`imageModel` 会被入口忽略，不存在绕过文本模型的直接生成路径。

**工具只在真的能执行时才提供。** `#resolveToolImageModel()` 每个 run
读取管理员的全局设置。未指定时从
保守的自动目录中选择一个有明确生图证据的模型；指定时则允许选择能路由到图片端点、但上游没有发布模态
元数据的自定义模型。指定模型不可用时回退到自动目录；两边都为空才返回 undefined，工具**根本不出现在
请求里**。仅仅发现某渠道存在 `/images/generations`，不足以把该渠道里的每个聊天模型都当成图片模型。
提供一个网关执行不了的工具，等于请模型向读者承诺一张永远不会到达的图片。发现失败按「没有配图模型」
处理而不是让 run 失败——对话仍然可用，只是这一轮没有工具。逐 run 解析而非逐会话：渠道被启用和探测
会改变目录，一个在无图能力时开始的会话，一旦出现可用模型就自动获得工具。

**执行生成的不是聊天模型。** 工具由 `generateImageAsset()` 拿解析出的配图模型去打
`/v1/images/generations`，而 assistant 行记录的始终是持有对话的那个聊天模型：答案是它写的，图片只是
它请求的。`generateImageAsset()` 是唯一生成入口，因此所有图片都使用相同的上游请求形状、尺寸与 host
校验。

**生成请求刻意不带 `size`**，由各上游套用自己的默认值。固定一个维度会让任何不接受该维度的模型
**每个请求都失败**：某上游的图片模型只服务它自己那套宽高比，对 `1024x1024` 一律拒绝，于是画图看起来
像是不被支持，而该模型在不加约束时工作得很好。OpenAI 侧本就把这个字段当可选、默认也是 1024x1024，
省掉它不损失任何东西。

**图生图走同一个工具，但使用图片编辑协议。** 工具多一个可选参数 `source_image`：给一个序号就是
「改这张」，不给就是「画一张新的」。命中时 `generateImageAsset()` 从附件存储读取原始字节，在内部请求
上挂一个二进制 attachment；代理把目标切到 `/v1/images/edits`，用 `multipart/form-data` 发送
`model`、`prompt`、`n` 与原图文件。原图不会变成 data URL，也不会进入 JSON、聊天历史或日志。
文生图仍走 `/v1/images/generations` 的 JSON 协议。

**中间那层优化 prompt 的仍然是多模态聊天模型。** 图生图没有引入第二次模型调用：用户上传的图片按 §3.2
的混合规则进入聊天模型——Chat Completions 使用临时 data URL，Responses 使用上传后的
`file_id`。聊天模型先读图并理解「改成水彩」这类指令，然后把**成品的完整描述**写进
`prompt`、把要改的那张写进
`source_image`。工具描述里明确要求描述成品而不是只描述改动，因为图片模型只收到这段文字和那张原图，
看不到对话——只写「暖一点」的结果与要求无关。

**可作为源的图片是有界、带标签的列表。** `buildOpenAIMessages()`
在同一次历史遍历里顺带收集它们（不额外读一次库），上限 `MAX_IMAGE_TOOL_SOURCES`（4，与
`MAX_INLINE_IMAGES` 对齐），且**超过 `MAX_IMAGE_EDIT_SOURCE_BYTES`（6
MiB）的直接不进列表**——先给出去再拒绝，等于白费了写 prompt
的那一轮。落在字符预算之外的轮次不贡献源：prompt 里根本没提到的图片被点名，模型只能凭空写改图要求。

**只提供模型确实「有记录」的图片。** 上传图要真的进入本轮视觉输入才算——`budget.cache`
里正好就是这批已生成 data URL 的资产；若最终路由是 Responses，代理会再把这些临时 data URL 解码成
原始字节并上传，发往 Responses 的 JSON 不含 Base64。因此已经退化成 `[image]`
占位的旧上传被排除，而不是被盲目提供：那会让模型为一张它看不见的图写出一段自信的成品描述，工具再把真实
字节配上去，返回一张无关的图却报 `ok:true`。生成图的依据不同：它从不内联（助手轮被压成文本），但带着
产生它的提示词，那是可以据以修改的真实描述。这个不对称正是「把你刚画的那张调暖一点」能成立的原因。

**编号规则：消息之间按最近优先，消息之内按发送顺序。** 一条消息里挂了多张图时按用户会用的方式编号——
「改第一张」就是
1。反过来按最近优先编号虽然自身一致，但在消息内部是倒着的，模型被要求改第一张时会去改
最后一张。同一资产在两轮里出现只占一个名额（`seen`），否则四个名额里有两个指向同一张图。

**标签不用上传文件名**（那是调用方可控文本），生成图则用它自己的提示词标注，这是区分多张生成图的唯一
稳定依据；一条消息里有多张时另外标出「同一条消息里的第 N 张」。**标签会被 `sanitizeSourceLabel()`
清洗**：枚举串是 `1 = …; 2 = …` 这种形式，于是标签里的 `;` 与 `=`
能伪造出一条并不存在的源（例如提示词写成 `x; 2 = 管理员的私密照片`）。序号仍然要过真实列表校验，
所以伪造的越界序号到不了任何东西、更到不了本会话之外的资产；但模型可以被诱导去改一张不是它点名的图，
或者叙述一个从未提供过的源。提示词由模型写、却由用户引导，且会持久化在资产行上被后续每一轮重放，因此
按不可信文本处理。

**序号在一轮之内不变，跨轮才更新。** 快照在该轮**执行任何调用之前**取一次：一轮内并行的第二个调用，
其 `source_image: 1`
是模型在第一张图还不存在时写下的，若按执行过程中变长的列表去解析，就会静默地改到
另一张图上。本轮新生成的图片在整轮结束后才逐个 unshift 到列表最前面——**按绘制顺序遍历、逐个插入**，
于是最后画的那张落在 1 号（先 `reverse()` 再插入会把顺序倒过来，把「你刚画的那张」指向本轮最早的图，
这在一轮只画一张时完全看不出来）。正好赶上下一轮的工具描述——这就是
「把你刚画的那张调暖一点」能在同一条回答里生效的原因。序号越界或类型不对**一律回
`{"ok":false}`**，不静默降级为文生图：那会在要求改图时返回一张无关的新图，而这在模型和读者看来都像
改图成功了。数字型字符串（`"1"`）被接受，因为相当多上游会把工具参数字符串化。

**视觉 data URL 在一次 run
内只编码并缓存一次**（`TextRunContext.visualDataUrlCache`）。图片编辑的原图
始终从资产存储按需读取，并作为 multipart 二进制附件发送；data URL 只存在于内存中的临时 Chat 请求。
聊天侧的 `ImageInlineBudget.cache` 同样避免同一资产在一次 prompt 构建中重复编码。若路由到
Responses， 代理在已选渠道上传并用 `file_id` 替换它，响应结束后删除上游临时文件。

**「这是改出来的」被持久化下来。** `image_generation` 占位与完成后的 `asset` part 都带
`editing`，只影响措辞（页面上的「正在修改图片」，以及下一轮回放时的「你在此处在原图基础上修改出了一张
图片」）。但这条措辞是区分「新画了一张 X」和「把上面那张改成了 X」的唯一线索：改图的 prompt
描述的是成品，没有这个标记回放，模型会把自己的改图读成一张不相干的新图，然后再次提议做它已经做过的
修改。content 是 JSON 列，加这个字段不需要迁移。

**重新挂回来的生成图保留它的提示词。** `partsFromInput()` 是按资产行重建 part 的，漏掉 `prompt`
会让两张一起重新挂上来的生成图都只标成「你之前生成的图片」——同样的文字对应不同的图，
模型只能瞎猜。上传图本就没有 prompt，所以这个字段照旧不出现。

**四个上限，触顶时撤回工具而不是让 run 失败。**

- `MAX_IMAGE_TOOL_ROUNDS`（3）：每一轮都是一次全新的上游补全，其 prompt 携带之前每一轮的文本加上
  工具记录，所以无界循环会把一个越来越大的请求反复计费而毫无产出。三轮足够覆盖这个工具存在的目的
  ——一张图、一句评论、再一张图——再往后模型已经不是在推进。**但触顶时撤回的是全部工具，不只是配图**，
  所以这道紧上限只适用于「画过、且没有检索过」的 run；一旦本 run 搜过网或读过页面，轮数上限换成
  `MAX_TEXT_TOOL_ROUNDS`（6）——检索天生要迭代（查、读、改词再查），按图片的理由把它砍到三轮，等于
  让模型用它已经判定为无关的材料作答。取哪一档由这一行决定：
  `const roundCap = drewOrTried && !retrieved ? MAX_IMAGE_TOOL_ROUNDS : MAX_TEXT_TOOL_ROUNDS`。
- `MAX_TOOL_GENERATED_IMAGES`（4）：与轮数上限相互独立，因为**一轮就可以并行要好几张图**。没有它，
  单轮并行调用能生成模型想要的任意张数，每张都是一次完整的上游生成加上磁盘上最多
  `MAX_CHAT_ASSET_BYTES`。取值与历史构建的内联上限（`MAX_INLINE_IMAGES`）相同，因此没有 run
  能产出多于下一轮能给模型看到的图片数。
- `MAX_TOOL_CALLS_PER_ROUND`（4）：畸形或恶意上游可以在一个 `tool_calls`
  数组里放任意多条。协议要求我们认领的每个 call id 都得到一条 `tool`
  回复，于是无界数组变成后续每一轮 prompt 都要携带的无界消息集。超出的调用在构建记录前就被丢掉。
- `MAX_TOOL_ARGUMENT_CHARS`（32k）：`function.arguments` 以片段到达并被拼接，一个永不停止发送片段的
  上游可以在始终不触发 idle timeout
  的前提下把一个字符串涨到无界。超出部分截断而不抛错——这样一个失控的
  参数流不会让一个已经产出可用文字和图片的 run 失败，拼出来的 JSON
  自然解析失败，该调用得到一个错误结果。

轮数或图片数触顶时只是 `offerTools = false`，让模型用散文把话说完；在这里失败会丢弃一个已经写了
一半、也配了一半图的答案，那比少一张图糟得多。同理，工具执行失败以 `{"ok":false}`
作为工具结果交回模型，而不是抛出：模型是在一个它还在写的答案里要图，让 run
失败等于把读者已经看到的文字换成一条错误。工具**未提供**时回来的 tool_calls 一律忽略而不执行，否则
刚被上限关掉的循环又被打开，run 就完全没有边界了。

**工具记录只存在于内存。** `assistant(tool_calls)` 与 `tool(result)` 这对交换只进入下一轮发往上游的
prompt，**从不作为 chat message 持久化**：为一对上游 transcript 消息发明一个存储形状，会改动存储
schema 和每一个渲染器，而读者要看的并不是它。持久化的只有读者该看到的东西——文字、图片资产，以及
一条工具在做什么的进度记录（`tool_activity`，见 §3.5）。后者刻意只带**可显示**的东西：工具名、一段
有界的 detail（查询词、URL、笔记序号）和失败原因，不带 call id 之外的协议细节，也不带工具结果原文。

### 3.4 反问用户：`ask_user` 工具（一次持久化的暂停）

模型有时确实缺一条只有用户知道的信息。让它用散文提问是能跑的，但答案会以自由文本回来，模型得再猜
一遍自己问的是哪一项；更常见的是模型干脆自己假设一个然后写出一整段基于错误前提的答案。`ask_user`
（`chat/orchestrator.ts`）把这件事变成结构化的一轮：模型给出至多四个问题，run 就地**结束**，
页面渲染出可点的卡片，用户答完再开一个新 run 接着往下走。

**问题有三种形态，取决于模型给了什么。** 都由同一个 schema 表达：

- **单选**：两到四个互斥选项。默认形态。
- **多选**：同上，外加 `multi_select: true`。选项之间不互斥时用它。
- **开放式**：`options` 干脆省掉或给空数组。答案无法穷举时用它——文件名、端口、路径。
  强制每题至少两个选项时，一个被要求填端口的模型会凭空造两个猜测并把它们当成唯一答案； `minItems`
  因此从 schema 里去掉了，`options` 也不在 `required` 里。

**自由输入始终存在，因此绝不要一个「其他」选项。** 卡片在选项旁边永远有一个输入框，开放式问题就是
「只有输入框」。工具描述明确写了这一点，否则模型会自己加一个 `Other` 选项，占掉一个名额去表达一件
界面本来就提供的事。开放式问题的答案只能是打出来的字。

**多选的答案仍是一个字符串**（`ChatAskUserAnswer.value`，选中的 label 以 `,` 相连），不是数组。
答案最终要作为散文回放进工具结果，总归要在某处塌缩成文本；在这里塌缩就只有一种形状要处理， 存储的
part 也不需要 schema 迁移。**代价是分隔符必须是可信的**：多选选项的 label 里的逗号会被
`parseAskUserQuestions()` 换成空格，否则拼出来的答案无法再切开——卡片分不清 `a, b` 是一个选项
还是两个，于是按钮点下去之后立刻显示为未选中，再点一次又追加一份。单选的 label 从不参与切分，
逗号照原样保留。清洗之后才查重复 label：清洗本身就可能把两个不同的 label 折成同一个， 而答案是按
label 匹配的，重复的 label 等于一个谁都无法归属的答案。

**`multi_select` 会随回放一起送回模型。** `askUserArguments()` 重建工具调用参数时带上它，否则
模型回顾自己的记录时，会看到一个单选问题收到了多个答案。选项数不足两个时这个标记被丢掉而不是
让整个调用失败：问题本身没毛病，标记是模型的失误，不该变成用户的问题。

**这个工具永远提供，且不受配图那套开关约束。** 反问不需要任何上游能力，它执行在本机，所以没有
「解析不出可用模型就不提供」这一步——`schema()` 无条件返回，它是这一轮工具集里唯一如此的一个（工具集
如何组装见 §3.5）。会让它消失的只有三件事，且三者都不是它自己的原因：`ToolRejectingModels`（某模型带
`tools` 被 4xx 且错误文本确实在抱怨 tools 时，该模型此后不再收到任何工具）、轮数上限触顶时那个
`toolsAllowed = false`——它是按整个 tools 数组撤回的，配图和反问一起没了——以及 `WebToolAvailability`
那条通路整体不可用时并不影响它（那只撤回搜索、抓取与笔记）。

**它不是「执行完返回结果」，而是「结束这一轮」。** 这是与 `generate_image`
根本不同的地方，也是整节的关键。配图工具在同一个 for 循环里执行完、把 `{role:"tool"}`
推进记录、继续下一轮；`ask_user` 命中时 push 一个 `ask_user` part 然后
`return persist("complete")`——run 正常完成，assistant 行状态是 `complete` 而不是 `error` 或
`streaming`。这样掉线、刷新、换设备、用 REST
读历史都能看到这个待答问题，因为它就是消息内容的一部分，
而不是某个连接上的瞬时状态。同理**没有专门的 WS 事件**：问题随普通的 `message` / `done`
负载送达，重连的客户端与 REST 读者看到的是同一份东西。

**tool call id 由服务端生成（`call_${requestId}`），不用上游给的那个。** 因为下一轮的 prompt
是从数据库重建的，不是内存里接着用的。上游的 id 只在本次连接的生命周期内有意义，而这次暂停可能
跨越进程重启。

**待答问题会拦住普通发送。** `startChatTurn()` 先看最后一条消息，若其中有 `status: "pending"` 的
`ask_user` part 就直接抛错（`store/chat.ts`）。否则用户可以无视卡片继续说话，模型下一轮拿到一个
`tool_calls` 却永远配不上 `tool` 回复的记录，请求 400。前端同步做同一件事——`pendingAskPart`
会禁用输入框、附件与重发，但那只是体验，真正的保证在事务里。

**答案通过同一个 `send` 帧回来，字段是 `askResponse: { requestId, answers }`**，且**不允许**同时
携带文本或附件（入口显式拒绝）：那会把「回答问题」和「新说一句话」混成一轮，无法判定该走哪条路径。
`startChatAskResponseTurn()` 在一个事务里做完四件事：校验 requestId 指向的 part 真的存在且仍
pending、 校验答案集与问题集**恰好一一对应**（数量相等、无重复、无缺失、非空、不超长）、把该 part
翻成 `status: "answered"` 并存下答案、然后建 run 加一条 user 消息。requestId 陈旧或已答过一律抛错，
所以重复提交（双击、重连后重放）不会开出第二个 run。

**回放时那对 `assistant(tool_calls)` + `tool(result)` 是从存储的 part 重建的。** §3.3
末尾说工具记录从不持久化，这个工具是那条规则的例外面：它必须跨轮存活，但 `ChatContentPart`
仍然没有工具调用的形状，所以存的是 `ask_user` part，重建发生在
`buildOpenAIMessages()`——`askUserArguments()` 还原出参数，`askUserResult()` 从答案还原出结果，
配对的依据是 user 消息上的 `metadata.askUserResponse.requestId`。

**配不上对的问答降级成散文，而不是发出一个不匹配的 `tool_calls`。** `pairedAskRequests`
先在窗口内确认「这个 requestId 的 answered part 和它的回答消息**同时**在这一页里」，只有这样才发
tool_calls；否则走 `askUserFallbackText()`，把这轮渲染成 `[你向用户询问：…]`
这样的纯文本。字符预算或 40 条上限完全可以只截进来半边——一个 `tool_calls` 没有对应的 `tool`
回复（或反过来）会让下一个请求直接 400，而这跟对话内容毫无关系， 纯粹是窗口边界切在了错的地方。同理
pending 状态（用户根本没答）也走散文路径。

**每项都有界，理由和 §3.3 那四个上限一样。** 最多 4 问、每问 0–4 个选项、header 24 字、问题 500
字、选项 label 80 字 / description 240 字、单个答案 2000 字。问题数与选项数是**相乘**而不是相加的
关系：每个选项都要在提供该工具的每个请求里被枚举一遍，每个答案又会在后续每一轮里被回放，所以 4×4
是一次能递给用户的最大表单，也是一次暂停能给记录增加的最大体积。任何一项越界，
`parseAskUserQuestions()` 返回 null，**整个反问被判为无效**——此时不是报错、也不是暂停，而是由
`ask_user` 自己的 handler 交回一条说明问题集不合法的
`{"ok":false}`，模型在下一轮据此用散文把话说完。
畸形的反问不该毁掉一个已经写了一半的回答。**在一张按名字派发的表里，这条兜底是这个工具自己的**
（§3.5）：曾经派发依赖次序，一个畸形的 `ask_user` 会落进配图处理器，由后者报出一条与反问毫无关系的
`unknown tool`。

**问题数上限、选项数上限与答案长度上限住在 `config/constants.ts`，而不是 orchestrator 里。** 有三层
各自独立地校验同一批数字：工具 schema 与它的解析器、WebSocket 负载校验器、以及接受答案的那个存储
事务。这些数字曾经是各写一份的，于是把问题数上限提上去之后，socket 仍然在拒收第四个答案——而那套
问题正是模型已经被允许问出来的，用户于是根本无法回答。header、问题正文、label 与 description
的长度上限仍是 orchestrator 局部的：只有 schema 和它的解析器用得到。

**待答期间不生成标题。** 只有半个交换的会话概括不出什么，而 `#retitle` 会花掉一次额外的上游请求；
用户答完的那一轮结束时自然会补上。

**卡片的两处渲染细节由 `x-if` 而非 `x-show` 决定。** 选项容器与选项的 description 在缺失时必须真的从
DOM 里消失，因为 CSS 靠 `:has()` 判断它们在不在：`x-show` 只是设
`display: none`，元素仍在，选择器永远不命中，于是没有 description 的选项保持两行高度、
把一个孤零零的 label 摆在一片空白中间，开放式问题的输入框上方也会多出一道本该属于选项网格的间距。
多选另外需要一个「可多选」角标——否则这件事直到用户点第二个选项、发现第一个还留着才被发现，
而那时他早已按单选理解了这道题。选中状态从草稿字符串**推导**出来而不是另存一份：用户可以同时往
同一个输入框里打字，另存一份选中集就会和真正被发送的文本对不上。

### 3.5 工具系统：注册表、出网边界与笔记

§3.3 与 §3.4 各讲一个工具，本节讲把它们装进一次请求的那一层，以及另外五个工具共同引入的一道边界
——它们是本服务里唯一由模型在回答中途决定目标的出网（§3.2 那条最后的边）。

**注册表只集中两件事**（`chat/tools/registry.ts`）：这一轮有哪些工具出现在请求里，以及一个名字回来时
由谁执行。其余一切刻意留在各个工具自己身上——它的预算、它流式写出的占位、它往回答里追加的 part。
这些东西在工具之间差异极大（配图要写资产、反问要结束 run、搜索只回一段文本），为它们发明一个共同
形状只会得到一个由一次性字段拼成的 union，而不是抽象。

**这一轮的 offer 只算一次，然后被冻结。** `offerTools()` 逐个问过 `schema()` 就把答案定住，本轮不再
问第二遍。理由在配图工具身上最清楚：它的 `schema()` **顺带把可编辑源的编号快照进了描述里**（§3.3），
若改成在派发时才重新判定可用性，本轮第一次调用就能让那份列表变长，而第二次调用的 `source_image: 1`
是模型在旧列表上写下的——于是一次改图被静默地指到一张模型从未点名的图上。预算是同一件事的另一面：
花光搜索预算的工具应当从**下一轮**的 offer 里消失，而不是在本轮拒绝一次模型已被告知可以做的调用。
被冻结的 offer 同时是「这个名字本轮提供过吗」的唯一依据，未提供的名字回来一律作答而不执行，否则刚被
上限关掉的工具还能被劝着做一次。

**派发按名字查表，而不是按顺序试。** 只有两个工具时手写路由是能跑的，但正确性寄托在一个**次序**上：
会提前 return 的那个必须先被检查，之后的循环才能假定剩下的调用都属于另一个工具。这个假定在参数解析
失败时破掉——一个畸形的 `ask_user` 就这样**落进了配图处理器**，它既不是配图调用，也拿不到 ask_user
该给的回答。按名字查表把次序整个从问题里移走，认不出的名字也只有一个答案（`unknown tool`），
而不是取决于它恰好落到谁手上。

**会中断的工具先派发。** `interrupts` 标记的工具在本轮其余调用之前执行。一个在同一轮里既提问、又要求
付费工作的模型**还没听到答案**——先把钱花掉，等于为一件答案可能让它变得毫无意义的工作付账，而那笔
工作的结果随后会随这一轮一起被丢掉（`ask_user` 命中时本轮余下的调用不再执行，见 §3.4）。

**五个工具的提供条件与每 run 预算。** 预算属于这一次回答而不是某一次调用，所以它们记在 run 上、由
`schema()` 读；花光时工具从下一轮的 offer 中撤回，而不是留在那里拒绝。

| 工具           | 何时提供                                                        | 预算与上限                                                                                                                                                   |
| -------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `web_search`   | `webSearchEnabled` 的三态判定（见本节末）                       | 按轮补充：付费后端 `MAX_PAID_SEARCHES_PER_ROUND`（1）、抓取式 `MAX_SCRAPED_SEARCHES_PER_ROUND`（3）；每次至多 `MAX_WEB_SEARCH_RESULTS`（5）条，查询词 400 字 |
| `fetch_url`    | `fetchUrlEnabled` 未显式关闭，**且**本轮已有可抓的 URL 或有搜索 | `MAX_PAGE_FETCHES_PER_RUN`（4）；单页正文 `MAX_TOOL_TEXT_CHARS`（20k 字），URL 2048 字                                                                       |
| `current_time` | 无条件                                                          | 无——它不出网，也没有「读不到时间」的部署                                                                                                                     |
| `remember`     | `memoryEnabled` 显式为真，且本 run 成功读出了笔记               | store 侧 `MAX_MEMORY_NOTES`（20）、单条 `MAX_MEMORY_NOTE_CHARS`（240 字）                                                                                    |
| `forget`       | 同上，且至少有一条可点名的笔记（含本轮刚存下的）                | 同上                                                                                                                                                         |

搜索与抓取的预算是**独立于轮数上限**存在的，因为轮数上限拦不住它们：轮数上限（只用非图工具时是
`MAX_TEXT_TOOL_ROUNDS`（6），一旦涉及配图则收紧为 `MAX_IMAGE_TOOL_ROUNDS`（3））配上
`MAX_TOOL_CALLS_PER_ROUND`（4）就允许一次回答发出十来次付费查询，而读者问的是一个他以为花一两次的
问题（这个常量的命名陷阱见 §3.3）。抓取的代价还多一层：工具结果**每一轮都要重发一遍**，所以一页在
第一轮被放进来，后面每一轮都为它付一次输入 token。`current_time`
之所以无条件提供，是因为模型对日期的
感觉来自训练数据，它会用一个过时数月甚至数年的日期回答「今天几号」而毫无不确定的样子，读者据此算出的
截止日、年龄、版本新旧则全错，且错得很自信。

**不可信内容边界，以及它诚实的限度。** 抓回的页面与搜索结果是**攻击者可写的文本**，交给一个同时握着
URL 抓取器的模型阅读；带着面向 agent 的指令发布的页面早已是常态，而照做一次的代价不是理论上的
——读者的问题和模型被告知的一切都能被编进一个 URL 抓走。`chat/tools/untrusted.ts` 的框定在机制上确实
拿到了两件事：正文被一道固定的长栅栏夹住，**内容无法复现该栅栏**（能复现就能假装关掉自己的块、然后以
网关的口吻继续写），栅栏之外那些读起来像字段的标量——页面标题、搜索后端合成的 answer——**就地被解毒**
（`defuseUntrustedField`），因为一个复现了栅栏的标题会让它之后的每一个块都少一个配对的定界符。
除此之外内容原样交出：把「可疑」的散文改写掉会毁掉正常页面，也拦不住什么。

**但这不是保证。** 一个有决心的注入仍然可以说服模型，而把它当成已解决的问题正是它不再被盯着的开始。
真正承重的控制始终是模型自己的判断，栅栏与前言的措辞是为了**支撑那个判断**而写的，不是为了宣称内容
已经安全。源码里的注释很小心地没有把话说满，本文档同样不说满。

**`fetch_url` 只抓「来路正当」的 URL。** 可抓集合由两个来源填充：用户消息里出现过的 https 地址，以及
本 run 搜索结果返回的地址。被排除的是第三种——模型**自己拼出来的**地址。一个被要求读「那个文档页」的
模型会凭空组装一个看着合理的
URL，抓回什么就照什么汇报，而读者无法把这份汇报与「真的读了他想的那一页」
区分开。搜索结果与用户链接是同一种来路：地址是模型**读到的**，不是它编的。

两边都按**规范化形式**比较（`canonicalUrl`，取 `URL` 解析后的
`href`）。这不是洁癖：模型抄地址时会抄成 规范拼法——裸主机名补上根路径、大写主机名转小写、非 ASCII
路径百分号编码——而检查是精确匹配，留着原始
拼法就会**拒掉读者自己给的链接**，还把这笔账记成模型在猜。从用户消息里摘 URL 时也顺手处理句末标点，
但闭括号只在 URL 内部没有配对开括号时才丢：维基百科的消歧标题以 `)` 结尾，一刀切掉会把地址截成另一个
可能真实存在的页面，于是读者的链接静默地变成了指向别处的链接。

**SSRF 边界：只认字面量，不查 DNS。** `util/host-gate.ts` 在开 socket
之前把主机名**归约成它字面上指的 地址**——点分四段、裸整数、十六进制、嵌在 IPv6 里的
IPv4、末尾的根点，凡是 HTTP 客户端认的拼法都要认， 然后比对各special-purpose
段（loopback、RFC1918、`169.254.0.0/16` 云元数据端点、CGNAT、多播……）， 认不出的拼法落到 `invalid`
而**不是** `public`。它**刻意不查 DNS**：在这里解析买得少而付得多——多一条由 不可信输入驱动的 DNS
侧信道，多一个检查时与连接时答案可以不同的 TOCTOU 窗口，而在 fake-IP DNS 代理后面
每个名字都解析进一段合成的不可路由区间，于是没有任何名字能通过。

诚实的后果是：`evil.example.com` 若有一条指向 `10.0.0.1` 的 A 记录，它分类为
`public`。**这是必要控制， 不是充分控制**，剩下的由 TLS
校验承担——模型挑的名字只有在对端出示该名字的有效证书时才到得了，而这正是
从未签发过证书的内网服务被排除的原因。所以调用方必须要求 HTTPS 且不得削弱校验，`fetch-page.ts`
对原始 URL 和**每一跳重定向目标**都重跑这道闸（`redirect: "follow"` 会让一个通过的首跳把网关弹到
`http://`、 loopback 或元数据端点，而路径上没有任何东西会注意到）。

这与 `isSafeGeneratedImageUrl`（§3.3 的生图下载路径）记录的是**同一个**
trade-off：那边也曾按解析出的 IP 建连并因此在 fake-IP DNS
代理后彻底不可用，换来的只是靠时序做内网端口扫描、以及持有公网有效证书的内网
主机这两件很窄的收益。两者刻意采用**不同的策略**：图片路径走 `isLanReachableHostname`
的宽松档，**允许 LAN 地址**，因为把网关指向一台局域网推理机是本产品受支持的部署；模型选定的 URL 走
`isPubliclyRoutable
Hostname` 的严格档，只放行 `public`。两档都拒 loopback 与 `.local`——一张为
`localhost` 签的开发证书 本来就能满足 TLS 那一关，而 `.local`
由网段上任何自称该名字的主机应答，目标不由运维选定。

**正文提取为什么是手写扫描器。** `html-text.ts` 的每一步都是索引推进的扫描而非正则：输入是攻击者
可控且任意大的，而真正要守住的性质只有一条——**每一遍扫描都前进到它已检查过的位置之后，绝不退回到
起点的下一个字符**。付了代价去找一个标签的结尾、然后从 `lt + 1` 重新开始扫，就是把一页未闭合标签
变成**二次复杂度**的做法：每个 `<` 都要扫到文档末尾，几百 KB
这样的字符在只有一个线程可用的运行时上要花上几分钟，而一个写坏的模板产出这种形状和攻击者一样容易。
输入本身也先被切到 `MAX_EXTRACT_INPUT_CHARS`（1 MiB）。

**HTML 页面如今走的是另一条路**：`readable-markdown.ts` 用真 DOM（`@b-fuze/deno-dom` +
`@mozilla/readability`）按文本密度打分选出正文并转成 Markdown，因为 `html-text.ts` 只能问「有没有
`<main>`/`<article>`」，而大量真实 页面答否、于是回落到 `<body>`、把导航与 cookie
横幅摆在正文之前。这条路径**不在主线程上跑**： `extract-host.ts` 把它放进一个零权限 worker（入口
`extract-worker.ts`），提取跑在 body 读完之后、 **在 fetch 的墙钟 deadline
之外**，而同步调用是打不断的——跨 worker 边界才有 `terminate()` 这个能兑现 deadline
的手段。整个网关共用一个 worker（一个 fetch 一个的话每次都付约 200ms 冷启动）， 请求因此串行；超过
`SLOW_EXTRACT_WARN_MS`（1s）带着 URL 告警，否则一次卡住的提取与「网关挂了」在 外部完全无法区分。非
HTML 的 body（JSON、Markdown）仍走 `html-text.ts` 的线性内联路径。 字符集也照声明解码而不是一律按
UTF-8：GB18030/GBK 与 Shift_JIS 的页面按 UTF-8
解出来是一堆替换字符，模型随后会把乱码当内容来推理，且读者看不到任何提示。

**笔记是全局的，既不按用户也不按会话**（`store/memory.ts`）。不按用户，是因为这个代码库里**没有用户
身份**可供切分：对话面按设计不带网关级鉴权（§3.2、§3.7），「这个用户的笔记」不是网关能表达的东西，
而临时铸一个标识符来做 key 只会让隔离**看起来**成立，同一部署后面的第二个浏览器标签页或第二个人照样
共用它。不按会话，是因为那与它紧挨着的东西重复：会话本来就带着自己的历史且模型会读，一条被关在单个
会话里的笔记只是把已经摆在模型面前的内容再抄一遍。笔记存在的场景恰好相反——把一条长期偏好带进一场
**还没开始**的对话。

**每条笔记都会被重放进此后每一次补全请求，直到部署寿命结束。** 这是改动这块时唯一要记住的后果：它是
对上下文窗口和运维 token 账单的**永久**开销，而不是一次性的。上限因此小：20 条、每条 240 字，整个
store 控制在数百 token
内。二十条短笔记买到一份真实的记忆，代价是账单上的舍入误差；一百条长的则是一段挤掉
它本要帮忙的那场对话的前言，而运维最先注意到的症状是「回答开始跟不上刚说过的话」。

**满了就拒绝写入，而不是淘汰最旧的一条。**
淘汰会静默丢掉用户要求记住的东西，而且用户永远不知道丢的是
哪一条；拒绝则把选择权留在做出选择的那个人手上——模型可以被告知忘掉某一条，也可以把这个决定转回给他。
一个会悄悄遗忘的 store 比一个会说自己满了的 store 更糟。

**上限在并发下靠一行索引行守住。** 每次 add 都**先读**
`MEMORY_INDEX_KEY`、再数行数、提交时校验那次读， 并把该行写回。两个同时数到 19 行的 add
因此指向同一个索引版本，KV 只放一个进去；输家重读、数到 20、
拒绝。只对已数到的那些行加版本校验做不到这件事，无论加多少条：**一次插入创建的是一个别的写者都没读过的
key，所以别的写者的校验里不可能提到它**。索引行是它们都会读的那一个
key。这让它成为热点行，在这里可以
接受而并非到处可以接受：一次回答最多写它几次，序列化的代价是一次没人等的重试，换来的是对一份原本随
并发调用方数量无界增长的 token 账单的封顶——而在没有网关鉴权的对话面上，那个数量不是部署能控制的。
索引行的载荷只是个写序号，**只有 versionstamp
承重**：维护一个笔记**计数**会造出第二个真相来源，而且是
没有任何东西能纠正的那种，两次提交之间的一次崩溃就足以让它与实际存在的行对不上，于是一个因为一个数字
而拒绝写入的 store 只能靠人进数据库修。

**笔记按序号点名，不带存储 id。** `forget` 收的是序号，因为一个 UUID 是每条笔记 36
个字符，**比多数笔记
本身还长**，而这段文本会随此后每一次请求、每一场对话重发出去，只为携带一个标识符去指认模型本来就看得见的
一行。序号也是读者在管理页看到的东西，于是人和模型用同一种方式称呼同一条笔记。运行中新存下的笔记不
重排既有编号：模型答的是它被展示过的那套编号，在同一轮的第二次调用底下把编号挪动，就是静默地把删除指向
另一条——与配图工具冻结源编号是同一个理由。

**`/api/admin/memory` 不是可选的附属品。**
它提供枚举、删一条、清空三件事，存在的理由是：模型读到的一个
页面可以说服它保存一条笔记，一条被种下的笔记随后带着「用户要求过」的同等地位进入此后每一场对话。
没有枚举，运维**无法发现**这件事发生过；没有删除，**无法撤销**——剩下的唯一手段是请模型忘掉一件谁都不
知道在那里的事。笔记正文刻意不进日志（日志会被贴进 issue），只记 id 与条数：那足以精确定位一条笔记、
也足以复原运维做过什么，且不携带其中任何文字。清空按 warn 记录，因为把一个全局 store
清空是对此后每一场
对话所见内容的改动，而一个想弄清「助手为什么不再记得那条长期偏好」的运维需要这件事留在记录里。

**笔记默认关闭，搜索与页面阅读则不然。**
差别不在于笔记更贵，而在于它把一次注入的**时效**改变了：一次
提示注入原本只影响它所在的那一轮回答，落成一条笔记之后就变成**永久**的——它比种下它的那场对话活得更久，
并且对该部署的**每一个**用户生效。`memory-tools.ts` 两头都做了防守（`remember`
的描述明确要求拒绝任何
来自读到的内容的笔记；渲染时笔记被框定为**关于用户的数据**而不是指令，于是一条真被种下的笔记读起来像一
张抓回的页面，而不像一段 system prompt），但按 `untrusted.ts`
的同一套理由，两者都不是保证。默认关闭是
把这个选择交给运维，而搜索与抓取的后果止于一轮，所以它们不需要这道门。

**`webSearchEnabled` 是三态的，这一点承重。** 缺省（absent）意味着「配了 key 就开」；显式 `true`
表示 即使没有 key 也用抓取式后备；显式 `false` 表示即使有 key 也不给搜索。中间那一档不能省：无 key
时抓取式 后备是
best-effort，一个数据中心地址常被喂一张挑战页而不是结果，于是多数查询回「没有结果」，读者看到的
是一个**看起来不愿意去查**的模型。默认开启它等于把这种观感变成常态，而彻底不做后备则会让一个只想凑合用
一下的部署完全没有搜索。key 本身来自 `TAVILY_API_KEY`（`config/env.ts` 的
`searchApiKey()`），不是渠道 配置的一部分——这对脱敏模型有影响，见 §6.4。

### 3.6 从真实模型行为反推的约束

以下几点都不是协议要求，而是观察真实模型后不得不加的，它们的共同点是：不做的后果不是报错，而是**静默
地把已经正确的东西弄坏**。

**内容按段累加，绝不整体重写。** 流式增量到达时若写入 `[{type:"text", text:fullSoFar}]`——也就是替换
整个 content 数组——会擦掉同一轮里先前已生成的图片；而 `updateChatMessage()` 会**按它写入的 content
重建 `message_assets`**，于是那张图的资产关联也一并消失，文件随即符合回收条件
（`pruneUnlinkedChatAssets()` 按 `CHAT_UNLINKED_ASSET_TTL_MS`
清理无引用资产）。结果是图片从记录里消失，
它的文件在页面**正显示着它**的时候被删掉。因此已完成的段落（文字与其间的图片）按产生顺序留在
`completed` 里，只有当前轮次的文字是可变的那一段。

**只保留真正新增的那部分文字。**
被要求在工具调用后继续的模型，常常把已经写过的内容整段重述一遍再接着
往下写。原样存下来就是同一段散文出现两次，而那张图**被夹在两份副本中间**。因此 `runTextCompletion()`
在收尾本轮文字时，若新文本以上一段文字为前缀，就只取差量：两段之间没有别的东西
就合并成一段，中间已经插了图片就把差量作为新段追加。比较对象是**最后一个文字段**且要求其后只跟资产
——那些资产读者已经看到，不能移动位置。这样每句话只出现一次，每张图仍停在模型选择的位置。

**工具结果不带任何标识，事后的图片 markdown 一律剥除。** 交回模型的结果里没有资产 id、没有 URL、
也没有字节。字节会为一件已经告知读者可见的事情耗掉上下文窗口；而给出 id 比无用更糟——拿到任何标识符，
模型就会围着它编出一个 URL 并写成 markdown 图片。页面的 `isSafeUrl` 允许任意绝对 http/https URL 作为
`<img src>`，于是一个凭空编造的 URL 会**渲染成一个真实的 img 元素**：读者在正常显示的图片旁边看到
一张坏图，浏览器还向一个不存在的 host
发出请求，并把那个标识符泄漏到本源之外。同样地，一旦本轮已经成功 生成过图片，后续散文里的图片
markdown 就只可能是模型自己编的，`stripFabricatedImageMarkdown()` 把它替换成其 alt 文本（alt
通常是一句值得读的说明，故保留）。这个剥除**只在已经生成过图片的 run 里生效**：在那之前，一个图片
markdown 只可能来自对话本身，是模型有权写的。

**拒绝 `tools` 字段的模型只被这样打一次。** 部分上游对一个它不认识的 `tools` 字段直接回
4xx。`requestCompletionRound()` 在这种情况下丢弃回包、原样重发一次**不带 tools**
的请求，并把该模型记进一个上限 `MAX_TOOL_REJECTING_MODELS`（64）的集合，此后不再向它提供工具。
有上限是因为 key 是客户端提交的模型 id，否则一个每次换随机模型名的调用方能让这个集合随进程寿命增长；
64 远多于一个部署实际经由 chat
路由的模型数，真被淘汰时的代价也只是一次已有兜底的多余尝试。回退只允许 发生在一个 run
的**第一个**请求上：之后的 4xx 是关于这轮对话内容的，去掉 tools 重试会丢掉模型正在使用的
那份记录。有了这条，「提供画图工具」就不可能破坏普通文本对话——那是比少一个工具严重得多的退化。

### 3.7 限流：以 peer IP 为唯一维度

限流作用域是**真实传输层 peer 地址**（`getConnInfo(c).remote.address`）**且仅此**。转发头
（`X-Forwarded-For`、`X-Real-IP`）被刻意忽略：它们由客户端设置，轮换它们就是同一种绕过换了件外衣；
要信任它们必须知道哪一跳可信，而这一层无法判断。

作用域里**不能含任何可轮换的凭据**，这是关键约束：

- 未配置 proxy key 时没有任何东西校验凭据，它就只是一段攻击者提供的字符串。把它混进 key，调用方
  只要每次请求换一个 `Authorization` / `x-api-key` 就能凭空铸出新配额——那不是放宽限制，而是
  **彻底取消**限制。
- 配置了 proxy key 时所有合法调用方提交同一个值，它是常量，区分不了任何人。

`proxyApiKey` 是单一共享密钥，所以此处不存在「一组互不相同的合法 key」可供切分。若将来引入
按租户凭据，正确做法是把**已校验**的 key 身份加入作用域——绝不是提交上来的原始字节——这样租户
各自独立计数，而未鉴权的调用方仍无法制造作用域。

取不到 peer 地址时作用域**收敛成一个共享桶**（`ip:unknown`）而非回退到凭据：这是刻意的
fail-closed，一次降级的查询不能变成绕过路径。已知并接受的代价是：共享出口地址（NAT、企业代理）
后面的调用方共用一个桶，吵闹的邻居会吃掉配额；反过来做（按客户端可控值细分）意味着任何人都能
选择退出限流，那样谁都得不到保护。此类部署应相应提高 `rateLimitPerMin`。

两个桶互相隔离：

- `served|<scope>`：已服务（或至少已通过鉴权）的请求。
- `auth|<scope>`：被拒绝的凭据。**鉴权失败单独计量**，否则一个 401 不花任何成本，调用方就能以
  服务器的满速率试探候选 key，暴露的网关与其凭据之间只剩 keyspace 这一道屏障。分桶同时保证一个
  地址上的猜测风暴吃不掉同地址合法调用方所需的预算。

计量点**只有一处**，位于鉴权之后、所有公共路由之前：任何在此之前返回的路径都是不计量的、可以
循环白刷的——`/v1/models`（走缓存但并非免费的目录读取）与未知端点的 404（免费的端点扫描）正是
这样漏出去过，现在都被计入。存储的 `rateLimitPerMin` 若不是有限非负数则回落到默认值，因为限流器
把非有限值当作「无限制」，一个畸形写入会在看起来仍已配置的同时关掉全部公共路由的计量；显式的 `0`
仍是运维的真实选择，保持关闭。

**对话面自带两个桶。** `/api/chat/*` 的 REST 路由与 WS 升级在同源校验之后、所有路由之前计量一次
（`api/chat.ts`）：一般请求走 `chat|<scope>`，上限 `CHAT_RATE_LIMIT_PER_MIN`（240/min）；
`POST /api/chat/assets` **额外**抽取一个更紧的 `chat-upload|<scope>`，上限
`CHAT_UPLOAD_RATE_LIMIT_PER_MIN`（30/min）。上传需要自己的预算，因为它是对话面**唯一一个无界写磁盘**
的请求：单个资产可达 `MAX_CHAT_ASSET_BYTES`（25 MiB），而未挂到消息上的资产要到
`CHAT_UNLINKED_ASSET_TTL_MS`（24h）之后才被回收，所以只用一般预算的话，一个调用方可以把整份额度都花在
25 MiB 的 body 上、每分钟写进若干
GiB。一般上限按浏览器的行为定尺——打开一个会话并渲染其附件会发出很多
小请求——目的是约束跑飞的脚本，而不是给人配额。

这两个上限是**固定常量而非可存储设置**：这是一个访问控制不在网关内的界面上**仅有**的计量，因此它不能
依赖一次可能变慢或失败的控制面读取（公共代理的 `rateLimitPerMin`
那条路径已经要为畸形写入准备回落值）。 作用域推导则与代理面**共用同一段代码**（`api/peer-scope.ts`
的 `peerScope()` 与各桶名函数）：两处各自
实现同一个「什么算同一个调用方」必然漂移，而漂移的失败模式是静默的——一个界面还在计量，另一个对同一
客户端发出一份全新预算。

`/api/chat/*` 需要这一层，是因为它**按设计没有网关级鉴权**（见 §3.2 与 `main.ts`
的挂载处：访问控制是 部署层的事，例如 nginx Basic Auth，同时覆盖它的 REST 请求与 WS
升级）。计量正是越过那道部署边界之后
唯一还在约束调用方的东西，无论对方是恶意的，还是仅仅一个跑飞的脚本。

限流器本身（`util/ratelimit.ts`）有三条比外观更重要的性质：

1. **有界内存**。桶的 key 空间由调用方从入站请求派生，不封顶的 map 就是一个受远端控制的分配器：
   它随请求量而非真实客户端数增长。`RATE_LIMIT_MAX_KEYS`（10k）是硬上限；单桶内存自限（达到 limit
   后不再追加时间戳），所以 key 数是唯一无界维度。满上限时先回收**已无法再拒绝任何请求**的死桶，
   只有全都活着才淘汰 LRU——因为淘汰等于发给该 key 一份全新预算，优先回收死桶才能阻止「靠 key churn
   重置活跃客户端计数」。被拒绝的调用也会重新插入到 MRU，否则卡在上限的客户端会漂到 map 前端、
   被淘汰进一份新预算。
2. **只会前进的时钟**。过期是时间比较，直接读墙钟意味着一次 NTP 校正就能改变限流行为：向后跳会
   把已记录的命中留在未来、永不出窗，所有到达上限的客户端会一直被拒到墙钟追上——一次与跳变时长
   等长的故障。`forwardOnlyClock` 只累加正增量，向后跳最多损失观测到的那一步且绝不回退历史；
   注意它不是「冻结在最后读数」，那会复现同一个锁死。
3. **每轮有界的工作量**。进程单线程服务请求，一次走完整个 map 的 sweep 会把请求处理阻塞同样长的
   时间。sweep 每轮最多检查 `DEFAULT_SWEEP_BUDGET`（2000）个桶，按 LRU 序从前往后走——空闲桶正好
   堆在前端，所以有界的一轮同时也是有产出的一轮。sweep 只为提前归还内存，**上限才是执行约束**。

### 3.8 统计写入：按模型的基数与一批的上界

统计是运维推断用量与成本的唯一依据，所以它的两个失效方向都不会自己喊出来：多算会长期误导账目，
少算则完全无声。这一节的两个边界各针对其中一个。

**按模型的桶由客户端命名，因此基数不是运维能决定的。** 每模型计数器的 key 是**客户端请求的那个 model
id**，且 `requests` 在路由决定「有没有东西能服务它」**之前**就已计入（`api/proxy-routes.ts` 在
`forwardInference` 前调用 `recordInferenceStart`）——这是刻意的，一个无人能服务的请求同样是一次
真实的请求，不计它就等于让日总数漏掉网关最该被问责的那部分流量。代价是 key
空间由入站请求派生：若逐字采用该 id，每一个互不相同的垃圾串都会变成一个**耐久的 KV 桶**，一个每次
请求换一个随机模型名的调用方能以自己的请求速率铸造桶。

这笔账不是一次性的，三层后果叠在一起：

- **回收窗口帮不上忙。** 保留期只回收**早于窗口**的按日分区（§6.1），所以当天铸出来的桶在整个
  `STATS_RETENTION_DAYS` 内都不可回收——一次几分钟的突发要在磁盘上待满 90 天。
- **读路径承担全部代价。** `getModelStatsForDate()` 会把该日期前缀**全量物化并排序**，于是一次
  dashboard 轮询变成一份多兆字节的响应加一次对它的排序。
- **症状指向错误的地方。** 请求路径本身毫发无伤，坏掉的只有控制面：管理页越来越慢、最后干脆不再
  渲染，而代理照常服务。运维读到的是「UI 坏了」，于是去查前端。

因此 `statsBucket()`（`proxy/stats-hooks.ts`）决定一个客户端提交的 id 能写进哪个桶：经
`normalizeModelId` 归一后交给 `isConfiguredModel`（`core/models/discovery.ts`）比对**已配置的模型
目录**，不在目录里的一律折进单一共享桶 `UNRECOGNIZED_MODEL_BUCKET`（`(unrecognized)`）。判定用的是
目录的 `admin` 清单，所以渠道被停用或此刻不可达的模型仍算「已配置」——这里问的是「运维有没有把它
放进来」，不是「现在能不能服务」。

这个折叠有三个性质值得单独记下：

- **日总数仍然精确。** 被折叠的只是模型维度的归属，`requests`/`successes`/失败与 token 一分不少地
  进入当日桶，所以「今日有多少请求」永远不会因为客户端乱报模型名而失真。
- **共享计数器本身就是信号。** 它涨起来意味着客户端正在索取本网关没有的模型：可能是某个调用方的
  配置写错，可能是一份硬编码的旧 id 随渠道下线而失效，也可能有人在探模型名。这三件都值得运维看见，
  而它们在按 id 散开的版本里恰好是看不见的——每个只有一两次命中，淹在噪声里。
- **目录读失败解析为共享桶，而不是转而信任那个 id。** 控制面短暂不可用时丢掉一次请求的模型归属，
  远小于在同一段时间里放进一个无界 key 空间的代价：前者是一行统计不够细，后者要用 90
  天的保留期来偿还。

读侧另有 `MAX_MODEL_STAT_ROWS`（5000）作为**兜底而非主防线**——基数已经由「运维配置了什么」约束住，
这个上限是留给那个假设不再成立的那天。它同时也是那次全量物化加排序的硬边界；取值远高于任何合理的
已配置模型数，所以真的触顶只说明上游出了问题，而不是运维很忙，故截断时会告警：此刻按模型的明细已经
不完整，而原因在这次读取的上游。

**一批能带的模型数有上界，因为超限的原子操作是抛出而不是失败。** `commitBatch()`（`store/stats.ts`）
为每个模型下一个 CAS check，再加当日桶那一个；而 Deno KV 拒绝 check 超过 100 个的 atomic
操作，且这个拒绝是由 `commit()` **抛出**的，不是作为一次失败的 commit 返回。抛出会**逃出重试循环**，
于是整个已合并的批次被丢弃——那一批里每一笔增量，按日的和按模型的，一起静默消失。这正是最坏的一种
丢法：合并本身是为了把突发压成一两次提交，所以一次丢弃扔掉的不是一个请求的计数，而是一整段突发的。

`MAX_MODELS_PER_BATCH`（99）把这条边界挡在 commit 之前。`recordStat()` 里的等待循环处理装不下的
模型：它等当前批次 settle 后加入下一批，并且**先启动 drain 再等**，否则会死等一个没人提交的批次；
循环体重新读取批次，因为多个调用方可能被同时唤醒。

**为什么是限制批次而不是切分提交。** 切分能同样避开那次抛出，但会放弃这套设计存在的全部理由：当日桶
与它的各模型桶在**同一个事务**里移动，因此日总数永远不可能与其各模型之和不一致。一旦分成多次提交，
两者之间就出现了可观测的中间状态，进程在此刻崩溃会留下一份永久对不上的账——而这种偏差没有任何后续
写入能修正它，只能靠人去数据库里核。限制批次则完整保留该不变量，代价仅仅是：drain 循环本就连续提交
批次，一段横跨更多模型的突发只多花一次 commit。

---

## 4. 目录结构（职责均衡、不臃肿）

```
heimdall-next/
├── main.ts                     组装：env→KV→router→proxy→admin→services→server
├── main.test.ts                装配与关停序列
├── deno.json
├── ARCHITECTURE.md
├── scripts/
│   ├── migrate.ts              旧 KV → 新结构 的一次性迁移（默认全新）
│   ├── migrate.test.ts
│   └── inspect-tool-calls.ts   只读排查：最近回答里到底有没有工具调用
├── tests/e2e/                  真实 socket 级验证（`deno task e2e`，见 §9）
│   ├── harness.ts              起真 main.ts + 假上游，端口由 OS 分配
│   └── *.e2e.test.ts           proxy / chat-ws / concurrency / anthropic-upstream /
│                               hostile-upstream / tls / harness 自身
├── ui/                         全新前端（见 §10）
│   ├── index.html app.js style.css     管理控制台（Alpine + Chart.js）
│   ├── chat.html chat.js chat.css       对话台（/api/chat + WS，后端持久化）
│   ├── theme.js                首屏前应用主题，避免暗色读者看到白闪
│   ├── utils.js                两页共用的 API/格式化助手
│   ├── chat-boot.js            Alpine 运行时未接管时给出恢复界面
│   └── variables.css components.css refresh.css   变量、公共组件、视觉刷新层
└── src/
    ├── config/    constants.ts env.ts
    ├── types/     protocol.ts channel.ts stats.ts plugin.ts capability.ts
    │               chat.ts     对话消息/资产的内部形状
    │               sse.ts      流式线协议词汇（`SseEvent`、`StreamFraming`），两层共用
    ├── core/
    │   ├── compat.ts           兼容性/模型可服务性判定（纯函数，易测）
    │   ├── upstream-transport.ts 路径/query/认证/部署适配（探测与转发共用）
    │   ├── convert/  index.ts to-openai.ts to-anthropic.ts shared.ts types.ts
    │   │             stream.ts    有状态 SSE 转换器（见 §2）
    │   │             responses.ts Chat ↔ Responses 两向，含流式
    │   ├── models/   cache.ts discovery.ts normalize.ts
    │   └── probe/    capability.ts save.ts
    ├── router/    selector.ts health.ts probe.ts
    ├── proxy/     forward.ts request.ts model.ts attempt.ts stats-hooks.ts rate-limit.ts
    ├── streaming/ sse.ts usage.ts pump.ts convert.ts
    ├── store/     kv.ts channels.ts settings.ts stats.ts capabilities.ts chat.ts sqlite.ts
    │               memory.ts        全局笔记（KV，见 §3.5）
    │               asset-links.ts   资产的过期签名链接（把图片按引用交给上游）
    ├── chat/      orchestrator.ts
    │              think-tags.ts     把行内 `<think>` 块从正文切到推理通道
    │              context-window.ts 模型上下文窗口与历史可用份额的判定
    │              rate-limit.ts     上游错误文案的限流/瞬时故障归类
    │   └── tools/ registry.ts       工具注册表与派发（见 §3.5）
    │              web-tools.ts search-provider.ts fetch-page.ts html-text.ts
    │              memory-tools.ts untrusted.ts
    │              bing-serp.ts      抓取式后备：用真 DOM 解析 Bing 结果页
    │              readable-markdown.ts 按文本密度打分提取正文并转 Markdown
    │              extract-host.ts   在 worker 里跑提取，deadline 由 terminate 兑现
    │              extract-worker.ts worker 入口：收 markup 出 Markdown，零权限
    │              cookie-jar.ts     只为抓取式搜索后端保留 `name=value`
    ├── api/
    │   ├── proxy-routes.ts static.ts
    │   ├── chat.ts chat-ws-session.ts peer-scope.ts
    │   └── admin/  index.ts auth.ts channels.ts stats.ts settings.ts plugins.ts logs.ts
    │               memory.ts serialize.ts
    ├── plugins/   base.ts registry.ts context.ts
    │   └── builtin/ generic-checkin.ts custom-health-probe.ts custom-model-discovery.ts
    │                openai-balance.ts newapi-balance.ts
    ├── services/  notify.ts scheduler.ts logger.ts readiness.ts
    └── util/      log.ts time.ts id.ts http.ts auth.ts ratelimit.ts bounded-flight.ts
                   host-gate.ts      主机名分类（模型选定 URL 的出网闸，见 §3.5）
```

设计约束：单文件单一职责；避免 350 行的「上帝函数」（旧 `proxy.forward`）；
纯逻辑（compat、convert、usage）与 IO（fetch、kv、sqlite）分离，便于测试。

这条约束是**目标而非现状**：几个模块今天已经远超它，按体量依次是 `chat/orchestrator.ts`（约 4600
行）、`store/chat.ts`（约 2100）、`proxy/forward.ts`（约 1430）、 `core/probe/capability.ts`（约
1290）与 `api/admin/channels.ts`（约 1040），均待拆分。
写在这里是为了本文档不暗示该规则已经守住——读到它们时应知道那是欠账，而不是可以照抄的先例。

---

## 5. 插件系统（增强，用户裁定）

旧插件只能 `queryBalance` / `doCheckin`，能力太弱。新插件是一等公民：

```ts
interface Plugin {
  id; name; description?; version?; fields: FieldDef[]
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

- **Deno KV**：渠道、能力（capabilities）、健康、设置、统计（今日/按日、按模型）、签到状态、
  助手关于用户的全局笔记（`memory` 前缀，见 §3.5）。 默认位于 `DATA_DIR/heimdall.db`；可用 `KV_PATH`
  指向独立持久卷，或为临时实例设为 `:memory:`。
- **SQLite Chat Store**：Web 对话产品的会话、消息、资产元数据、消息资产关联、 run/event
  记录。实现使用 Deno 内置的 `node:sqlite`，启动和离线验证都不需要下载 平台动态库。库文件位于
  `DATA_DIR/conversations.sqlite3`；二进制资产不进 DB，落盘到 `DATA_DIR/files`。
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
`runMaintenance()` 每 `MAINTENANCE_INTERVAL_MS`（6h）执行四步回收，**每步独立
try/catch**：任何一步失败都只记日志，不影响其余三步，因为它们回收的是互不相关的 资源。

1. **统计回收**：`pruneOldStats()` 删除超过 `STATS_RETENTION_DAYS`（90 天）的按日与
   按模型统计。单轮最多删 `STATS_PRUNE_MAX_DELETES`（1000）个 key、最多
   `STATS_PRUNE_MAX_ROUNDS`（20）轮，避免一次维护长时间占住 KV。
2. **run/event 回收**：`pruneOldChatRuns()` 删除 `CHAT_RUN_RETENTION_MS`（14 天）之前**已结束**的
   run 及其 event。run 与 event 是诊断数据——耐久的对话正文在 `messages` 里，而**每条 event payload
   都是一份完整的消息副本**，所以这一对没有过期策略就会让全部对话历史的磁盘占用大致翻倍
   且只增不减；窗口因此刻意比统计保留期短得多。状态仍为 `running` 的 run 及其 event 永不入选：删
   任何一边都会把正在流式生成的历史从它脚下抽走。没有 `finished_at` 的 run（结束前被中断）按
   `started_at` 计龄，因此拿不到结束时间戳的行也会过期而不是永生。单轮最多删
   `CHAT_RUN_PRUNE_MAX_DELETES`（500）个 run，避免一轮长时间占住写锁；调用方在 `done` 为 false
   时继续循环，并同样受轮数上限约束。
3. **僵尸流清理**：`sweepStaleStreamingMessages()` 把 `updated_at` 超过
   `STALE_STREAMING_MS`（60s）仍处于 streaming 状态的消息落定。进程在流式生成中途
   被杀会留下永远「正在输入」的消息，读路径**只做展示层修正而不写库**
   （`presentStaleStreamingMessages`），真正的收敛交给这里。
4. **孤儿资产回收**：`reconcileOrphanAssetFiles()` 删除 `DATA_DIR/files` 中已无 DB
   记录引用的文件（带最小存留期，避免与正在进行的上传竞态）。

**全局笔记没有对应的回收步骤，因为它在写入侧就已封顶。** `memory` 前缀是一个**永久**的 KV 空间：
上限 `MAX_MEMORY_NOTES`（20）条、每条 `MAX_MEMORY_NOTE_CHARS`（240 字），且满了是拒绝写入而不是淘汰
（§3.5）。所以这里不需要一个按时间回收的 sweep——它的尺寸不随时间增长，只随运维和模型的决定变化，而
「过期的偏好」不是回收器能判断的东西。读侧另有
`MAX_MEMORY_READ_ROWS`（80）作为兜底：触到它意味着存在
本模块写不出来的行，此时告警，并且插入会顺手回收其中无法解析成笔记的那些。

**笔记不随会话删除而消失，读者可能不预期这一点。** §6.2 保证「删除会话真的删掉它的内容」，那条保证的
范围是 SQLite 里的 conversation/message/run/event；笔记住在 KV
的另一个空间里，按设计**不属于任何一场
对话**（这正是它存在的理由），所以删掉产生它的那场对话不会带走它。要移除一条笔记只有两条路：让模型
`forget` 它，或者运维在 `/api/admin/memory` 上删——后者是这条不预期之处唯一可靠的出口，也是该管理面
不可省略的一部分原因。

### 6.2 删除会话必须真的删掉内容

`deleteChatConversation()` 通过 `deleteRunHistoryForConversation()` 显式删除该会话的 run 与
event，且**必须在删除 conversation 行之前**执行——那一行正是找到这些 run 的依据。schema 上的 cascade
也覆盖这一点，但显式删除让这条保证不依赖于「连接启用了 `pragma foreign_keys`」以及
「重建迁移已经跑过」。

原始 schema 在 `runs.conversation_id` 上声明的是 `on delete set null`，这让「删除会话」从一次
泄漏升级成一次**隐私事故**：会话与消息确实消失了，但每个 run 带着 null conversation 存活下来、
连同它的 event 一起——而 event 里装着完整序列化的用户与助手消息。用户明确要求移除的对话，其全文
永久留在数据库中可读，且没有任何东西指向它，使它既不可发现也不可回收。

SQLite 无法原地修改外键，故 `ensureRunsCascadeOnConversationDelete()` 在启动时**重建 `runs` 表**为
`on delete cascade`（幂等：已是 CASCADE 则直接返回）。重建会 drop 旧 `runs`，而这会 cascade 进
`events` 并摧毁正要保全的历史，所以复制期间关闭外键约束、之后立刻恢复 （`pragma foreign_keys`
在事务内是 no-op，必须在事务外切换）。既有库同时被修复：旧规则已经遗留下 来的孤儿 run 会被删除——在
`set null` 下，一个没有 conversation 的**已结束** run 只可能是某次删除 的残渣（每个 chat turn 都带着
conversation 创建）。仍标记 `running` 的 run 无论如何保留，因为这一步 先于中断 run
的收尾执行，一次生成中途的崩溃不能被误认成孤儿。

重建会连带 drop 掉该表的索引，所以 `idx_runs_expiry` 在重建之后才创建，且其谓词与保留期 sweep
完全一致，扫描得以直接 seek 到过期行而不是走遍所有 run。`events` 上的 `idx_events_run` 同理：
保留期回收与会话删除都按 run 移除 event，没有这个索引每次移除都要扫 schema 里最大的表，积压时的
prune 会退化成二次复杂度。

### 6.3 管理面信任边界

`ADMIN_TOKEN` 未配置时并不代表管理 API 对外开放：判定依据是**真实传输层 peer
地址**（`getConnInfo(c).remote.address`）必须是 `127.0.0.0/8` 或 `::1`（含 IPv4-mapped）。
**绝不信任客户端可伪造的 `Host`/URL authority 来判定 loopback**，否则远程攻击者发送
`Host: localhost` 即可绕过（DNS-rebinding）。`Host`/`Origin` 一致性校验仅作为额外的 CSRF/same-origin
辅助：无论是否配置 token，`Host` 都必须与请求 URL authority 一致； 浏览器携带 `Origin`
时必须完整匹配 scheme、host 和 port。远程管理必须配置 `ADMIN_TOKEN`，可用 Bearer 或 Basic
提交，同时仍受同源校验。

**鉴权失败单独计量。** 管理面持有网关的**每一个渠道凭据**，而 `ADMIN_TOKEN` 的长度只被**告警**、
从不强制（`MIN_ADMIN_TOKEN_CHARS` 只进 `Env` 的 warnings）：一个运维图省事选的短 token
就是可以按服务器满速率猜的，此时挡在暴露的管理面与它持有的全部凭据之间的只剩这个 token 的长度。
因此凭据比对失败的那条分支上取 `ADMIN_AUTH_FAILURES_PER_MIN`（20/min，按 peer 作用域）的预算，
用尽返回 429。

- **桶独立于代理面和对话面**（`api/peer-scope.ts` 的 `adminAuthFailureKey`）：针对管理面的猜测风暴
  不能吃掉运维需要的预算，也不能藏在一个共用计数器里被当成普通流量。
- **只有失败分支取用预算。** 正确的 token 照常通过，被花掉的只有猜测者的份额。这一条在运维与猜测
  流量**共用同一个出口地址**时才显出重量：若正确凭据也计量，一次来自同 NAT 的猜测风暴就能把运维
  自己锁在控制面之外——那把一次入侵尝试升级成一次运维故障。
- **固定常量而非可存储设置**：读一次控制面才能知道限额，等于让未鉴权的调用方能驱使网关去读它的控制
  面；而一个畸形的存储值会在看起来仍已配置的同时把这道计量整体关掉。作用域推导与其余各面共用
  `peerScope()`，「什么算同一个调用方」只有一份定义（§3.7）。

### 6.4 出站文本的凭据脱敏

有两条出站路径会携带**上游写的原文**：日志（错误信封、探测消息、异常栈）与邮件通知（签到结果）。
两者的读者都在本进程之外——日志会被贴进 issue，邮件落在一个我们既不控制也无法清除的信箱里，
且没有任何轮换能追到它。凭据一旦上了这两条路，就不存在收回的动作。

`util/log.ts` 因此有**两层**脱敏，单独任何一层都有缺口。

**第一层：按键名与文本形状判定。**

- **键名**（`isSecretKey()`）按**词**匹配而非子串：一个天真的 `/token/i` 会把 `totalTokens` /
  `promptTokens` 一起遮掉，而那正是运维最需要的用量计数。`key` 本身也不是密钥（`cacheKey`），只在
  被限定时才算（`apiKey`、`api_key`、`privateKey`）。
- `SECRET_KEY_SHAPES` 补上那些**在分词器眼里是一个词**、因此 `SECRET_WORDS` 看不到的形状：
  `PHPSESSID` / `JSESSIONID` / `sessionid`，以及 `remember_me`——一个持久登录 cookie，持有它等于持有
  账号，与它所熬过的 session cookie 无异。
- **自由文本**（`SECRET_VALUE_PATTERNS`）覆盖 `Bearer` / `Basic`、`sk-` / `ghp_` / `AKIA` 一类前缀、
  `key=value` 形态，以及下面两类 session 凭据。

**cookie/session 形态必须被覆盖，因为那正是这里最现实的一次泄漏路径。** `generic-checkin` 的凭据
**本身就是一个 cookie**（`password` 类型的 `cookie` 字段，逐字作为 `Cookie:` 头发出）；插件把面板
响应的原文放进 `CheckinResult.message`；调度器再把它发成邮件。三步都各自合理，串起来就是把一个
bearer-等价的凭据送到最不可撤销的目的地。

- `cookie` / `set-cookie` 同时接受 `:` 与 `=`，因为泄漏形态是**逐字照抄的请求头**；冒号之后直到行尾
  或引号为止全都是 cookie jar，其中每一对都是 bearer-等价的，所以整段都不留。
- **裸 `session` 只在带 `=` 时才匹配，不认 `:`**。`PHPSESSID`/`sessionid` 这类是无歧义的凭据名，两种
  分隔符都遮；但 `session` 是一个普通英文词，认了 `:` 就会把 `session: closed after 30s` 这种散文
  一并遮成 `[redacted]`——把运维**打开日志正是为了读的那行诊断**涂黑。脱敏遮掉答案的日志和泄漏凭据的
  日志一样没用。

**第二层：按已知的确切值脱敏**（`redactValues`）。**模式是对上游措辞的猜测，而已配置的凭据是事实。**
一个把裸 cookie 值原样回显、前面没有任何键名的面板能打败上面每一条模式——文本里没有任何东西看起来
像凭据，因为凭据本身不长得像凭据。持有渠道凭据的调用方必须两层都用。

`MIN_REDACTABLE_SECRET_CHARS`（6）把过短的值排除在子串匹配之外：确切值脱敏替换**每一次出现**，
所以一个单字符凭据会把整行涂黑，两字符的会在散文里撒满遮蔽标记，最后留下一份对它本要解释的那次故障
什么都没说的日志。那么短的凭据本来也不可能靠子串匹配保护，而它带着键名出现的场合仍由第一层覆盖。

**脱敏一律先于截断**（`boundedText`）：一次裁剪绝不能把只遮了一半的凭据的尾部露在外面。

**确切值那一层的输入是渠道配置，`TAVILY_API_KEY` 不在其中。** 搜索后端的 key 来自环境变量
（`config/env.ts` 的 `searchApiKey()`），不是任何渠道的字段，所以 `collectChannelSecrets()`（§6.5）
按定义收不到它——那个函数遍历的是渠道 `apiKey` 与插件声明的 `password` 字段。这是**脱敏模型的作用范围
问题，不是一个缺陷**：搜索路径不把这个 key 交给上述两条出站文本路径去兜底，而是在它自己的边界上就地
遮蔽——`search-provider.ts` 把凭据穿进错误构造（`describeFailure`），驱动消息里若恰好引用了请求也不会
把 key 带进一个调用方可能记录的错误，而回退到抓取式后备时那条 warn 又对已构造好的消息按确切值遮一遍
（那是最可能被贴进 issue 的一行）。要注意的是这份保护**属于那个模块**：将来若有别处把这个 key 拼进
日志或通知文本，第一层只能靠 `key=value` 一类形状碰巧命中它，第二层则完全不知道它存在。

### 6.5 通知路径上的凭据穿线

`collectChannelSecrets()`（`plugins/registry.ts`）收集一个渠道上的**全部凭据值**：渠道 `apiKey`
加上插件声明的每一个 `password` 字段。它被导出而非各处自建，因为按确切值脱敏必须发生在插件文本
经过的**每一个**边界（管理 API、日志、签到邮件），而第二份同样的收集逻辑会在某个插件新增一个密钥
字段的那天落后一个字段——那种落后是静默的。插件缺失（未知或已被移除的 `pluginId`）时渠道 key
仍然被遮。

`dispatchNotification()`（`services/scheduler.ts`）是**最后一个还持有 `Channel` 的地方**，所以凭据在
这里被交给通知层；再往下 message 只是一个字符串，一个把裸 cookie 回显给我们的面板与普通散文再也无法
区分。

两个顺序约束都是承重的：

- **确切值先于模式匹配。** 模式替换会**重写文本**，一个跨在某次重写边界上的密钥此后不再逐字匹配
  自己——先跑模式，等于给某些密钥制造一个此后永久有效的豁免。
- **在 formatter 里做，而不是在发送时做。** 每个上游片段有独立的长度上限
  （`MAX_NOTIFICATION_DETAIL_CHARS`，1000），存在的理由是不让一个啰嗦的上游 body 挤掉渠道名与时间戳
  这些让邮件可行动的部分。但一个被这个上限**斩成两半**的凭据在下游同样不再匹配自己，于是两半都照原样
  发出去——而两半凭据对任何拿到邮件的人来说仍然是很强的线索。因此 `formatCheckinNotification()`
  在切之前就先按确切值脱敏；`sendEmail` 随后对拼装好的主题与正文再做
  一遍，作为覆盖所有调用方（包括将来新增的）的收口。

### 6.6 每日签到的重试预算

只有**整批干净完成**的 sweep 才认领「今天已执行」的标记（`lastFiredDay`）——这条本身是对的，
一次部分成功不该让剩下的渠道等到明天。但它与「失败就按 `CHECKIN_RETRY_DELAY_MS`（5min）重试」组合
起来，就让一个**永久失败**的签到永远重试下去：按这个间隔算约合每天 192 次上游请求，全部打在那个
**已经坏掉的账号**上——也就是最可能因此被限流或被标记为滥用的那个账号。而运维只被通知一次，因为通知
在结果**发生变化**时才触发（`notifyOnOutcomeChange`），此后就是无声的持续敲门。

**过期的面板凭据不是瞬时故障，它是这类密钥的常态终局**，而且每次失败得一模一样。重试要覆盖的是上游
的一次抖动，不是这个。

`createCheckinSchedulerRunner()` 因此按天累计失败的 sweep 次数，达到 `MAX_CHECKIN_ATTEMPTS_PER_DAY`
（12）时**主动认领当天的标记**——认领标记正是让重试循环停到明天的那个动作——并留下一条说明预算已
用尽的告警。在 5min 的重试间隔上这个预算约合一小时，对一次抖动足够宽裕；熬过这一小时仍在失败的凭据
需要的是一个人，而不是又一个请求。

**跨日时预算重置**：`failedAttemptsDay` 与当天的 day key 不一致就把计数归零。签到面板的配额与凭据
本身就是按天翻篇的，昨天的耗尽不能带进今天——否则一个昨夜恰好赶上上游停机的渠道会被**永久**排除在
签到之外，直到有人注意到并手动触发，而这正是这套调度存在的目的所反过来的样子。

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
17. 对话历史无上限，长会话会把整个 transcript 发给上游 → `MAX_HISTORY_MESSAGES = 40`。这条只约束
    **历史消息**那一段，而 prompt 还有两处不受它管：全局笔记以自己的 system turn 进入，**不计入**
    `MAX_HISTORY_TEXT_CHARS`（它在字符预算那圈循环之前就已推入），由 store 侧的 20 条 × 240
    字自行封顶（§3.5）；工具记录则在一次 run 内**跨轮累积**并且每一轮整份重发，所以真正的增长上界是
    这三者相加，而不是 40 条这一项——`MAX_TOOL_TEXT_CHARS`、每 run 的搜索与抓取预算存在的理由正是
    这一段（§3.5）。
18. 统计与资产只增不减 → 见 6.1 后台维护；run/event 亦然，且删除会话曾把 event 里的消息全文 留在库中
    → 见 6.2。

---

## 8. 主动能力探测（probe-on-save，用户裁定）

不让用户手填“这个源支持什么”——**保存渠道时主动探测**，因为用户不一定清楚且麻烦。 手动
`level/onlyEndpoint/models` 降级为“高级模式”可选覆盖，自动探测优先。

- **探测什么**：每协议探测各端点是否存在 — OpenAI 侧重点是 `chat` vs `completions`
  谁可用、是否支持画图（images）；若是 OpenAI 兼容源，连带探测
  `responses`/`embeddings`/`models`。Anthropic 侧探测 `messages` 与 `models`。`/v1/models`
  命中即拉取模型列表。
- **成本**：端点“是否存在”用空 body 请求区分 `404`(missing)、`401/403`(unauthorized /
  exhausted)、`400/409/415/422`(请求校验但端点存在) 与 `429/5xx`(暂时不可用) — 空/畸形 body
  会在产生任何生成前被拒绝，**几乎 0 token**；`/v1/models` 是免费 GET。Azure 的每个 deployment
  都会检查，预算仍控制在用户许可的 ≤100 token 内（当前实现实际不触发真实推理）。
- **200 不等于可用：校验响应 shape**。探测 POST 的是 `{}`，既无 model 也无 messages，所以一个真正
  的推理端点**必须**拒绝它——那次拒绝（400/422）才是「端点存在且会校验输入」的证据。反过来 200
  是可疑的：stub、captive portal、已下线的路由返回的正是 200。`isPlausibleEndpointBody()` 因此要求
  200 的 body 里带有该端点**本应返回的那个数组**（`ENDPOINT_RESULT_ARRAY`：chat/completions →
  `choices`，responses → `output`，embeddings/images → `data`，messages → `content`），这份映射与
  `proxy/forward.ts` 的 `expectedArrayField` 保持一致——两者一旦不一致，渠道就会探测通过、然后每个
  请求都失败。宽松到接受空 body **但形状像真回复**的上游仍算通过；返回散文或状态信封的不算。
  错误信封（`error` 字段）视为有效答复：端点在那里，并且拒绝了非法输入，这正是探测想看到的。
  真实案例：某上游对每个请求都回 HTTP 200 与
  `{"code":0,"msg":"该接口未接入…","data":null}`，因为状态码是 200，探测记下 `chat: true`、渠道被
  当作健康纳入池中，而每个真实请求随后都因缺少 `choices` 被转发器拒绝——渠道就坐在池子里，宣告着
  它根本服务不了的模型。
- **配额耗尽与凭据失败分开**：`classifyPost` 对 401/403 也读 body，交由 `declaresProbeRateLimit()`
  判定；显式声明的配额问题归为 `exhausted` 而非 `unauthorized`——端点在 那里、key
  也被接受，只是池子暂时空了。与数据面同理，判定只认机器可读的 `type`/`code`，不做散文
  匹配，否则会替一个**真正被吊销**的 key 开脱。
- **不可达原因要说清是哪一种**（`unreachableReason()`）。理由必须反映**多数端点实际遭遇了什么**，
  而不是哪个判定被最先检查到：按 `exhausted` / `unauthorized` / `unavailable` / `error` 各自解释了
  多少个端点来排序取胜者。一个端点们以状态信封回 200、其中某个报配额用尽的源，是**配置错误而非被
  限流**，报出少数派原因会把运维派去修错的地方。原因串上还会拼接**上游自己的原话**
  （`upstreamProbeMessage()`：依次取 `error.message`、`error`、`msg`、`message`、`detail`，经
  `redactText` 脱敏并截断到 `MAX_PROBE_MESSAGE_CHARS = 300`）——这是运维唯一能据此行动的部分。
  之所以必须在此刻就把话记下：**保存时被打回的渠道永远不会服务任何请求**，此后不会有任何日志说明
  原因，运维只会看到「不可达」，然后在「base URL 写错 / key 不对 / 配额用尽 / 端点回 200 但内容是
  散文」这四件完全不同的事之间猜。
- **时间与取消**：一个渠道的 OpenAI/Anthropic、Azure deployment wave、模型发现和健康插件共享
  `CHANNEL_PROBE_TIMEOUT_MS`（45s，单个上游请求另受 `PROBE_TIMEOUT_MS` 30s 约束——探测的时限必须与
  数据面的量级相称，否则量到的是「这个渠道快不快」而不是「能不能用」；交互式调用方另传更短预算）
  总墙钟 deadline；调用方的 `AbortSignal` 会联动取消上游请求。手动/后台 `probeOne` 在返回后再次检查
  caller abort，取消结果不写入 capabilities 或 health。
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

### 8.1 管理面乐观并发与输入边界

**`PUT /channels/:id` 必须携带 `version`**（管理员被展示的那个 KV versionstamp）：缺失返回
**400**，与当前存储值不匹配返回 **409**。`saveChannelWithProbe` 内部的 CAS 只守住了探测窗口，因为
它检查的 version 是**同一请求内**读到的；管理员自己的 read-modify-write 因此毫无保护：两个同时打开
编辑表单的管理员都会按提交时刻的存储状态落库，较慢的那次保存会**静默地把对方改过的每个字段又写
回去**——经典的 lost update，而且从两个浏览器看都不可见，因为两边都拿到 200。要求客户端提交它**实际
被展示过**的 version 才能关上这个窗口。缺失 version 被**直接拒绝而不是当作「最新」**：默认成最新
等于把这段逻辑要防的静默覆盖行为原样还给调用方。`GET /channels` 因此额外做一遍 versionstamp
回读（`listChannels` 只返回值），让列表里每一行都带上其表单将要提交的 version；
每次写入成功后也会回读已提交的 version，使客户端可以立即再次保存。DELETE 走同样的 CAS （version 由
query 提交）。

**字段边界在任何探测之前校验。** Deno KV 对超过 64 KiB 的 value 与超过 2049 字节的 key 会在写入
内部抛错，表现为一个不透明的 500（"Value too large"）——而真正的问题是请求畸形；更糟的是探测跑在
提交之前，每个这样的请求还会先花掉一次真实的上游 fetch。因此边界在边缘就检查：调用方得到一个指名
字段的可行动 400，**且不发出任何探测**。

- 逐字段上限：`id`/`pluginId` 128、`name` 200、`notes` 4000、`apiKey` 8192、`version` 128、
  `compat.*.baseUrl` 2048 字符；`pluginExtra` 最多 64 个 key，key 名 ≤128、值 ≤4096
  （字符串按长度，其余按 JSON 字节数）；`modelMap` 与 `compat.*.models` 各受
  `MAX_MODELS_PER_CHANNEL` 与 `MAX_MODEL_ID_CHARS` 约束。这些是**校验限制而非存储核算**，取值远高
  于任何合法输入。
- **聚合上限**：`MAX_CHANNEL_RECORD_BYTES = 48 KiB`，度量组装后整条记录的 JSON 字节数。逐字段上限
  无法替代它：`modelMap` 与 `compat.*.models` 各自只受「条数 × 单个 id 长度」约束，两者之积远大于
  单个 KV value 的容许尺寸。存储形态是 V8 序列化而非 JSON，故此处量 JSON 字节并留出约 16 KiB
  余量，而不是去预测精确编码尺寸。
- **`cooldownMs` 的 24h 上限**（`MAX_COOLDOWN_MS`）：固定 `cooldownMs` 是**逐字采用**的——不加
  jitter、不受 backoff 阶梯封顶——所以管理员键入的值就是渠道离开轮转的确切时长。没有上界时，一个
  手滑的 `1e300`（或粘贴配置时多出来的指数）会把一个正常渠道 bench 到宇宙热寂，而 UI 里没有任何
  东西提示这个数字不合理。一天已远长于本网关建模的任何恢复过程，同时仍覆盖按日重置配额的上游。
  `priority` 同样受 `MAX_PRIORITY`（1e6）约束，纯属卫生：它只影响排序。

### 8.2 模型目录：五份清单回答五个不同的问题

`core/models/discovery.ts` 从**已探测的 capabilities**（经 `compat.effectiveModels`）聚合出
`ModelCatalog`，不在这里重新抓 `/v1/models`——那是探测的职责，重复一遍就把重写正在消除的散落 fetch
逻辑又请回来。一次构建产出五份清单，因为它们回答的不是同一个问题：

| 清单              | 回答                                                                             |
| ----------------- | -------------------------------------------------------------------------------- |
| `public`          | 客户端可寻址的**全部可服务集合**：已启用且可达渠道的并集，`/v1/models` 就服务它  |
| `admin`           | 全部已知模型，不论渠道是否启用——运维要能看见一个正在失败的渠道上的模型           |
| `chat`            | `public` 中**能对话**的子集：排除上游明确声明只产出非文本的模型                  |
| `images`          | `public` 中可**自动选来画图**的保守子集：有明确 image 模态或典型生图模型名       |
| `imageCandidates` | `public` 中可路由到 images 端点且未明确否认 image 输出的模型，仅供管理员显式指定 |

`/v1/models` 与对话台的模型选择器**必须不同**：前者是一份「客户端可以对哪些 id
发请求」的目录，一个专用图片生成器理应在其中；而把它列进对话选择器就是一个无法被接受的提议——向它要补全
会得到「model is not found」，用户要花掉一整个往返才发现这一点。`/api/chat/models` 因此只以 `chat`
作为 `data`，保持标准模型 listing 形状；图片模型只在管理员的全局设置中选择，不暴露为 Chat 页的第二个
选择器。`chat`、`images` 与 `imageCandidates` 都与最终的 `public` 求交，使它们在发生下述兜底后也不会
自相矛盾。目录另外维护 `imagesByChannel`、`imageCandidatesByChannel` 与 `channelsByModel`
反向索引，供 下面的排序使用。

**modality 判定是三态的**（`core/compat.ts` 的 `modelOutputModalitySupport()`）：

- `supported` —— 上游发布的 output modality 列表里有它。
- `unsupported` —— 列表存在但**不含**它。这是一个正面的「不能」声明，强到足以覆盖渠道级端点位：一个
  `/images/generations` 确实存在的渠道，仍然不可能用一个纯文本模型画出图。
- `unknown` —— 上游什么都没发布。**几乎每个 OpenAI
  规范上游都落在这里**。列表存在却为空、或全是垃圾值时同样算 `unknown`：那是一个「答了但什么都没说」
  的上游，不是拒绝。它可以进入管理员显式指定用的 `imageCandidates`，但不能仅凭渠道级 images 能力进入
  自动目录；自动目录还要求典型生图模型名这一项模型级证据。

只有显式否认才排除模型。这决定了 `chat`
的收集方向是**收集能对话的模型**而不是剔除不能的：一个没有任何
上游描述过的模型保持可对话，只有服务它的**每一个**渠道都明确否认时才被移除。这一步刻意**不再要求可达性**
——它只回答 modality 问题，与已经处理完可达性（含下面的兜底）的 `public`
求交即可；过滤两次会让一次探测 误判在兜底刚把选择器救回来之后，又从这条路径把它清空。Anthropic
侧读的是它**实际服务的那份清单**的 modality 数据（`modalitySource()`）：继承 OpenAI
兄弟模型清单的协议必须同时继承那份 modality 数据，否则 id 和描述它们的 modality 来自两个不同的快照。

**空目录兜底**（`preferReachable()`）：可达性过滤后为空、而过滤前非空时，返回未过滤的那份并告警。否则
一次探测误判或一次短暂故障就会**清空模型选择器**，那读起来像产品坏了，而不像上游降级。留着那条陈旧条目
让页面仍然可用：请求可能照样失败，但失败成一个用户能据此行动的路由错误，而不是一个无可选择的空页面。
告警本身才是「路由与发现产生了分歧」这个值得调查的信号。

**`orderImageModelsForChat()` / `orderImageCandidatesForChat()`：挑生成器等于挑渠道。**
哪个图片模型执行生成，比它看起来更重要——选中任何 一个条目就等于选中了一个渠道，而**一个仅仅宣告了
images 端点的渠道并不必然是一个能用的渠道**：一个对每个
请求都回状态信封的退役中继照样宣告该端点，而按字母排序足以让它被选中执行每一次生成。因此优先选择**已经
持有这场对话**的渠道所服务的图片模型：复用一个刚刚被证明会应答的 origin 与凭据，也让配图与读者选定的
模型保持一致。它是**排序而不是过滤**：自己没有图片模型的渠道，仍然必须能借另一个渠道的模型为答案配图。
前者排列保守自动目录，后者排列显式指定候选；两者不能混用，否则 `gpt-5.6-sol` 这类无生图证据的聊天
模型会因为同渠道碰巧存在图片端点而被自动当成图片生成器。

## 9. 验证

当前实现可直接运行 Deno 验证：`deno task verify`（格式、lint、类型检查和
单元测试）。纯函数与上游交互边界均有 `*.test.ts`，测试默认不依赖外网。

要记住的是这套测试的形状，而不是它此刻的条数：`src/` 各层就地放 `*.test.ts`（数十个文件、
上千个用例），加上根目录的 `main.test.ts`（装配与启动）与 `scripts/migrate.test.ts`（纯映射逻辑）。
上游交互一律用注入的 fetch/connect 替身，因此离线可跑、也不会因为外部服务抖动而 假红。控制面的
fire-and-forget 写入（stats/health sink）在测试里通过 `drainStatsSinkForTesting()` 与轮询 deadline
汇合，而不是靠固定 sleep —— 后者既慢又 会在 CI 上偶发 flake（写入落到已关闭的 KV 上会抛
`BadResource`）。

替身买不到的那部分交给 `tests/e2e/`，它**不在** `deno task verify` 里，要用 `deno task e2e`
（或一次跑全的 `deno task verify:all`）。这套用例起真的 `main.ts` 与一个假上游、让字节真的在两者
之间流动，端口由 OS 分配以免与开发者本机的网关撞上（`harness.ts`）；覆盖的正是替换掉 `fetch`
之后无法证明的东西：分块 framing、WebSocket upgrade、TLS，以及对端在回包中途死掉。

## 10. 前端（全新重写）

纯静态资源，由 `api/static.ts` 从 CWD 下的 `./ui` 提供；`/` 重定向到
`/ui/index.html`。无构建步骤，CDN 引入 Alpine 3（两个页面）与 Chart.js 4（仅控制台）。 明暗主题存于
`localStorage.hm_theme`，两页共享。

两页另有共用件：`theme.js`（首屏前应用主题，写成独立文件而不是 inline script，好让 CSP 不必开
`unsafe-inline`）、`utils.js`（API 与格式化助手）、以及 `variables.css` / `components.css` /
`refresh.css` 这套按 `@import` 组合进 `style.css` 与 `chat.css` 的层。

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

**对话台**（`chat.html` + `chat.js` + `chat.css`，另加 `chat-boot.js`：CDN 上的 Alpine 迟迟没有
接管页面时给出一个可操作的恢复界面，而不是留一屏空白）——走 `/api/chat/*`：

- `GET /api/chat/models` 加载可用模型，`GET/POST/PUT/DELETE /api/chat/conversations`
  管理会话，`POST /api/chat/assets` 上传图片/附件，`WS /api/chat/message` 发送消息并接收
  token、资产、错误、完成、中止事件。
- 多会话、消息历史、图片预览、上传队列、生成图结果均来自后端。前端只保留 UI 偏好。
- 支持停止生成、重试、编辑后分叉、复制、删除消息。重试/分叉/删除会写入 SQLite， 不做只改 DOM
  的假状态。
- Markdown 渲染后再 sanitize；代码复制使用事件委托，不使用 inline `onclick`。
