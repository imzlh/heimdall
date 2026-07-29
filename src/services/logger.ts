import { LOG_FLUSH_DELAY_MS, LOG_MAX_BYTES } from "../config/constants.ts"

/**
 * Service-level file logging + an in-memory ring buffer of recent requests for
 * the admin UI.
 *
 * Two deliberate fixes over the legacy logger:
 *   - Config (path + size cap) is injected ONCE via `configureLogger`, not read
 *     from KV on every flush.
 *   - Request-log bookkeeping lives here only, so there's a single place that
 *     records a request (file line + ring buffer) instead of duplicated logic.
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
const recent: RequestLogEntry[] = []
const encoder = new TextEncoder()

/** Inject logger config once at startup. */
export function configureLogger(opts: { path: string; maxBytes?: number }): void {
	logPath = opts.path
	if (opts.maxBytes && opts.maxBytes > 0) maxBytes = opts.maxBytes
}

async function rotate(path: string): Promise<void> {
	try {
		await Deno.rename(path, `${path}.1`)
	} catch {
		// best-effort; if rotation fails we just keep appending
	}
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
				throw err
			} finally {
				activeEntries = 0
			}
			pendingEntries -= batch.length
			pendingBytes -= batchBytes
		}
	})().finally(() => {
		flushPromise = null
		if (queue.length > 0) scheduleFlush()
	})
	return flushPromise
}

function scheduleFlush(): void {
	if (flushTimer || flushPromise || queue.length === 0 || !logPath) return
	flushTimer = setTimeout(() => {
		flushTimer = null
		void flush().catch(() => {})
	}, LOG_FLUSH_DELAY_MS)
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
	console.error(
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
}

/** Runtime observability for tests and diagnostics; counts are cumulative. */
export function logQueueSnapshot(): LogQueueSnapshot {
	return {
		activeEntries,
		queuedEntries: queue.length,
		pendingEntries,
		pendingBytes,
		dropped,
	}
}

export function listRecentRequests(limit = 100): RequestLogEntry[] {
	return recent.slice(0, Math.max(0, Math.min(limit, MAX_RECENT)))
}

export function clearRecentRequests(): void {
	recent.length = 0
}

/** Force-flush pending entries. Call during graceful shutdown. */
export async function flushLogs(): Promise<void> {
	if (flushTimer) {
		clearTimeout(flushTimer)
		flushTimer = null
	}
	await flush()
	while (queue.length > 0) await flush()
}

/** Read the last N file-log lines, newest first, for the admin UI. */
export async function tailLog(lines = 200): Promise<Array<Record<string, unknown>>> {
	await flushLogs()
	if (!logPath) return []
	let text = ""
	try {
		text = await Deno.readTextFile(logPath)
	} catch {
		return []
	}
	return text
		.trim()
		.split("\n")
		.slice(-lines)
		.reverse()
		.flatMap((line) => {
			try {
				return [JSON.parse(line) as Record<string, unknown>]
			} catch {
				return []
			}
		})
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
	clearRecentRequests()
	if (!logPath) return
	await Deno.writeTextFile(logPath, "")
}
