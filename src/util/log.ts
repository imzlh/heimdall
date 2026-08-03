/**
 * Minimal application logger — human-readable console output, not JSON blobs.
 *
 * Console always; durable/structured file logging lives in services/logger.ts
 * and is attached at runtime through `setLogSink`. log.ts deliberately does not
 * import the file logger: the dependency runs the other way (logger.ts imports
 * this module), so a direct call would close an import cycle. Registration
 * inverts it — with no sink attached this module is console-only, which is what
 * unit tests and scripts want.
 *
 * Four properties matter for operators reading these lines:
 *   - **Bounded.** Every rendered value is length-capped, so one oversized
 *     upstream body or deep object cannot flood the console (or the terminal
 *     scrollback an operator is trying to read).
 *   - **Redacted.** Credential-shaped keys and values are masked. Logs are
 *     routinely pasted into issues; a token must never travel that way.
 *   - **Diagnosable.** An `Error` passed in `meta` keeps its name, message,
 *     stack, and `cause` chain. `JSON.stringify(new Error("x"))` is `{}`, so
 *     the previous formatter silently discarded every error it was handed.
 *   - **Durable.** warn/error (and info) are handed to the registered sink so
 *     an `errorId` quoted in an API response is still findable after the
 *     process output is gone. Sinks receive the already-redacted meta.
 */

export type LogLevel = "debug" | "info" | "warn" | "error"

type Meta = Record<string, unknown>

const LEVEL_TAG: Record<LogLevel, string> = {
	debug: "DBG",
	info: "INF",
	warn: "WRN",
	error: "ERR",
}

const LEVEL_ORDER: Record<LogLevel, number> = {
	debug: 10,
	info: 20,
	warn: 30,
	error: 40,
}

/** Rendering bounds. A log line is diagnostic context, never a data channel. */
export const MAX_LOG_MESSAGE_CHARS = 1_024
export const MAX_LOG_VALUE_CHARS = 512
export const MAX_LOG_STACK_CHARS = 1_024
/** Depth limit for `Error.cause` chains. */
export const MAX_LOG_CAUSE_DEPTH = 3
const MAX_LOG_META_DEPTH = 4
const MAX_LOG_ARRAY_ITEMS = 32
const MAX_LOG_OBJECT_KEYS = 32

export const LOG_REDACTED = "[redacted]"

/**
 * Keys whose values are credentials regardless of the value's shape.
 *
 * Matched per word, not per substring: a naive /token/i also redacts
 * `totalTokens`/`promptTokens`, which are the usage counters operators most
 * need. `key` alone is not a secret either (`cacheKey`), so it only counts when
 * qualified — `apiKey`, `api_key`, `privateKey`.
 */
const SECRET_WORDS: ReadonlySet<string> = new Set([
	"authorization",
	"bearer",
	"cookie",
	"credential",
	"credentials",
	"pass",
	"passwd",
	"password",
	"secret",
	"secrets",
	"session",
	"signature",
	"token",
])
const SECRET_KEY_QUALIFIERS: ReadonlySet<string> = new Set(["api", "private", "secret", "access"])

/**
 * Credential-bearing key shapes that survive word splitting as a single word,
 * so `SECRET_WORDS` cannot see them. Tested against the key's words joined by
 * `_`, which normalizes `rememberMe`, `remember-me`, and `remember_me` alike.
 */
const SECRET_KEY_SHAPES: ReadonlyArray<RegExp> = [
	// `PHPSESSID`, `JSESSIONID`, `sessionid` — one word to the splitter, while
	// `sessionId` already matches on the `session` word.
	/^[a-z0-9]*sess(?:ion)?id$/,
	// A persistent-login cookie. Possession of the value is possession of the
	// account, exactly like the session cookie it outlives.
	/^remember[_-]?me$/,
]

/** Split `apiKey`, `api_key`, and `API-KEY` into comparable lowercase words. */
function keyWords(key: string): string[] {
	return key
		.replace(/([a-z0-9])([A-Z])/g, "$1_$2")
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter(Boolean)
}

function isSecretKey(key: string): boolean {
	const words = keyWords(key)
	for (let i = 0; i < words.length; i++) {
		const word = words[i]
		if (SECRET_WORDS.has(word)) return true
		if (word === "apikey") return true
		if (word === "key" && i > 0 && SECRET_KEY_QUALIFIERS.has(words[i - 1])) return true
	}
	const joined = words.join("_")
	return SECRET_KEY_SHAPES.some((shape) => shape.test(joined))
}

