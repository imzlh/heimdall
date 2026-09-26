import { LOG_FLUSH_DELAY_MS, LOG_MAX_BYTES } from "../config/constants.ts"
import { dispatchRequestAudit } from "../plugins/business/audit.ts"
import { type LogSinkRecord, setLogSink } from "../util/log.ts"

/**
 * Service-level file logging + an in-memory ring buffer of recent requests for
 * the admin UI.
 *
 * Three deliberate fixes over the legacy logger:
 *   - Config (path + size cap) is injected ONCE via `configureLogger`, not read
 *     from KV on every flush.
 *   - Request-log bookkeeping lives here only, so there's a single place that
 *     records a request (file line + ring buffer) instead of duplicated logic.
 *   - Application-level warn/error reach the file too. `configureLogger`
 *     registers this module as `util/log.ts`'s sink, so an `errorId` handed to
 *     an admin caller survives a deployment that does not capture stdio.
 */

export interface RequestLogEntry {
	ts: number
	method: string
	path: string
	status: number
	durationMs: number
	channelId?: string
	channelName?: string
	model?: string
	requestedModel?: string
	stream?: boolean
	promptTokens?: number
	completionTokens?: number
	totalTokens?: number
}

const MAX_RECENT = 200

/**
 * File logging is advisory and must not become an unbounded memory sink when
 * the filesystem stops responding. These limits include both queued entries
 * and the batch currently owned by an in-flight write.
 */
export const MAX_PENDING_LOG_ENTRIES = 4_096
export const MAX_PENDING_LOG_BYTES = 4 * 1024 * 1024
const MAX_FILE_LOG_ENTRY_BYTES = 64 * 1024
export const MAX_REQUEST_LOG_MODEL_CHARS = 512
export const MAX_REQUEST_LOG_FIELD_CHARS = 2_048
const LOG_DROP_REPORT_INTERVAL_MS = 30_000
const FLUSH_MAX_ATTEMPTS = 3

/**
 * Backoff for a filesystem that keeps refusing writes (disk full, permissions,
 * a vanished mount). Without it a failed batch is re-queued and retried every
 * LOG_FLUSH_DELAY_MS forever, burning a syscall and a stderr line every 200ms.
 * Jitter keeps a multi-process deployment from retrying in lockstep.
 */
export const LOG_FLUSH_BACKOFF_MAX_MS = 30_000
const LOG_FLUSH_BACKOFF_FACTOR = 4
const LOG_FLUSH_BACKOFF_JITTER = 0.2
const FLUSH_FAILURE_REPORT_INTERVAL_MS = 60_000

/** Tail reads walk backwards in chunks of this size. */
export const LOG_TAIL_CHUNK_BYTES = 64 * 1024

interface PendingLogEntry {
	text: string
	bytes: number
}

export interface LogQueueSnapshot {
	activeEntries: number
	queuedEntries: number
	pendingEntries: number
	pendingBytes: number
	dropped: number
	consecutiveFailures: number
}

let logPath = ""
let maxBytes = LOG_MAX_BYTES

const queue: PendingLogEntry[] = []
let flushTimer: ReturnType<typeof setTimeout> | null = null
let flushPromise: Promise<void> | null = null
let pendingEntries = 0
let pendingBytes = 0
let activeEntries = 0
let dropped = 0
let nextDropReportAt = 0
let consecutiveFailures = 0
let nextFailureReportAt = 0
/**
 * Set while this module reports its own trouble. `log.error` would come straight
 * back through the sink into `fileLog`, and a write failure would then amplify
 * itself once per attempt. Internal diagnostics therefore go to the console
 * only, which is also the one channel still working when the disk is not.
 */
let emittingInternal = false
const recent: RequestLogEntry[] = []
const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** Console-only diagnostics for logger failures. Never re-enters the sink. */
function internalError(message: string): void {
	emittingInternal = true
	try {
		console.error(message)
	} finally {
		emittingInternal = false
	}
}

/**
 * Persist an application log record (from `util/log.ts`). `record.meta` is
 * already bounded and redacted upstream, so this only shapes and enqueues it.
 */
function handleAppLogRecord(record: LogSinkRecord): void {
	if (emittingInternal || !logPath) return
	fileLog({
		kind: "app",
		level: record.level,
		msg: record.msg,
		...(record.meta && Object.keys(record.meta).length > 0 ? { meta: record.meta } : {}),
	})
}

/** Route `log.warn`/`log.error`/`log.info` into the file log. Idempotent. */
export function registerAppLogSink(): void {
	setLogSink(handleAppLogRecord)
}

/** Detach the sink (tests, and any teardown that outlives the log file). */
export function unregisterAppLogSink(): void {
	setLogSink(null)
}

