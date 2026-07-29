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

// ---------------------------------------------------------------------------
// Probing (active health recovery)
// ---------------------------------------------------------------------------

/** How often the background probe loop runs. */
export const PROBE_INTERVAL_MS = 5 * 60_000
/** Per-probe upstream timeout. */
export const PROBE_TIMEOUT_MS = 5_000

// ---------------------------------------------------------------------------
// Proxy attempts / retries
// ---------------------------------------------------------------------------

/** Distinct channels to try before giving up on a request. */
export const MAX_UPSTREAM_ATTEMPTS = 3
/** Retries against the SAME channel for transient 5xx before moving on. */
export const SAME_CHANNEL_5XX_RETRIES = 2
/** Absolute ceiling on total attempts (safety valve against loops). */
export const MAX_TOTAL_ATTEMPTS = 20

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