/** Credential shapes that leak through free-form text (messages, URLs, bodies). */
const SECRET_VALUE_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
	[/\b([Bb]earer|[Bb]asic)\s+[A-Za-z0-9._~+/=-]{4,}/g, `$1 ${LOG_REDACTED}`],
	[/\b(?:sk|rk|pk|ghp|ghs|gho|xoxb|xoxp|AKIA)[-_][A-Za-z0-9_-]{8,}/g, LOG_REDACTED],
	[
		/\b(api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|token|password|passwd|secret|key)(["']?\s*[=:]\s*["']?)[^\s"'&,;}]{4,}/gi,
		`$1$2${LOG_REDACTED}`,
	],
	// Session credentials. A cookie is the whole credential for the check-in
	// plugins, and the text they produce travels to email — a mailbox nobody
	// here can purge and no rotation can reach. `Cookie:` takes a colon as well
	// as `=` because the leak shape is a verbatim request header; everything to
	// the end of the line or the closing quote is the cookie jar, and every pair
	// in it is bearer-equivalent, so none of it survives.
	[/\b(set-cookie|cookie)(["']?\s*[=:]\s*["']?)[^\r\n"']{1,}/gi, `$1$2${LOG_REDACTED}`],
	// Bare session identifiers outside a Cookie header: query strings, form
	// bodies, and JSON. `PHPSESSID`/`JSESSIONID`/`sessionid` are unambiguous, so
	// they mask on `=` or `:`; plain `session` requires `=` because `session:
	// closed` is ordinary prose an operator needs to keep reading.
	[
		/\b([a-z0-9]*sess(?:ion)?id|remember[_-]?me)(["']?\s*[=:]\s*["']?)[^\s"'&,;}]{4,}/gi,
		`$1$2${LOG_REDACTED}`,
	],
	[/\b(session)(["']?\s*=\s*["']?)[^\s"'&,;}]{4,}/gi, `$1$2${LOG_REDACTED}`],
]

function redactSecrets(value: string): string {
	let out = value
	for (const [pattern, replacement] of SECRET_VALUE_PATTERNS) {
		out = out.replace(pattern, replacement)
	}
	return out
}

function truncate(value: string, maxChars: number): string {
	if (value.length <= maxChars) return value
	return `${value.slice(0, maxChars)}...(+${value.length - maxChars} chars)`
}

/** Redact before truncating: a cut must never expose a partially-masked secret. */
function boundedText(value: string, maxChars: number): string {
	return truncate(redactSecrets(value), maxChars)
}

/** Structured, bounded view of a thrown value. */
export interface LoggedError {
	name: string
	message: string
	stack?: string
	cause?: LoggedError | string
}

/**
 * V8 prefixes `stack` with "Name: message", which `name`/`message` already
 * carry. Drop the duplicate header so the bounded budget buys real frames.
 */
function stackSummary(error: Error): string | undefined {
	const raw = error.stack
	if (typeof raw !== "string" || !raw) return undefined
	const header = `${error.name}: ${error.message}`
	const body = raw.startsWith(header) ? raw.slice(header.length) : raw
	const trimmed = body.replace(/^\r?\n/, "").trimEnd()
	return trimmed ? boundedText(trimmed, MAX_LOG_STACK_CHARS) : undefined
}

function errorSummary(error: Error, depth: number, seen: Set<unknown>): LoggedError {
	seen.add(error)
	const summary: LoggedError = {
		name: boundedText(error.name || "Error", 64),
		message: boundedText(error.message, MAX_LOG_VALUE_CHARS),
	}
	const stack = stackSummary(error)
	if (stack !== undefined) summary.stack = stack

	const cause: unknown = (error as { cause?: unknown }).cause
	if (cause === undefined) return summary
	if (depth >= MAX_LOG_CAUSE_DEPTH) {
		summary.cause = "[cause chain truncated]"
	} else if (seen.has(cause)) {
		summary.cause = "[circular]"
	} else if (cause instanceof Error) {
		summary.cause = errorSummary(cause, depth + 1, seen)
	} else {
		summary.cause = typeof cause === "string"
			? boundedText(cause, MAX_LOG_VALUE_CHARS)
			: boundedText(safeText(cause), MAX_LOG_VALUE_CHARS)
	}
	return summary
}

