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

let logPath = ""
let maxBytes = LOG_MAX_BYTES

const queue: string[] = []
let flushTimer: ReturnType<typeof setTimeout> | null = null
let flushing = false
const recent: RequestLogEntry[] = []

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

async function flush(): Promise<void> {
	if (queue.length === 0 || flushing || !logPath) return
	flushing = true
	flushTimer = null
	try {
		const batch = queue.splice(0)
		const text = batch.join("")
		try {
			const info = await Deno.stat(logPath)
			if (info.size + text.length > maxBytes) await rotate(logPath)
		} catch {
			// file doesn't exist yet
		}
		try {
			await Deno.writeTextFile(logPath, text, { append: true })
		} catch (err) {
			queue.unshift(...batch) // don't lose entries on write failure
			throw err
		}
	} finally {
		flushing = false
	}
}

function scheduleFlush(): void {
	if (!flushTimer) flushTimer = setTimeout(() => void flush().catch(() => {}), LOG_FLUSH_DELAY_MS)
}

/** Append a structured line to the file log (buffered). */
export function fileLog(entry: Record<string, unknown>): void {
	queue.push(JSON.stringify({ ts: Date.now(), ...entry }) + "\n")
	scheduleFlush()
}

/** Record a completed request: ring buffer (UI) + file line. */
export function recordRequest(entry: RequestLogEntry): void {
	recent.unshift(entry)
	if (recent.length > MAX_RECENT) recent.length = MAX_RECENT
	fileLog({ kind: "request", ...entry })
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
	if (queue.length > 0) await flush()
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
	queue.length = 0
	clearRecentRequests()
	if (!logPath) return
	try {
		await Deno.writeTextFile(logPath, "")
	} catch {
		// ignore
	}
}
