/**
 * Centralized, tunable runtime constants.
 *
 * Everything that influences timing, retries, or cooldown behavior lives here
 * so the gateway's behavior can be audited and adjusted in one place. Values
 * carried over from the legacy implementation are noted where they were
 * deliberately changed to fix a bug.
 */

// ---------------------------------------------------------------------------
// Health / cooldown state machine
// ---------------------------------------------------------------------------

/** Cooldown applied when an upstream returns 429 (rate limited). */
export const RATE_LIMIT_COOLDOWN_MS = 10 * 60_000
/** Cooldown applied on 503 / upstream temporarily unavailable. */
export const SERVICE_UNAVAILABLE_MS = 2 * 60_000
/** Cooldown applied on connection/network errors. */
export const NETWORK_ERROR_MS = 5 * 60_000
/** Upper bound for exponential cooldown backoff. */
export const MAX_BACKOFF_MS = 30 * 60_000
/**
 * Fraction of the computed backoff applied as random jitter (± this ratio).
 * Prevents a "thundering herd" where channels that share an upstream all cool
 * down, expire, and are re-probed in lockstep.
 */
export const COOLDOWN_JITTER_RATIO = 0.2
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

// ---------------------------------------------------------------------------
// Probing (active health recovery)
// ---------------------------------------------------------------------------

/** How often the background probe loop runs. */
export const PROBE_INTERVAL_MS = 5 * 60_000
/**
 * Per-request upstream timeout inside a capability probe.
 *
 * This has to stay in proportion to what a real request is allowed (see
 * `NONSTREAM_RESPONSE_TIMEOUT_MS`). A probe that gives up far sooner than the
 * data plane does not measure "is this channel usable?", it measures "is this
 * channel fast?" — and a slow-but-working upstream (reasoning models, cold-start
 * relays, queueing proxies) then reports as unreachable on every single sweep
 * while serving live traffic perfectly well. Being generous here costs a stalled
 * probe some wall-clock; being stingy silently benched healthy capacity.
 */
export const PROBE_TIMEOUT_MS = 30_000
/**
 * Hard wall-clock deadline for one complete channel capability probe.
 *
 * Larger than `PROBE_TIMEOUT_MS` because one probe fans out across protocols and
 * optional plugin hooks. Interactive callers (an admin saving a channel) pass a
 * shorter explicit budget rather than making this default stricter for everyone.
 */
export const CHANNEL_PROBE_TIMEOUT_MS = 45_000

// ---------------------------------------------------------------------------
// Proxy attempts / retries
// ---------------------------------------------------------------------------

/** Distinct channels to try before giving up on a request. */
export const MAX_UPSTREAM_ATTEMPTS = 3
/** Retries against the SAME channel for transient 5xx before moving on. */
export const SAME_CHANNEL_5XX_RETRIES = 2
/** Absolute ceiling on total attempts (safety valve against loops). */
export const MAX_TOTAL_ATTEMPTS = 20
/**
 * Longest a rate-limited request will be held waiting for a `Retry-After`.
 *
 * Only ever paid when there is no other channel to try: with somewhere to fail
 * over to, switching is strictly better than waiting. Alone, the choice is
 * between waiting out a delay the provider itself named and returning a failure
 * for a channel that is merely busy — but the client is blocked meanwhile, and
 * a provider may name minutes. Past this the honest answer is the 429, with the
 * delay in `Retry-After` for the caller to schedule.
 */
export const MAX_RATE_LIMIT_WAIT_MS = 10_000

// ---------------------------------------------------------------------------
// Timeouts
// ---------------------------------------------------------------------------

/**
 * Time-to-first-byte for NON-streaming upstream responses.
 * FIX: legacy used 10s, which truncated slow reasoning models well within
 * their normal latency. Raised to a realistic ceiling.
 */
