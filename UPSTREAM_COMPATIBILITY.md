# Upstream Compatibility and SLA Notes

This document records the behavior that was checked while reviewing the gateway. It is intentionally
operational: a provider is considered usable only when its observed behavior, not its brand name,
matches the route that is stored for the channel.

## Compatibility matrix

| Upstream behavior                                                                                                        | Current handling                                                                                                                                                                                                                                                                                                          | Verification                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Base URL ends in `/v1`, or has a provider path prefix                                                                    | Normalized once before constructing OpenAI and Anthropic URLs                                                                                                                                                                                                                                                             | `src/core/compat.test.ts`, `src/util/http.test.ts`                                                                               |
| Azure OpenAI requires a deployment URL, fixed `api-version`, and `api-key` auth                                          | `compat.openai.transport.style=azure` builds the deployment path for probes and live requests through one shared helper; every unique configured deployment is probed, and an inference endpoint is advertised only when all configured deployments expose it; deployment ids provide the model-catalog fallback          | `src/core/upstream-transport.test.ts`, `src/core/probe/capability.test.ts`, `src/proxy/attempt.test.ts`                          |
| An OpenAI-compatible relay uses a custom API prefix or credential header                                                 | `transport.basePath` and `transport.auth` provide strictly validated path and header adaptation without exposing the channel key                                                                                                                                                                                          | `src/core/upstream-transport.test.ts`, `src/api/admin/channels.test.ts`                                                          |
| `/v1/models` is absent or returns a non-standard catalog                                                                 | Save-time validation rejects an unenumerable channel; `custom-model-discovery` can read a configured JSON catalog and persist its model ids                                                                                                                                                                               | `src/core/probe/capability.test.ts`, `src/router/probe.plugin-discovery.test.ts`                                                 |
| Empty capability requests are blocked by a WAF, or the provider exposes a dedicated health endpoint                      | `custom-health-probe` runs concurrently with standard probes and can override reachability only for a matching base-URL origin; it cannot invent endpoint/model support or mask explicit inference authentication failures                                                                                                | `src/core/probe/capability.plugin-health.test.ts`, `plugins/custom-health-probe.test.ts`                                         |
| A channel has separate OpenAI and Anthropic origins, or its native route fails during a live request                     | Health is persisted per channel/protocol. Selection keeps native and alternate routes; after a native switchable failure the same request may try the alternate origin with conversion, while `MAX_UPSTREAM_ATTEMPTS` counts distinct channels only                                                                       | `src/router/health.test.ts`, `src/router/selector.test.ts`, `src/proxy/forward.retry.test.ts`                                    |
| Relay returns 408, 421, 425, 429, 499, or 5xx during inference                                                           | Classified as a switchable upstream failure; a healthy sibling can be tried                                                                                                                                                                                                                                               | `src/proxy/attempt.test.ts`, `src/proxy/forward.retry.test.ts`                                                                   |
| Relay sends `Retry-After` on 429/503 (including an HTTP-date)                                                            | Same-channel replay is suppressed when a delay is explicit; the earliest delay is returned to the client when all candidates fail                                                                                                                                                                                         | `src/proxy/forward.retry.test.ts`                                                                                                |
| OpenAI or Anthropic returns quota headers without `Retry-After` on 429                                                   | Request/token limit, remaining, and reset values are normalized into protocol health. OpenAI durations and Anthropic reset timestamps provide the bounded cooldown fallback; an explicit standard header still wins                                                                                                       | `src/proxy/rate-limit.test.ts`, `src/proxy/forward.retry.test.ts`                                                                |
| Streaming response omits `Content-Type` or reports `text/plain`/`application/octet-stream`                               | A request that asked for streaming is still relayed as SSE for these ambiguous media types; explicit JSON remains buffered. The relay validates JSON event objects, rejects empty/comment-only/HTML streams, and never reports a clean success without a data event                                                       | `src/proxy/attempt.test.ts`, `src/streaming/streaming.test.ts`                                                                   |
| SSE ends without a final blank line, uses CRLF, or carries usage in a late frame                                         | Parser flushes residual data and usage is merged before terminal accounting                                                                                                                                                                                                                                               | `src/streaming/streaming.test.ts`                                                                                                |
| Relay emits one SSE `data:` frame per line without blank separators, or emits NDJSON                                     | `transport.streamFormat` explicitly selects `sse-single-line` or `ndjson`; the gateway normalizes it to standards-compliant SSE before conversion/accounting                                                                                                                                                              | `src/streaming/streaming.test.ts`, `src/proxy/forward.retry.test.ts`                                                             |
| A provider sends `[DONE]`, `message_stop`, or Responses completion/failure and keeps the HTTP body open                  | The first logical terminal marker is authoritative: later frames are discarded, the upstream reader is cancelled once, and health/stats finalize without waiting for EOF. A caller abort after headers cancels upstream, reports `499 client_cancel`, and does not penalize protocol health                               | `src/streaming/streaming.test.ts`, `src/proxy/forward.health.test.ts`                                                            |
| Provider returns an OpenAI/Anthropic error envelope with HTTP 200                                                        | Returned as 502, recorded as an upstream failure, and never counted as success; the completed 200 response is not replayed to avoid duplicate generation cost                                                                                                                                                             | `src/proxy/forward.retry.test.ts`                                                                                                |
| Provider returns HTTP 200 with `success:false`, `ok:false`, a 4xx/5xx `code`, or a failed/cancelled status wrapper       | The wrapper is treated as an upstream error even when the HTTP status is 200; provider text is bounded and the channel key is redacted before the client envelope and health record                                                                                                                                       | `src/proxy/forward.upstream-response.test.ts`                                                                                    |
| Provider returns HTTP 200 with HTML, malformed JSON, or a JSON scalar instead of an inference object                     | Treated as an invalid upstream response: returned as 502, counted as an upstream failure, and applied to protocol health; it is never reported as a successful generation                                                                                                                                                 | `src/proxy/forward.health.test.ts`                                                                                               |
| A non-stream response has the wrong endpoint shape (`choices`, `output`, `data`, or `content` missing/not an array)      | Response conversion is not allowed to manufacture a success from `{}`; the gateway returns 502 and records a protocol failure                                                                                                                                                                                             | `src/proxy/forward.upstream-response.test.ts`                                                                                    |
| Upstream returns HTML/SVG or a credential-containing 4xx body                                                            | The body is bounded, parsed for a safe message, converted to the inbound OpenAI/Anthropic JSON error envelope, served with `nosniff`, and exact channel API keys are redacted                                                                                                                                             | `src/proxy/forward.upstream-response.test.ts`                                                                                    |
| Provider returns an empty 200/204/205/304 inference response                                                             | 204/205/304 can fail over before body handling; an empty completed 200 becomes 502 without unsafe replay; neither is counted as success                                                                                                                                                                                   | `src/proxy/forward.retry.test.ts`, `src/proxy/attempt.test.ts`                                                                   |
| Recovery probe is delayed by one pathological provider or plugin                                                         | Probe workers are bounded (`PROBE_CONCURRENCY = 4`), each Azure channel limits concurrent deployment probes, and the complete channel probe has a 5-second wall-clock deadline (including plugin hooks) with isolated failures                                                                                            | `src/router/probe.test.ts`, `src/router/probe.plugin-health-isolation.test.ts`, `src/core/probe/capability.test.ts`              |
| A probe caller disconnects, or an older probe finishes after a newer update/delete                                       | Caller cancellation is propagated to active requests; `probeOne` discards a cancelled result. Capability and protocol/aggregate health publication uses KV version checks plus probe timestamps, so stale work cannot overwrite or recreate state for a newer channel generation                                          | `src/core/probe/capability.test.ts`, `src/router/probe.test.ts`                                                                  |
| Deno KV is unavailable while a request is completing, or health writes stall                                             | Health transitions are best effort: writes have a one-second caller deadline, a fixed four-worker sink, and a 64-entry total pending bound; overloaded actions are dropped with rate-limited warnings, while data-plane responses and fallback attempts remain authoritative                                              | `src/proxy/forward.health.test.ts`                                                                                               |
| Stats writes stall during a burst of inference errors                                                                    | Stats are fire-and-forget through a four-worker sink with a 256-entry total pending bound; excess advisory deltas are dropped and warning logs are rate-limited, so telemetry cannot accumulate unbounded promises or delay responses                                                                                     | `src/proxy/stats-hooks.test.ts`, `src/chat/orchestrator.test.ts`                                                                 |
| Channel-store reads, upstream headers, or response bodies fail/stall, including implementations that ignore abort/cancel | Selection has a one-second deadline; `fetchWithTimeout` and bounded body reads race a real deadline instead of relying solely on cooperative cancellation. Store failures become 503, client cancellation becomes 499, and cancelled requests do not penalize channel health                                              | `src/proxy/forward.health.test.ts`, `src/proxy/forward.retry.test.ts`, `src/util/http.test.ts`                                   |
| A non-cancellable KV catalog/snapshot scan never settles                                                                 | Route snapshots and the model cache may start one recovery generation after the current flight's lease expires, but retain at most two active generations. All sibling scans remain observed until they settle, and an invalidated old model load cannot replace newer cache data                                         | `src/router/selector.test.ts`, `src/core/models/cache.test.ts`                                                                   |
| A client rotates spoofed `X-Forwarded-For` values to evade load protection                                               | Authenticated credentials take precedence when deriving the rate-limit bucket                                                                                                                                                                                                                                             | `src/api/proxy-routes.test.ts`                                                                                                   |
| An upstream redirects a credential-bearing probe or inference request                                                    | Redirects are rejected by default (`redirect: "error"`) in the shared timeout helper; the built-in health hook additionally requires same-origin targets                                                                                                                                                                  | `src/util/http.test.ts`, `src/core/probe/capability.test.ts`, `src/proxy/attempt.test.ts`, `plugins/custom-health-probe.test.ts` |
| A model catalog or plugin returns unbounded identifiers                                                                  | Model ids are trimmed and capped at 512 characters; each channel/discovery result is bounded to 2,000 ids, and stats/admin/catalog paths apply the same normalization                                                                                                                                                     | `src/core/models/normalize.test.ts`, `src/core/models/discovery.test.ts`, `src/proxy/model.test.ts`                              |
| Plugin balance/check-in, notification SMTP, or scheduled check-in ignores cancellation                                   | Account hooks have a 60-second deadline and tracked global/per-channel capacity. SMTP has a 10-second total deadline and fixed active-send cap; the scheduler has a two-minute settings+sweep deadline, four check-in workers, five-minute backoff, and at most two cancellation-ignoring generations                     | `src/plugins/registry.account.test.ts`, `src/services/notify.test.ts`, `src/services/scheduler.test.ts`                          |
| File logging or advisory stats storage stalls during a burst                                                             | Logger queues are capped at 4,096 entries/4 MiB with 64 KiB records; stats and health use fixed worker/pending bounds and drop only advisory writes with rate-limited diagnostics                                                                                                                                         | `src/services/logger.test.ts`, `src/proxy/stats-hooks.test.ts`, `src/proxy/forward.health.test.ts`                               |
| A source keeps server-side conversation state and cannot re-ingest history per turn (ChatHub)                            | A caller `conversation_id` (or `previous_response_id`) pins the conversation to the channel that served its earlier turns via a soft, TTL-bounded affinity hint; it only reorders already-selected candidates, so health failover is unaffected and stateless upstreams are indifferent to it                             | `src/router/affinity.test.ts`, `src/router/selector.test.ts`                                                                     |
| A source returns deliberation separately from the answer, or names the conversation (ChatHub)                            | `reasoning_content` (streamed as `reasoning_content` deltas / in the message body) carries the chain-of-thought without polluting the answer text; a response-level `conversation_title` lets the built-in chat adopt the source's title instead of spending a separate title-generation turn                             | `plugins/chathub/protocol/events.test.ts`, `src/chat/orchestrator.test.ts`                                                       |
| A source exposes a per-account quota table instead of a monetary balance (ChatHub)                                       | The turn's `throttling.metering` table is cached per channel and surfaced in the balance column (`remainingAllowance` 0 = capability hard-disabled); it is read from the answer frame at no extra upstream cost and never spends a turn to refresh                                                                        | `plugins/chathub/metering-store.test.ts`, `plugins/chathub/protocol/client.test.ts`                                              |
| A stateful source accumulates idle cloud conversations (ChatHub)                                                         | Sticky bindings idle past one hour are swept from the plugin's own key-space (request-path, self-throttled, no host scheduler), and the matching cloud conversation is deleted upstream via the m365.cloud server action using a per-account token; cloud reclamation is best-effort and never blocks freeing local state | `plugins/chathub/session-store.test.ts`, `plugins/chathub/cloud.test.ts`                                                         |