/** Inject logger config once at startup. */
export function configureLogger(opts: { path: string; maxBytes?: number }): void {
	logPath = opts.path
	if (opts.maxBytes && opts.maxBytes > 0) maxBytes = opts.maxBytes
	consecutiveFailures = 0
	nextFailureReportAt = 0
	if (opts.path) {
		registerAppLogSink()
		installExitFlush()
	} else {
		unregisterAppLogSink()
	}
}

async function rotate(path: string): Promise<void> {
	try {
		await Deno.rename(path, `${path}.1`)
	} catch (err) {
		// Rotation failed (permissions, cross-device, target exists). Report to
		// stderr so the operator knows the log file will keep growing. This is
		// best-effort: we keep appending rather than silently dropping entries.
		internalError(`log rotation failed for ${path}: ${err}`)
	}
}

/**
 * Exponential backoff with a cap and jitter. Exported for tests: the schedule
 * is the contract, and asserting it through real timers would be slow and racy.
 */
export function flushBackoffDelay(failures: number, random = Math.random): number {
	if (failures <= 0) return LOG_FLUSH_DELAY_MS
	const raw = LOG_FLUSH_DELAY_MS * Math.pow(LOG_FLUSH_BACKOFF_FACTOR, failures - 1)
	const capped = Math.min(raw, LOG_FLUSH_BACKOFF_MAX_MS)
	// Jitter downward only: never wait longer than the cap.
	return Math.round(capped * (1 - LOG_FLUSH_BACKOFF_JITTER * random()))
}

function reportFlushFailure(err: unknown): void {
	const now = Date.now()
	if (now < nextFailureReportAt) return
	nextFailureReportAt = now + FLUSH_FAILURE_REPORT_INTERVAL_MS
	internalError(
		`file log write failing (${consecutiveFailures} consecutive): ${err}; ` +
			`retrying with backoff, pending=${pendingEntries} entries/${pendingBytes} bytes`,
	)
}

function flush(): Promise<void> {
	if (flushPromise) return flushPromise
	if (queue.length === 0) return Promise.resolve()
	if (!logPath) {
		pendingEntries -= queue.length
		pendingBytes -= queue.reduce((total, entry) => total + entry.bytes, 0)
		queue.length = 0
		return Promise.resolve()
	}
	flushPromise = (async () => {
		while (queue.length > 0) {
			const batch = queue.splice(0)
			const batchBytes = batch.reduce((total, entry) => total + entry.bytes, 0)
			activeEntries = batch.length
			const text = batch.map((entry) => entry.text).join("")
			try {
				const info = await Deno.stat(logPath)
				if (info.size + batchBytes > maxBytes) await rotate(logPath)
			} catch {
				// file doesn't exist yet
			}
			try {
				await Deno.writeTextFile(logPath, text, { append: true })
			} catch (err) {
				queue.unshift(...batch)
				consecutiveFailures++
				reportFlushFailure(err)
				throw err
			} finally {
				activeEntries = 0
			}
			pendingEntries -= batch.length
			pendingBytes -= batchBytes
			consecutiveFailures = 0
			nextFailureReportAt = 0
		}
	})().finally(() => {
		flushPromise = null
		if (queue.length > 0) scheduleFlush()
	})
	return flushPromise
}

function scheduleFlush(): void {
	if (flushTimer || flushPromise || queue.length === 0 || !logPath) return
	// A healthy logger keeps the original 200ms batching delay; only repeated
	// failures stretch it out.
	flushTimer = setTimeout(() => {
		flushTimer = null
		void flush().catch(() => {})
	}, flushBackoffDelay(consecutiveFailures))
}

function truncate(value: string | undefined, maxChars: number): string | undefined {
	if (value === undefined || value.length <= maxChars) return value
	return maxChars <= 3 ? value.slice(0, maxChars) : `${value.slice(0, maxChars - 3)}...`
}

function sanitizeRequestLogEntry(entry: RequestLogEntry): RequestLogEntry {
	return {
		...entry,
		method: truncate(entry.method, 32)!,
		path: truncate(entry.path, MAX_REQUEST_LOG_FIELD_CHARS)!,
		channelId: truncate(entry.channelId, MAX_REQUEST_LOG_MODEL_CHARS),
		channelName: truncate(entry.channelName, MAX_REQUEST_LOG_FIELD_CHARS),
		model: truncate(entry.model, MAX_REQUEST_LOG_MODEL_CHARS),
		requestedModel: truncate(entry.requestedModel, MAX_REQUEST_LOG_MODEL_CHARS),
	}
}