export const NONSTREAM_RESPONSE_TIMEOUT_MS = 120_000
/** Max idle gap allowed between streaming SSE frames before aborting. */
export const STREAM_IDLE_TIMEOUT_MS = 120_000
/** Grace period to let a cancelled upstream stream close cleanly. */
export const STREAM_CANCEL_TIMEOUT_MS = 250
/** Timeout for the secondary read that recovers usage after a stream ends. */
export const USAGE_READ_TIMEOUT_MS = 10_000
/** Timeout for small internal/compact requests (e.g. token counting). */
export const COMPACT_REQUEST_TIMEOUT_MS = 60_000
/** Maximum time a control-plane health write may delay a data-plane terminal. */
export const HEALTH_UPDATE_TIMEOUT_MS = 1_000
/** Maximum time an orchestrator readiness probe may wait for the control-plane store. */
export const READINESS_TIMEOUT_MS = 1_000
/** Maximum time the data plane may wait for a KV-backed routing snapshot. */
export const ROUTE_SELECTION_TIMEOUT_MS = 1_000
/** Maximum time a public proxy request may wait for settings/catalog KV reads. */
export const PROXY_CONTROL_PLANE_TIMEOUT_MS = 1_000
/** Total time allowed to receive a buffered public request body. */
export const PROXY_REQUEST_BODY_TIMEOUT_MS = 120_000
/** Timeout for downloading generated image URLs before persisting them. */
export const GENERATED_IMAGE_DOWNLOAD_TIMEOUT_MS = 30_000
/** Maximum size for a single uploaded or generated chat asset. */
export const MAX_CHAT_ASSET_BYTES = 25 * 1024 * 1024
/**
 * Ceiling on a source image sent upstream for image-to-image generation.
 *
 * Far below `MAX_CHAT_ASSET_BYTES` on purpose. A stored asset costs disk once,
 * but every edit uploads the source again as a multipart binary attachment. At
 * the 25 MiB an upload is allowed to be, one edit would already exceed the body
 * limits many providers enforce. 6 MiB comfortably holds a photograph or a
 * screenshot at native resolution while keeping repeated edit requests bounded.
 */
export const MAX_IMAGE_EDIT_SOURCE_BYTES = 6 * 1024 * 1024
/** Maximum attachments accepted in one chat turn. */
export const MAX_CHAT_ASSETS_PER_MESSAGE = 8
/** Maximum combined attachment bytes accepted in one chat turn. */
export const MAX_CHAT_TOTAL_ASSET_BYTES = 25 * 1024 * 1024
/**
 * Ceiling on the total bytes the chat asset store may hold.
 *
 * The per-asset and per-message limits each bound a single request, and the
 * upload rate limit bounds how fast requests arrive — none of them bounds the
 * sum. An asset attached to a message is retained indefinitely (only unlinked
 * ones are reclaimed, and only after a day), so ordinary sustained use grows
 * without limit until the disk is full. That failure is not confined to chat: the
 * KV store the whole gateway runs on shares the volume, so the proxy stops
 * routing because a chat attachment could not be written.
 *
 * Generous for the personal deployment this targets — hundreds of screenshots or
 * dozens of generated images — and small enough to leave room on a modest VPS.
 * An operator who needs more should raise it deliberately, having thought about
 * the volume.
 */
export const MAX_CHAT_STORED_ASSET_BYTES = 2 * 1024 * 1024 * 1024
/** Unsent uploads older than this are reclaimed on startup and later uploads. */
export const CHAT_UNLINKED_ASSET_TTL_MS = 24 * 60 * 60_000
/**
 * Requests per minute allowed on the chat surface, per peer address.
 *
 * A fixed value rather than a stored setting: this is the only metering on a
 * surface whose access control lives outside the gateway, so it must not depend
 * on a control-plane read that can be slow or fail. Sized for a browser, which
 * makes many small requests while opening a conversation and rendering its
 * attachments — the intent is to bound a runaway script, not to ration a person.
 *
 * Metered on its own bucket so the chat page and API clients cannot starve each
 * other.
 */
export const CHAT_RATE_LIMIT_PER_MIN = 240
/**
 * Uploads per minute allowed on the chat surface, per peer address.
 *
 * Drawn in addition to the general chat budget. An upload is the only chat
 * request that writes an unbounded amount to disk, so spending the general
 * allowance on 25 MiB bodies has to be ruled out separately: at the chat limit
 * alone a caller could write several gigabytes a minute. This still admits a
 * full `MAX_CHAT_ASSETS_PER_MESSAGE` attachment set several times over per
 * minute, which is well beyond what composing a message requires.
 */