## Known provider-specific gaps

These behaviors are not silently guessed by the router:

- Providers that require per-request signatures, query credentials, or a custom request body need a
  dedicated adapter. The plugin type declares request and response hooks, but those hooks are not
  currently invoked by the forwarding path.
- JSON text sequences (record-separator framing), WebSockets, gRPC, and binary framing still need
  dedicated stream adapters. `ndjson` means newline-delimited JSON only; the gateway does not guess
  incompatible framing from arbitrary bytes.

When adding an adapter, keep endpoint selection and model enumeration in the capability snapshot. Do
not add a brand-specific branch to `proxy/forward.ts`.

## Plugin hook trust and timeout boundaries

Plugins are statically registered, trusted, in-process adapters. `PluginContext` reduces accidental
coupling but is not a sandbox: a hook receives the channel record and API key, and synchronous CPU
work cannot be preempted by an `AbortSignal`. Do not load arbitrary user-supplied plugin code.

`healthProbe` is deliberately a control-plane hook. It runs during save and periodic control-plane
probing, in parallel with standard protocol checks. The caller is released after
`PLUGIN_HEALTH_PROBE_TIMEOUT_MS` even if a hook ignores cancellation; hook exceptions, timeouts, and
malformed results fall back to the standard probe. A healthy result cannot override explicit 401/403
evidence from inference endpoints, because a public health URL does not prove the channel key is
valid. Results are applied only to a protocol whose configured base URL has the same origin as the
health target, so a split-origin channel cannot use one health endpoint to bless the other protocol.
The built-in HTTP hook additionally rejects redirects and cross-origin targets, caps inspected
bodies at 64 KiB, never logs response bodies, and truncates persisted messages.