function serializeEntry(entry: Record<string, unknown>): PendingLogEntry {
	let text: string | undefined
	try {
		text = JSON.stringify({ ts: Date.now(), ...entry })
	} catch {
		text = JSON.stringify({ ts: Date.now(), kind: "logger_serialization_error" })
	}
	if (text === undefined) {
		text = JSON.stringify({ ts: Date.now(), kind: "logger_serialization_error" })
	}
	let line = `${text}\n`
	let bytes = encoder.encode(line).byteLength
	if (bytes > MAX_FILE_LOG_ENTRY_BYTES) {
		line = `${
			JSON.stringify({
				ts: Date.now(),
				kind: "oversized_log_entry",
				originalBytes: bytes,
			})
		}\n`
		bytes = encoder.encode(line).byteLength
	}
	return { text: line, bytes }
}

function reportDrop(): void {
	const now = Date.now()
	if (now < nextDropReportAt) return
	nextDropReportAt = now + LOG_DROP_REPORT_INTERVAL_MS
	internalError(
		`file log entry dropped: pending=${pendingEntries} entries/${pendingBytes} bytes dropped=${dropped}`,
	)
}

/** Append a structured line to the file log (buffered). */
export function fileLog(entry: Record<string, unknown>): void {
	if (!logPath) return
	const pending = serializeEntry(entry)
	if (
		pendingEntries >= MAX_PENDING_LOG_ENTRIES ||
		pendingBytes + pending.bytes > MAX_PENDING_LOG_BYTES
	) {
		dropped++
		reportDrop()
		return
	}
	queue.push(pending)
	pendingEntries++
	pendingBytes += pending.bytes
	scheduleFlush()
}

/** Record a completed request: ring buffer (UI) + file line. */
export function recordRequest(entry: RequestLogEntry): void {
	const sanitized = sanitizeRequestLogEntry(entry)
	recent.unshift(sanitized)
	if (recent.length > MAX_RECENT) recent.length = MAX_RECENT
	fileLog({ kind: "request", ...sanitized })
	dispatchRequestAudit(sanitized)
}

/** Runtime observability for tests and diagnostics; counts are cumulative. */
export function logQueueSnapshot(): LogQueueSnapshot {
	return {
		activeEntries,
		queuedEntries: queue.length,
		pendingEntries,
		pendingBytes,
		dropped,
		consecutiveFailures,
	}
}

export function listRecentRequests(limit = 100): RequestLogEntry[] {
	return recent.slice(0, Math.max(0, Math.min(limit, MAX_RECENT)))
}

export function clearRecentRequests(): void {
	recent.length = 0
}

/**
 * Force-flush pending entries. Call during graceful shutdown.
 *
 * Safe to call at any time and from any number of callers concurrently: an
 * in-flight flush is joined rather than duplicated, and an empty queue returns
 * immediately. Bounded retry: if the filesystem is permanently unwritable, give
 * up after FLUSH_MAX_ATTEMPTS attempts rather than blocking shutdown
 * indefinitely. Dropped entries are reported to stderr.
 *
 * Retries here are deliberately NOT backed off — a shutdown path must not sleep
 * for seconds. Backoff governs the periodic timer instead.
 */
export async function flushLogs(): Promise<void> {
	if (flushTimer) {
		clearTimeout(flushTimer)
		flushTimer = null
	}
	let attempts = 0
	while (queue.length > 0 && attempts < FLUSH_MAX_ATTEMPTS) {
		try {
			await flush()
			attempts = 0 // reset on success
		} catch {
			attempts++
			if (attempts >= FLUSH_MAX_ATTEMPTS) {
				internalError(
					`flushLogs: giving up after ${attempts} attempts, ${queue.length} entries dropped`,
				)
				queue.length = 0
				pendingEntries = 0
				pendingBytes = 0
				break
			}
		}
	}
}

/**
 * Best-effort synchronous drain. Returns the number of entries written.
 *
 * The async path cannot help on a forced exit: `Deno.exit` runs no pending
 * microtasks, so anything still buffered when the shutdown timeout fires is
 * lost. This writes with `writeTextFileSync` so it also completes from an
 * `unload` handler. A batch already owned by an in-flight async write is left
 * alone — that write owns those entries and will settle or fail on its own.
 */
export function flushLogsSync(): number {
	if (flushTimer) {
		clearTimeout(flushTimer)
		flushTimer = null
	}
	if (queue.length === 0 || !logPath) return 0
	const batch = queue.splice(0)
	const batchBytes = batch.reduce((total, entry) => total + entry.bytes, 0)
	const text = batch.map((entry) => entry.text).join("")
	try {
		try {
			const info = Deno.statSync(logPath)
			if (info.size + batchBytes > maxBytes) Deno.renameSync(logPath, `${logPath}.1`)
		} catch {
			// Missing file, or rotation refused: keep appending regardless.
		}
		Deno.writeTextFileSync(logPath, text, { append: true })
		pendingEntries -= batch.length
		pendingBytes -= batchBytes
		return batch.length
	} catch (err) {
		// Put them back so a later flush (or the queue cap) can decide.
		queue.unshift(...batch)
		internalError(`flushLogsSync failed, ${batch.length} entries still buffered: ${err}`)
		return 0
	}
}