export const CHAT_UPLOAD_RATE_LIMIT_PER_MIN = 30
/**
 * Failed admin authentications allowed per minute, per peer address.
 *
 * The admin plane holds every channel credential, and `ADMIN_TOKEN` length is
 * only warned about rather than enforced, so an operator-chosen short token is
 * guessable at the server's full request rate with nothing to slow it down. A
 * fixed constant, not a stored setting: an unauthenticated caller must not be
 * able to make the gateway read its control plane, and a malformed stored value
 * must not be able to switch this off.
 *
 * Generous for a person mistyping a token, useless for a guessing loop.
 */
export const ADMIN_AUTH_FAILURES_PER_MIN = 20

// ---------------------------------------------------------------------------
// Background maintenance (retention / reconciliation)
// ---------------------------------------------------------------------------

/** How often the maintenance sweep runs (stats retention, stale streams, orphan files). */
export const MAINTENANCE_INTERVAL_MS = 6 * 60 * 60_000
/** Daily stats/per-model buckets older than this many days are reclaimed. */
export const STATS_RETENTION_DAYS = 90
/** Upper bound on records removed by one maintenance pass, to keep it bounded. */
export const STATS_PRUNE_MAX_DELETES = 1_000
/** Maximum prune iterations per sweep, so a large backlog cannot spin forever. */
export const STATS_PRUNE_MAX_ROUNDS = 20
/** Maximum buffered body accepted by public inference endpoints. */
export const MAX_PROXY_REQUEST_BYTES = 32 * 1024 * 1024
/** Maximum provider/client model identifier length retained by the gateway. */
export const MAX_MODEL_ID_CHARS = 512
/** Maximum model identifiers retained from one channel or discovery hook. */
export const MAX_MODELS_PER_CHANNEL = 2_000
/** Multipart framing allowance above the actual chat asset size. */
export const MAX_CHAT_UPLOAD_REQUEST_BYTES = MAX_CHAT_ASSET_BYTES + 1024 * 1024
/** Maximum buffered non-streaming response accepted from an upstream. */
export const MAX_NONSTREAM_RESPONSE_BYTES = 40 * 1024 * 1024
/** Maximum buffered characters for one incomplete SSE frame. */
export const MAX_SSE_FRAME_CHARS = 1024 * 1024
/** Maximum JSON payload accepted by chat metadata endpoints. */
export const MAX_CHAT_JSON_REQUEST_BYTES = 256 * 1024
/** Maximum text frame accepted by the chat WebSocket. */
export const MAX_CHAT_WS_MESSAGE_CHARS = 256 * 1024

/**
 * `ask_user` question and answer bounds.
 *
 * Shared rather than local to the orchestrator because three layers enforce
 * them independently — the tool schema and its parser, the WebSocket payload
 * validator, and the store transaction that accepts the answers. When those
 * numbers were written out separately, raising the question cap in one place
 * left the socket rejecting the fourth answer of a question set the model was
 * already allowed to ask.
 *
 * Questions and options multiply rather than add: every option is enumerated in
 * each request that offers the tool, and every answer is replayed in each later
 * round. Options may be zero, which is an open question answered by typing.
 */
export const MAX_ASK_USER_QUESTIONS = 4
export const MAX_ASK_USER_OPTIONS = 4
export const MAX_ASK_USER_ANSWER_CHARS = 2_000
/** Bound for one question's `id`, which is generated but arrives back from a client. */
export const MAX_ASK_USER_QUESTION_ID_CHARS = 80

/**
 * Bounds on what the web tools may put into a completion request.
 *
 * These are context-window economics rather than safety limits. Text a tool
 * returns is resent in full on every later round of the same reply, so a page
 * admitted once is paid for repeatedly: three rounds after a generous fetch, the
 * conversation the reader actually wants answered is competing with navigation
 * boilerplate for the same window, and on a metered upstream the operator is
 * billed for it each time.
 *
 * `MAX_TOOL_TEXT_CHARS` is sized so a substantial article survives largely
 * intact while a documentation index does not crowd out the conversation. A
 * truncated page is reported as truncated, so a model that needs the rest can
 * say so rather than silently summarising a fragment.
 */