Balance and check-in hooks use `PLUGIN_ACCOUNT_OPERATION_TIMEOUT_MS` as one wall-clock budget and
receive the linked caller/deadline signal. Their raw Promises remain tracked after a timeout: at
most two generations per channel/plugin operation and 64 globally may remain active. Manual and
scheduled check-ins also share one provider side effect per channel. A disconnected balance caller
is cancelled; a disconnected manual check-in caller does not cancel the shared side effect.

A successful manual balance query stores only display-safe fields (remaining, total, unit, and
summary), never the raw provider payload. The channel list returns that snapshot and its query time.
A later query failure keeps the last successful value and records a bounded error; snapshots are
tied to the channel configuration generation and never participate in data-plane routing.

The data-plane `transformRequest`, `transformResponse`, and `signRequest` hooks remain disconnected
by design. Safely enabling them requires all of the following contracts to be implemented and tested
together:

- Recreate a fresh request body for every same-channel retry and cross-channel attempt; a hook must
  never consume the only replayable copy.
- Apply request transformation before signing on every attempt, bind both to the client cancellation
  signal, and enforce a small deadline that cannot silently multiply the retry budget.
- Prevent transformed URLs, redirects, and hop-by-hop headers from forwarding credentials to another
  origin.
- Preserve streaming backpressure and cancellation. A response hook cannot buffer or consume an SSE
  body before usage accounting/conversion, and an error after response headers are sent cannot
  trigger transparent failover.

