# heimdall-next

Deno + TypeScript LLM API gateway. It accepts both the OpenAI and the Anthropic wire protocols on
public routes, then routes each request to one of many configured upstream channels based on that
channel's _compatibility_ rather than a rigid "channel type": a channel declares (and is probed for)
what each protocol can serve, and the gateway converts between protocols whenever the client's
protocol and the chosen channel's protocol differ. On top of the proxy sit two products: an admin
console (`/admin` + `ui/index.html`) for channels, health, stats, plugins and settings, and a Web
Chat product (`/api/chat` + `ui/chat.html`) with its own SQLite-backed conversation store.

Entry point is `main.ts`; the intended design is documented in Chinese in `ARCHITECTURE.md` (§4's
directory tree is out of date — trust the real tree).

## Verification gate

`deno task verify` must pass before any work is considered done. It runs, in order:

| Task        | Command behind it                                                                        | What it does                                                                                                                 |
| ----------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `fmt:check` | `deno fmt --check main.ts main.test.ts src scripts tests deno.json`                      | Formatting is exactly what `deno fmt` produces                                                                               |
| `lint`      | `deno lint main.ts main.test.ts src scripts tests`                                       | Deno's recommended rules, minus `require-await`                                                                              |
| `check`     | `deno check --frozen main.ts`                                                            | Type-checks the whole graph from the entrypoint; `--frozen` forbids lockfile drift                                           |
| `test`      | `deno test --frozen --unstable-kv --unstable-worker-options -A main.test.ts src scripts` | Unit suite: ~1350 `Deno.test` cases across 78 `*.test.ts` files in `src/`, plus `main.test.ts` and `scripts/migrate.test.ts` |

`deno task e2e` (`deno test ... tests/e2e`) is **separate and not part of `verify`**. It spawns the
real `main.ts` and real fake-upstream servers on OS-assigned ports and pushes actual bytes over
sockets (see `tests/e2e/harness.ts`). It is slow and binds ports; run it when touching streaming,
framing, WebSockets or shutdown. `deno task verify:all` = `verify` + `e2e`.

Other tasks: `start` / `dev` (needs `.env`), `migrate` (one-shot legacy KV migration).

## Code style

From `deno.json`'s `fmt` block — these are the real values, not defaults:

- **Tabs** for indentation (`useTabs: true`)
- **Line width 100** (`lineWidth: 100`)
- **No semicolons** (`semiColons: false`)

Lint excludes exactly one rule: `require-await` (async functions with no `await` are intentional in
places — they satisfy an async interface).

Run `deno task fmt:check` and let `deno fmt` do the work. Never hand-format: the formatter's
line-breaking choices for long call chains and object literals are not guessable, and hand-wrapped
code fails `fmt:check` on lines you did not touch.

Imports use the `deno.json` import map (`hono`, `@std/assert`, `@b-fuze/deno-dom`, …) and explicit
relative `.ts` extensions for local modules.

## Comment convention (get this right)

Comments in this codebase explain **why**, and they routinely name the specific bug, failure mode,
or incident the code prevents. A comment that restates the code is worse than no comment. When a
constant has an unobvious value, the comment says what was observed at that boundary. Verbatim, from
`src/config/constants.ts`:

```ts
/**
 * How long a `dead` channel stays out of live selection before it decays back to
 * `uncertain` and is given another chance.
 *
 * `dead` must be a long bench, never a grave. `consecutiveFailures` only decays
 * on success, and a `dead` channel receives no traffic that could produce one,
 * so without a time-based exit the only escape is a successful probe. Any
 * condition that keeps probes failing — a tight probe budget against a slow
 * upstream, a probe-only network path, an upstream that rejects the probe's
 * request shape — therefore removed the channel from the pool permanently, with
 * no operator-visible way back short of deleting and recreating it.
 *
 * Anchored on `lastFailureAt`, so a channel that keeps failing keeps being
 * re-benched rather than flapping every interval.
 */
export const DEAD_RECOVERY_MS = 30 * 60_000
```

Two more conventions:

- **Module header comments** state what a file owns and, explicitly, what it does _not_. See
  `src/proxy/forward.ts:28-36` ("Responsibilities kept here (and ONLY here)…") and
  `src/proxy/attempt.ts:19-25` ("It performs no health writes itself — `forward.ts` owns those
  transitions").
- **Doc comments on exported types explain the design decision**, not the syntax. E.g.
  `AttemptOutcome`'s `mayHaveGenerated` in `src/proxy/attempt.ts:38-46` explains the
  duplicate-billing hazard rather than describing "an optional boolean".

Comments are in English. Occasional Chinese terms appear where they mirror `ARCHITECTURE.md` (e.g.
`打回` for a rejected channel save); keep new prose English.

## Architecture map

Real layout, from the tree (not `ARCHITECTURE.md`):

| Path                | What belongs here                                                                                                                                                                                                                                |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `main.ts`           | Assembly + startup order: env → KV → chat store → routers → background workers → listener → graceful shutdown                                                                                                                                    |
| `src/config/`       | `constants.ts` (every tunable timing/limit, heavily commented), `env.ts` (validate process env, fail loudly)                                                                                                                                     |
| `src/types/`        | Shared type vocabulary only, imports nothing: `protocol.ts` `channel.ts` `capability.ts` `stats.ts` `chat.ts` `plugin.ts` `sse.ts`                                                                                                               |
| `src/core/`         | Pure decision logic. `compat.ts` (the single place deciding servability/model routing/conversion need), `upstream-transport.ts` (URL, query, auth-header, deployment shaping — shared by probe and proxy)                                        |
| `src/core/convert/` | Protocol conversion: `to-openai.ts` `to-anthropic.ts` `responses.ts` `stream.ts` `shared.ts` `index.ts` `types.ts`                                                                                                                               |
| `src/core/models/`  | Model catalog: `discovery.ts` `normalize.ts` `cache.ts`                                                                                                                                                                                          |
| `src/core/probe/`   | Capability probing: `capability.ts`, `save.ts` (probe-on-save)                                                                                                                                                                                   |
| `src/router/`       | `selector.ts` (candidate selection + ordering), `health.ts` (health state machine, cooldowns), `probe.ts` (background probe loop)                                                                                                                |
| `src/proxy/`        | Data plane: `request.ts` (parse inbound), `model.ts` (extract model id), `attempt.ts` (one upstream exchange), `forward.ts` (candidate loop + response assembly), `rate-limit.ts` (provider 429/limit headers), `stats-hooks.ts`                 |
| `src/streaming/`    | `sse.ts` (parser/framing), `pump.ts` (`relayWithUsage`, `relayFramedWithUsage`), `convert.ts` (`convertStream`, cross-protocol), `usage.ts`                                                                                                      |
| `src/store/`        | `kv.ts` (shared KV handle + key-space), `channels.ts` `capabilities.ts` `settings.ts` `stats.ts` `memory.ts` (KV); `chat.ts` + `sqlite.ts` + `asset-links.ts` (Web Chat)                                                                         |
| `src/api/`          | `proxy-routes.ts` (public OpenAI/Anthropic routes, thin), `chat.ts` + `chat-ws-session.ts` (Web Chat HTTP/WS), `static.ts` (UI + CSP), `peer-scope.ts` (shared rate-limit scoping)                                                               |
| `src/api/admin/`    | `index.ts` (composition + single auth gate), `auth.ts` `channels.ts` `stats.ts` `settings.ts` `plugins.ts` `logs.ts` `memory.ts` `serialize.ts` (redaction)                                                                                      |
| `src/chat/`         | Web Chat brain: `orchestrator.ts` (tool loop, runs), `context-window.ts` `think-tags.ts` `rate-limit.ts`                                                                                                                                         |
| `src/chat/tools/`   | Tool registry and implementations: `registry.ts` `web-tools.ts` `search-provider.ts` `bing-serp.ts` `fetch-page.ts` `html-text.ts` `readable-markdown.ts` `extract-host.ts` `extract-worker.ts` `cookie-jar.ts` `memory-tools.ts` `untrusted.ts` |
| `src/plugins/`      | `base.ts` `registry.ts` `context.ts` + `builtin/` (`generic-checkin.ts`, `openai-balance.ts`, `newapi-balance.ts`, `custom-model-discovery.ts`, `custom-health-probe.ts`)                                                                        |
| `src/services/`     | Process-level services: `logger.ts` `notify.ts` `scheduler.ts` `readiness.ts`                                                                                                                                                                    |
| `src/util/`         | `log.ts` `http.ts` `auth.ts` `id.ts` `time.ts` `ratelimit.ts` `bounded-flight.ts` `host-gate.ts` (hostname/SSRF gate for model-chosen URLs)                                                                                                      |
| `ui/`               | Static, no build step: `index.html`+`app.js`+`style.css` (console), `chat.html`+`chat.js`+`chat-boot.js`+`chat.css`, shared `utils.js` `theme.js` `variables.css` `components.css` `refresh.css`                                                 |
| `tests/e2e/`        | Socket-level tests + `harness.ts`                                                                                                                                                                                                                |
| `scripts/`          | `migrate.ts` (legacy KV), `inspect-tool-calls.ts` (read-only diagnostic)                                                                                                                                                                         |

### Request lifecycle

1. `api/proxy-routes.ts` — meter by peer, authenticate the proxy key, read the body under a
   size/time bound.
2. `proxy/request.ts::parseInbound` — endpoint kind, model id (`proxy/model.ts`), stream flag,
   multipart/attachment.
3. `proxy/forward.ts::forwardInference` — one bounded `selectCandidatesDetailed` snapshot
   (`router/selector.ts` + `core/compat.ts`), then iterate candidates within `MAX_UPSTREAM_ATTEMPTS`
   distinct channels / `MAX_TOTAL_ATTEMPTS` absolute.
4. `proxy/attempt.ts::runAttempt` — build URL/headers/body (`core/upstream-transport.ts`, model
   mapping, optional inbound conversion), `fetch` with hard deadlines, same-channel 5xx retries,
   then **classify** into `success` / `switch` / `request_error` / `client_error`. No health writes
   here.
5. `forward.ts::buildSuccess` — convert the response if needed, then either relay the stream
   (`streaming/pump.ts` passthrough or `streaming/convert.ts` cross-protocol) or buffer and validate
   the non-streaming JSON shape.
6. Client gets the response; `router/health.ts` transitions and `store/stats.ts` counters are
   written behind best-effort sinks, off the response path.

## Storage

**Deno KV** (default `DATA_DIR/heimdall.db`, `KV_PATH` to override, `:memory:` for throwaway) holds
the control plane. Every prefix is declared in `src/store/kv.ts`'s `KV_KEYS`:

| Prefix                                                         | Contents                                            |
| -------------------------------------------------------------- | --------------------------------------------------- |
| `["channels", id]`                                             | Channel records                                     |
| `["health", id]` and `["health", id, protocol]`                | Health state, incl. per-protocol                    |
| `["capabilities", id]`                                         | Probed capability snapshots                         |
| `["settings"]`                                                 | The single global settings record                   |
| `["stats","daily",date]`, `["stats","model_daily",date,model]` | Daily and per-model counters                        |
| `["plugin", pluginId, channelId, key]`                         | Namespaced plugin scratch space                     |
| `["checkin", channelId]`, `["balance", channelId]`             | Check-in and balance snapshots                      |
| `["memory", id]`                                               | Durable assistant notes (global, no per-user scope) |

`initKv` never falls back to volatile memory — a bad path fails startup loudly.

**SQLite** (`src/store/sqlite.ts`, over Deno's built-in `node:sqlite`) holds **only the Web Chat
product**: conversations, messages, asset metadata, runs and events. Binary assets go to
`DATA_DIR/files`, not the DB.

Channel records are stored as V8-serialized KV values, so **adding a field needs no migration** —
old records simply lack it. There is a size ceiling though: Deno KV rejects a value over 64 KiB, and
`MAX_CHANNEL_RECORD_BYTES = 48 * 1024` (`src/api/admin/channels.ts:110`) rejects an oversized record
at the API edge with a 400, measured on the JSON form to keep headroom against the V8 encoding.

## Testing conventions

Runner is the built-in `Deno.test` with `@std/assert` — no external framework. Tests are co-located
as `*.test.ts` next to the module. Large subjects are split by concern rather than growing one file:
`forward.failover.test.ts`, `forward.health.test.ts`, `forward.retry.test.ts`,
`forward.stats.test.ts`, `forward.upstream-response.test.ts`. Test names are full sentences
describing behaviour, e.g. `"a misconfigured 404 endpoint
fails over to a healthy sibling"`,
`"updateSettings: the CAS guards creation of the first
record"`. Upstreams are always faked; the
unit suite never touches the network.

**Idiom A — in-memory KV.** Note the `permissions` block: tests that open a KV need it (and the
object form of `Deno.test`).

```ts
Deno.test({
	name: "a misconfigured 404 endpoint fails over to a healthy sibling",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		try {
			await upsertChannel(channel("healthy-sibling", model, 1))
			// … exercise the subject
		} finally {
			await drainHealthSinkForTesting()
			kv.close()
		}
	},
})
```

**Idiom B — swap `globalThis.fetch`, restore in `finally`.**

```ts
const originalFetch = globalThis.fetch
globalThis.fetch = ((input: RequestInfo | URL) => {
	// assert on the URL/headers, answer with a canned Response
	return Promise.resolve(completion("sibling served it"))
}) as typeof fetch
try {
	// …
} finally {
	globalThis.fetch = originalFetch
}
```

Test-only escape hatches follow a `*ForTesting` naming convention and are exported from the
production module: `setKvForTesting` (`store/kv.ts`), `drainHealthSinkForTesting`
(`proxy/forward.ts`), `drainStatsSinkForTesting` (`proxy/stats-hooks.ts`),
`resetChatStoreForTesting`, `resetCookieJarForTesting`, `allowLoopbackForTesting`, …

**Always drain the health and stats sinks before closing the KV.** Both are fire-and-forget; a
pending write landing on a closed KV throws `BadResource` and shows up as an unrelated flaky test
later in the run. Drain, do not `sleep`.

## Admin API conventions

- Mounted under `/admin` with a **single auth gate** (`src/api/admin/auth.ts`) in front of every
  sub-router, so handlers never repeat the check. Without `ADMIN_TOKEN`, only real loopback peers
  are accepted; cross-origin and forged-`Host` requests are rejected.
- **One envelope for every failure**: `{ error: { message, type, ...detail } }`. `type` is a stable
  machine token the UI switches on (`invalid_request_error`, `validation_error`, `conflict_error`,
  `not_found`, `auth_error`, `internal_error`); `message` is written for an admin deciding what to
  do next. Unmodelled throws become `internal_error` plus an `errorId`, with the detail going only
  to the log — raw messages have historically carried KV paths and upstream credentials.
- **Optimistic concurrency on every mutating write.** The client must send the `version` (KV
  versionstamp) it was shown: in the JSON body for `PUT`, as `?version=` for `DELETE`. A missing
  version is a 400 (`invalid_request_error`) — never treated as "latest" — and a mismatch is a **409
  `conflict_error`**. See `staleWriteError` in `src/api/admin/channels.ts:626`. The check runs
  before any probe or upstream call, so a stale form costs nothing.
- **Secrets are never echoed.** `serializeChannel` returns `apiKeyMasked`/`hasApiKey` and masks
  plugin values and URL credentials with `SECRET_MASK` (`api/admin/serialize.ts`). On write, a
  submitted mask (or an omitted field) means "keep the stored value" — except when the upstream
  origin changed, where the credential must be resubmitted so an invisible old secret is not sent to
  a new host.

## Hard rules — do not break these

1. **Never replay a non-idempotent generation across channels.** Duplicate billing is the worst
   failure this gateway can produce. `isReplaySafe` (`src/proxy/attempt.ts:67`) allows a repeat only
   for GET/HEAD or with a usable idempotency key; `mayHaveGenerated` on a `switch` outcome marks the
   ambiguous cases (timeouts, 408, image generation) and `forward.ts:1222` stops failover there. A
   client idempotency key does **not** make cross-provider failover safe — independent providers do
   not share a deduplication store.
2. **Streaming and non-streaming must produce the same semantics.** A response must not gain or lose
   content, usage, or an error classification based only on `stream`. Conversion changes the wire
   format, never the token count.
3. **Health and stats writes are best-effort control plane.** They must never delay or fail a client
   response: bounded sinks, fixed concurrency, capped pending, drop and rate-limited warn when KV
   stalls. Never `await` a health write on the response path outside the existing
   `bestEffortHealthUpdate` / `HEALTH_UPDATE_TIMEOUT_MS` pattern.
4. **No god functions.** `ARCHITECTURE.md:978` states the rule (one responsibility per file; avoid
   the legacy 350-line `proxy.forward`). Several files currently violate it and are being split —
   `src/chat/orchestrator.ts` (~4600 lines), `src/proxy/forward.ts` (~1430), `src/store/chat.ts`
   (~2140), `src/core/probe/capability.ts` (~1290). Do not add to them; extract instead.
5. **Credentials must never cross to another origin.** The transport/auth layer
   (`src/core/upstream-transport.ts`) shapes auth headers and refuses hop-by-hop names; plugin
   check-in/balance/health/catalog URLs are pinned same-origin with the channel base URL
   (`plugins/builtin/generic-checkin.ts`, `custom-health-probe.ts`), and changing an origin
   invalidates masked credential reuse.
6. **Model-chosen URLs go through the host gate.** Anything a model asks the gateway to fetch passes
   `src/util/host-gate.ts` before a socket opens; it classifies the literal without consulting DNS.
   Do not add a fetch path that bypasses it.

## Known debt (in progress — do not "discover" and re-plan around it)

- **Three near-duplicate stream relay drivers in `src/streaming/`**: `relayWithUsage` (verbatim
  passthrough), `relayFramedWithUsage` (normalizes single-line/NDJSON framing), and `convertStream`
  in `convert.ts` (cross-protocol). They share cancellation, idle-guard and usage-sniffing logic by
  copy. Consolidation is planned; keep behaviour identical across all three when you touch one.
- **`src/chat/orchestrator.ts` is oversized** and mixes the tool loop, image generation, `ask_user`,
  context assembly, title generation and stats hooks. Being split.
- **`ui/*.js` are classic scripts, not ES modules** — loaded via plain `<script src>` with
  cache-busting query strings, sharing globals. That is why several tests
  (`api/admin/ui-contract.test.ts`, `chat/ws-streaming.test.ts`, `chat/ui-branch.test.ts`,
  `chat/client-stop-gate.test.ts`) assert on the UI source _as text_ rather than importing it. Odd,
  but deliberate for now.
- **No shared unit-test helper module yet.** `freshKv()`-style helpers and fetch stubs are
  duplicated per test file. A `src/testing/` module is being added; until it exists, copy the local
  idiom rather than inventing a new one.