function safeText(value: unknown): string {
	try {
		return String(value)
	} catch {
		return "[unrenderable]"
	}
}

/** Bounded, redacted summary of any thrown value. Safe for log meta. */
export function summarizeError(error: unknown): LoggedError | string {
	if (error instanceof Error) return errorSummary(error, 0, new Set())
	if (typeof error === "string") return boundedText(error, MAX_LOG_VALUE_CHARS)
	return boundedText(safeText(error), MAX_LOG_VALUE_CHARS)
}

/**
 * Mask credential shapes in free-form text.
 *
 * Exported so other outbound channels (notification subjects and bodies, which
 * embed upstream response fragments) mask exactly what the log masks instead of
 * maintaining a second, drifting pattern list.
 */
export function redactText(value: string): string {
	return redactSecrets(value)
}

/**
 * Mask exact known secret values wherever they appear, whatever the surrounding
 * wording. Pattern matching is a guess about how an upstream phrases things,
 * while a configured credential is a fact: a provider that echoes a bare cookie
 * value with no key name in front of it defeats every pattern above but not
 * this. Callers that hold a channel's credentials should apply both.
 */
/**
 * Shortest configured value worth substring-matching.
 *
 * Exact-value redaction replaces every occurrence of a secret, so a very short
 * one matches constantly: a single-character credential would blank most of the
 * line, and a two-character one would pepper ordinary prose with masks — leaving
 * a log that reveals nothing about the failure it was written to explain. A
 * credential that short is not protectable by substring matching anyway, and the
 * pattern rules still cover it wherever it appears with a key name.
 */
const MIN_REDACTABLE_SECRET_CHARS = 6

export function redactValues(value: string, secrets: Iterable<string>): string {
	let out = value
	for (const secret of secrets) {
		if (secret.length >= MIN_REDACTABLE_SECRET_CHARS) out = out.split(secret).join(LOG_REDACTED)
	}
	return out
}

/** Redact, then length-cap. Same order the log uses: never cut a partial mask. */
export function boundText(value: string, maxChars = MAX_LOG_VALUE_CHARS): string {
	if (!Number.isFinite(maxChars) || maxChars <= 0) return ""
	return boundedText(value, maxChars)
}

function normalizeValue(value: unknown, depth: number, seen: Set<unknown>): unknown {
	if (value === null) return null
	switch (typeof value) {
		case "undefined":
			return undefined
		case "string":
			return boundedText(value, MAX_LOG_VALUE_CHARS)
		// NaN/Infinity are not JSON values; render them so they stay visible.
		case "number":
			return Number.isFinite(value) ? value : String(value)
		case "boolean":
			return value
		case "bigint":
			return `${value}n`
		case "function":
			return "[function]"
		case "symbol":
			return safeText(value)
	}
	if (value instanceof Error) return errorSummary(value, 0, seen)
	if (value instanceof Date) {
		return Number.isFinite(value.getTime()) ? value.toISOString() : "[invalid date]"
	}
	if (seen.has(value)) return "[circular]"
	if (depth >= MAX_LOG_META_DEPTH) return "[truncated]"

	seen.add(value)
	try {
		if (Array.isArray(value)) {
			const items: unknown[] = value
				.slice(0, MAX_LOG_ARRAY_ITEMS)
				.map((item) => normalizeValue(item, depth + 1, seen))
			if (value.length > MAX_LOG_ARRAY_ITEMS) {
				items.push(`[+${value.length - MAX_LOG_ARRAY_ITEMS} more]`)
			}
			return items
		}
		return normalizeRecord(value as Record<string, unknown>, depth + 1, seen)
	} finally {
		// Only ancestors are cycles; repeated siblings must still render.
		seen.delete(value)
	}
}

function normalizeRecord(
	value: Record<string, unknown>,
	depth: number,
	seen: Set<unknown>,
): Record<string, unknown> {
	const out: Record<string, unknown> = {}
	let rendered = 0
	let entries: Array<[string, unknown]>
	try {
		entries = Object.entries(value)
	} catch {
		return { _: "[unreadable]" }
	}
	for (const [key, raw] of entries) {
		if (rendered >= MAX_LOG_OBJECT_KEYS) {
			out._omitted = `${entries.length - rendered} more keys`
			break
		}
		rendered++
		if (isSecretKey(key)) {
			out[key] = LOG_REDACTED
			continue
		}
		const normalized = normalizeValue(raw, depth, seen)
		if (normalized !== undefined) out[key] = normalized
	}
	return out
}