Until those invariants exist, protocol-specific path/query/auth differences belong in the typed
transport adapter rather than a general plugin hook.

## Control-plane security boundaries

`ADMIN_TOKEN` is optional only for a genuinely local control plane. When it is unset, the admin API
accepts request URLs whose hostname is loopback (`localhost`, a `.localhost` name, `127.0.0.0/8`, or
`::1`) and rejects remote authorities. For every admin request, the `Host` authority must match the
parsed request URL, and a browser `Origin` must match the complete request origin, including scheme
and port. These checks also apply when a token is configured, closing cross-origin and DNS-rebinding
paths instead of relying on a hostname prefix check. See `src/api/admin/auth.test.ts`.

Admin responses redact channel and plugin credentials. A mask is a request to retain the stored
value only while its credential scope stays on the same origin. Changing an upstream origin requires
the channel API key again; changing a plugin URL/base origin similarly requires password, token,
cookie, and other secret fields again. A same-origin path change can retain them. This prevents a
masked credential from silently following a check-in, balance, model catalog, or health target to
another origin. See `src/api/admin/channels.test.ts`.

Channel PUT and DELETE use the versionstamp read before validation. A stale DELETE returns `409`
when a concurrent PUT has committed first, leaving the new configuration and its owned state intact
(`src/api/admin/channels.test.ts`).