let exitFlushInstalled = false

/**
 * Drain synchronously on process exit, including `Deno.exit` from main.ts's
 * shutdown-timeout path. `unload` fires there, and it is the only hook that
 * still gets to touch the disk once that timer wins the race.
 */
export function installExitFlush(): void {
	if (exitFlushInstalled) return
	exitFlushInstalled = true
	addEventListener("unload", () => {
		try {
			flushLogsSync()
		} catch {
			// Nothing useful left to do while the process is going away.
		}
	})
}

/** Read the last N file-log lines, newest first, for the admin UI. */
export async function tailLog(lines = 200): Promise<Array<Record<string, unknown>>> {
	await flushLogs()
	if (!logPath) return []
	const wanted = Math.max(0, Math.floor(lines))
	if (wanted === 0) return []
	let raw: string
	try {
		raw = await readTailText(logPath, wanted)
	} catch {
		return []
	}
	return raw
		.split("\n")
		.slice(-wanted)
		.reverse()
		.flatMap((line) => {
			try {
				return [JSON.parse(line) as Record<string, unknown>]
			} catch {
				return []
			}
		})
}

/**
 * Read just enough of the tail of `path` to contain `wanted` newline-terminated
 * lines, walking backwards a chunk at a time.
 *
 * The log is capped at LOG_MAX_BYTES (10MB by default) and `/logs/file` is a
 * polled endpoint, so reading the whole file to return 200 lines put a
 * multi-megabyte spike on the heap for every call.
 *
 * Decoding starts at a newline byte. UTF-8 is self-synchronizing and 0x0A never
 * occurs inside a multi-byte sequence, so a cut there can never split a
 * character. If the walk reaches the start of the file, the whole file is
 * decoded and the file's first line is included.
 */
async function readTailText(path: string, wanted: number): Promise<string> {
	const file = await Deno.open(path, { read: true })
	try {
		const size = await file.seek(0, Deno.SeekMode.End)
		if (size === 0) return ""
		const chunks: Uint8Array[] = []
		let position = size
		let newlines = 0
		let reachedStart = false
		// One extra newline: the last byte of a well-formed log is itself a
		// newline, and the boundary we cut at belongs to the preceding line.
		while (position > 0 && newlines <= wanted) {
			const length = Math.min(LOG_TAIL_CHUNK_BYTES, position)
			position -= length
			await file.seek(position, Deno.SeekMode.Start)
			const chunk = await readExactly(file, length)
			chunks.unshift(chunk)
			for (let i = chunk.length - 1; i >= 0; i--) {
				if (chunk[i] === 0x0a) newlines++
			}
			if (position === 0) reachedStart = true
		}
		const buffer = concatChunks(chunks)
		if (reachedStart && newlines <= wanted) return decoder.decode(buffer).trimEnd()
		// Drop the partial first line by cutting after its terminating newline.
		let cut = 0
		let seen = 0
		for (let i = buffer.length - 1; i >= 0; i--) {
			if (buffer[i] !== 0x0a) continue
			seen++
			if (seen > wanted) {
				cut = i + 1
				break
			}
		}
		return decoder.decode(buffer.subarray(cut)).trimEnd()
	} finally {
		file.close()
	}
}

/** `read` may return short. Loop until the buffer is full or the file ends. */
async function readExactly(file: Deno.FsFile, length: number): Promise<Uint8Array> {
	const buffer = new Uint8Array(length)
	let offset = 0
	while (offset < length) {
		const read = await file.read(buffer.subarray(offset))
		if (read === null) break
		offset += read
	}
	return offset === length ? buffer : buffer.subarray(0, offset)
}

function concatChunks(chunks: Uint8Array[]): Uint8Array {
	if (chunks.length === 1) return chunks[0]
	const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
	const out = new Uint8Array(total)
	let offset = 0
	for (const chunk of chunks) {
		out.set(chunk, offset)
		offset += chunk.length
	}
	return out
}

/** Truncate the file log and clear the ring buffer. */
export async function clearLogs(): Promise<void> {
	if (flushTimer) {
		clearTimeout(flushTimer)
		flushTimer = null
	}
	if (flushPromise) await flushPromise.catch(() => {})
	queue.length = 0
	pendingEntries = 0
	pendingBytes = 0
	activeEntries = 0
	dropped = 0
	nextDropReportAt = 0
	consecutiveFailures = 0
	nextFailureReportAt = 0
	clearRecentRequests()
	if (!logPath) return
	await Deno.writeTextFile(logPath, "")
}