export const MAX_TOOL_TEXT_CHARS = 20_000
/** A search query is sent verbatim; models will otherwise paste a document. */
export const MAX_SEARCH_QUERY_CHARS = 400
/** Results per search. Enough to choose between sources, few enough to read. */
export const MAX_WEB_SEARCH_RESULTS = 5
/** A URL long enough for any real address, short enough not to be a payload. */
export const MAX_FETCH_URL_CHARS = 2_048

/**
 * Searches one reply may issue.
 *
 * A search is billed by whoever answers it, and the tool-round cap alone permits
 * four per round across three rounds — twelve paid lookups for one message, on a
 * question the reader expected to cost one or two. Three is enough for a model to
 * check a claim, follow it up, and confirm a detail, and it bounds the bill
 * whatever the model decides to do with the rounds it has.
 */
export const MAX_WEB_SEARCHES_PER_RUN = 3

/**
 * Pages one reply may read.
 *
 * Each page costs bandwidth, a share of the run's deadline, and a place in every
 * later round's prompt — the same text is resent with each round, so a page
 * admitted early is paid for repeatedly. Four permits reading the useful results
 * of a search without letting a reply become a crawl.
 */
export const MAX_PAGE_FETCHES_PER_RUN = 4
/** Maximum body accepted from compact probe/plugin HTTP calls. */
export const MAX_COMPACT_RESPONSE_BYTES = 2 * 1024 * 1024
/** Upper bound for a plugin-provided model discovery hook. */
export const PLUGIN_DISCOVERY_TIMEOUT_MS = 15_000
/** Hard deadline for one plugin-provided channel health probe. */
export const PLUGIN_HEALTH_PROBE_TIMEOUT_MS = 5_000
/** Hard deadline for an admin/scheduled plugin balance or check-in operation. */
export const PLUGIN_ACCOUNT_OPERATION_TIMEOUT_MS = 60_000
/** Hard wall-clock budget for one advisory email notification. */
export const NOTIFICATION_TIMEOUT_MS = 10_000
/** Maximum body inspected by the built-in HTTP health probe. */
export const MAX_PLUGIN_HEALTH_RESPONSE_BYTES = 64 * 1024

// ---------------------------------------------------------------------------
// Scheduled check-ins
// ---------------------------------------------------------------------------

/** Delay before retrying an incomplete daily check-in batch. */
export const CHECKIN_RETRY_DELAY_MS = 5 * 60_000
/** Total caller budget for settings + one scheduled check-in sweep. */
export const CHECKIN_SWEEP_TIMEOUT_MS = 2 * 60_000
/**
 * Failed check-in sweeps attempted in one day before the scheduler stops until
 * tomorrow.
 *
 * A retry covers a transient upstream blip. An expired panel credential is not
 * transient — it is the ordinary end state of these secrets, and it fails
 * identically every time — so retrying until success means never stopping, at
 * roughly 192 provider hits a day aimed at the one account already broken. That
 * is the account most likely to be rate-limited or flagged for abuse, and the
 * operator hears about it once because notification fires on change.
 *
 * At the retry delay this spans about an hour, which is generous for a blip. A
 * credential still failing after it needs a person rather than another request.
 */
export const MAX_CHECKIN_ATTEMPTS_PER_DAY = 12

// ---------------------------------------------------------------------------
// Model discovery cache
// ---------------------------------------------------------------------------

/** TTL for cached per-channel model listings. */
export const MODELS_CACHE_TTL_MS = 5 * 60_000

// ---------------------------------------------------------------------------
// Logging
// ---------------------------------------------------------------------------

/** Debounce window before the file logger flushes its buffer. */
export const LOG_FLUSH_DELAY_MS = 200
/** Size cap before the file log is rotated to `<path>.1`. */
export const LOG_MAX_BYTES = 10 * 1024 * 1024

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

export const DEFAULT_PORT = 8088
export const DEFAULT_DATA_DIR = "./data"