function stringify(value: unknown): string {
	try {
		const json = JSON.stringify(value)
		return json === undefined ? '"[unserializable]"' : json
	} catch {
		return '"[unserializable]"'
	}
}

function formatNormalizedMeta(normalized: Record<string, unknown>): string {
	const parts = Object.entries(normalized).map(([key, value]) => `${key}=${stringify(value)}`)
	return parts.length ? ` ${parts.join(" ")}` : ""
}

function timestamp(): string {
	return new Date().toISOString().replace("T", " ").slice(0, 23)
}

let minLevel: LogLevel = "debug"

/** Drop records below `level`. Defaults to `debug` (emit everything). */
export function setLogLevel(level: LogLevel): void {
	minLevel = level
}

export function getLogLevel(): LogLevel {
	return minLevel
}

/**
 * A record handed to the sink. `meta` is already normalized: bounded, redacted,
 * cycle-free, and JSON-serializable, so a sink can persist it as-is.
 */
export interface LogSinkRecord {
	level: LogLevel
	msg: string
	meta?: Record<string, unknown>
}

export type LogSink = (record: LogSinkRecord) => void

/**
 * Records at or above this level reach the sink. `debug` is high-volume and
 * only enabled deliberately, so it stays console-only; info carries the
 * startup/shutdown breadcrumbs an operator needs after the fact.
 */
export const MIN_SINK_LOG_LEVEL: LogLevel = "info"

let sink: LogSink | null = null
/**
 * Re-entrancy guard. A sink that logs — directly, or because its own write
 * failed and it reported that failure through `log.error` — would otherwise
 * re-enter itself without bound. While a sink runs, further records go to the
 * console only.
 */
let sinkActive = false

/** Attach the durable log sink. Passing `null` restores console-only output. */
export function setLogSink(next: LogSink | null): void {
	sink = next
}

export function getLogSink(): LogSink | null {
	return sink
}

function forwardToSink(level: LogLevel, msg: string, meta?: Record<string, unknown>): void {
	if (!sink || sinkActive) return
	if (LEVEL_ORDER[level] < LEVEL_ORDER[MIN_SINK_LOG_LEVEL]) return
	sinkActive = true
	try {
		sink({ level, msg, meta })
	} catch {
		// The sink is advisory. A broken sink must never fail the caller's
		// request, and reporting it through log.* would re-enter this guard.
	} finally {
		sinkActive = false
	}
}

function emit(level: LogLevel, msg: string, meta?: Meta): void {
	if (LEVEL_ORDER[level] < LEVEL_ORDER[minLevel]) return
	let line: string
	let boundedMsg = ""
	// Normalize once: the console line and the sink record must agree, and
	// redaction must not run twice over the same values.
	let normalizedMeta: Record<string, unknown> | undefined
	try {
		boundedMsg = boundedText(msg, MAX_LOG_MESSAGE_CHARS)
		normalizedMeta = meta ? normalizeRecord(meta, 0, new Set()) : undefined
		const metaPart = normalizedMeta ? formatNormalizedMeta(normalizedMeta) : ""
		line = `[${timestamp()}] ${LEVEL_TAG[level]}  ${boundedMsg}${metaPart}`
	} catch {
		// A hostile getter/proxy in meta must not take down its caller.
		boundedMsg = "log formatting failed"
		normalizedMeta = undefined
		line = `[${timestamp()}] ${LEVEL_TAG[level]}  ${boundedMsg}`
	}
	// warn/error on stderr so diagnostics survive stdout redirection.
	if (level === "error" || level === "warn") console.error(line)
	else console.log(line)
	forwardToSink(level, boundedMsg, normalizedMeta)
}

export const log = {
	debug: (msg: string, meta?: Meta) => emit("debug", msg, meta),
	info: (msg: string, meta?: Meta) => emit("info", msg, meta),
	warn: (msg: string, meta?: Meta) => emit("warn", msg, meta),
	error: (msg: string, meta?: Meta) => emit("error", msg, meta),
}