## Azure and custom transport configuration

The transport adapter is currently configured through the admin API. An Azure channel can use one
deployment for every model (`transport.deployment`) or map client-visible model ids to deployments
(`modelMap`). A per-model mapping wins over the default deployment. Every unique deployment in that
configuration is probed on save/recovery; a capability is available only when all of those
deployments pass the corresponding endpoint check. Deployment names, API versions, base paths, and
custom header names are validated before the channel is probed or persisted. Azure error bodies with
explicit `OperationNotSupported`, `DeploymentNotFound`, or equivalent codes are treated as missing
capability even when the HTTP status is 400; an ordinary validation 400 still proves that the
endpoint exists.

```json
{
	"name": "azure production",
	"apiKey": "<azure-resource-key>",
	"compat": {
		"openai": {
			"baseUrl": "https://my-resource.openai.azure.com",
			"transport": {
				"style": "azure",
				"apiVersion": "2025-04-01-preview"
			}
		}
	},
	"modelMap": {
		"gpt-4o": "production-gpt-4o"
	}
}
```

For a non-Azure relay, omit `style` and configure only the differences. The credential value always
comes from the redacted channel `apiKey`; transport configuration stores no second secret. An empty
`apiKey` is accepted only when every enabled protocol on the channel explicitly sets `auth.mode` to
`none`. `streamFormat` is optional and should be set only when the upstream deliberately violates
standard SSE framing. Supported values are `sse`, `sse-single-line`, and `ndjson`.

```json
{
	"baseUrl": "https://relay.example/provider",
	"transport": {
		"basePath": "/openai-compatible",
		"streamFormat": "ndjson",
		"auth": {
			"mode": "custom",
			"headerName": "x-provider-token",
			"scheme": "Token"
		}
	}
}
```

## SLA operating guidance

1. Use `/health` for process liveness and `/ready` for control-plane readiness. `/ready` reports KV
   availability and the configured/enabled channel count; it intentionally does not perform a live
   generation request.
2. Keep at least two independent channels for important models. A 429/5xx on one channel is only
   useful for SLA if a sibling can serve the same model.
3. Prefer an explicit `Retry-After` policy at providers that rate-limit. On a 429 without it, the
   gateway can derive a bounded delay from OpenAI `x-ratelimit-reset-*` or Anthropic
   `anthropic-ratelimit-*-reset`; it caps provider delays at `MAX_BACKOFF_MS` and propagates the
   earliest candidate delay when it cannot route the request.
4. Treat the persisted capability snapshot as time-sensitive. Save-time probes and the periodic
   probe loop refresh it; a manual model list is an explicit enumeration override, not evidence that
   an inference endpoint exists. A health hook can override reachability only for a same-origin
   protocol and never turns an all-missing endpoint map into a route.
5. Monitor repeated check-in sweep timeouts and notification-capacity warnings. A timed-out sweep
   keeps successful per-channel timestamps, retries only after backoff, and never marks the day
   complete until every due channel succeeds.
6. Run `deno task verify` before deploying. The proxy, stream, probe, plugin, and health regression
   tests are designed to run without network access.
