import { assert, assertAlmostEquals, assertEquals, assertRejects } from "@std/assert"
import {
	clearLogs,
	configureLogger,
	fileLog,
	flushBackoffDelay,
	flushLogs,
	flushLogsSync,
	listRecentRequests,
	LOG_FLUSH_BACKOFF_MAX_MS,
	LOG_TAIL_CHUNK_BYTES,
	logQueueSnapshot,
	MAX_PENDING_LOG_BYTES,
	MAX_PENDING_LOG_ENTRIES,
	MAX_REQUEST_LOG_FIELD_CHARS,
	MAX_REQUEST_LOG_MODEL_CHARS,
	recordRequest,
	registerAppLogSink,
	tailLog,
	unregisterAppLogSink,
} from "./logger.ts"
import { LOG_FLUSH_DELAY_MS } from "../config/constants.ts"
import { getLogSink, log, LOG_REDACTED, setLogSink } from "../util/log.ts"

/** Every test that touches the filesystem must leave the logger detached. */
async function withLogFile(
	run: (path: string, dir: string) => Promise<void>,
	options: { maxBytes?: number } = {},
): Promise<void> {
	const dir = await Deno.makeTempDir()
	const path = `${dir}/requests.jsonl`
	const previousSink = getLogSink()
	try {
		configureLogger({ path, ...options })
		await run(path, dir)
	} finally {
		configureLogger({ path: "" })
		setLogSink(previousSink)
		await clearLogs()
		await Deno.remove(dir, { recursive: true })
	}
}

async function readEntries(path: string): Promise<Array<Record<string, unknown>>> {
	const text = await Deno.readTextFile(path)
	return text
		.split("\n")
		.filter((line) => line.trim() !== "")
		.map((line) => JSON.parse(line) as Record<string, unknown>)
}

/** `tailLog` with the fields these tests assert on narrowed for convenience. */
async function tailLogEntries(
	lines: number,
): Promise<Array<{ sequence?: number; message?: string }>> {
	const entries = await tailLog(lines)
	return entries as Array<{ sequence?: number; message?: string }>
}

Deno.test({
	name: "clearLogs reports a filesystem truncate failure",
	permissions: { read: true, write: true },
	fn: async () => {
		const dir = await Deno.makeTempDir()
		try {
			configureLogger({ path: dir })
			await assertRejects(() => clearLogs())
		} finally {
			configureLogger({ path: "" })
			await Deno.remove(dir, { recursive: true })
		}
	},
})

Deno.test("request log bounds externally supplied string fields", async () => {
	configureLogger({ path: "" })
	await clearLogs()
	recordRequest({
		ts: 1,
		method: "M".repeat(100),
		path: "/" + "p".repeat(MAX_REQUEST_LOG_FIELD_CHARS * 2),
		status: 200,
		durationMs: 1,
		channelId: "c".repeat(MAX_REQUEST_LOG_MODEL_CHARS * 2),
		channelName: "n".repeat(MAX_REQUEST_LOG_FIELD_CHARS * 2),
		model: "m".repeat(MAX_REQUEST_LOG_MODEL_CHARS * 2),
		requestedModel: "r".repeat(MAX_REQUEST_LOG_MODEL_CHARS * 2),
	})

	const [entry] = listRecentRequests(1)
	assert(entry)
	assertEquals(entry.method.length, 32)
	assertEquals(entry.path.length, MAX_REQUEST_LOG_FIELD_CHARS)
	assertEquals(entry.channelId?.length, MAX_REQUEST_LOG_MODEL_CHARS)
	assertEquals(entry.channelName?.length, MAX_REQUEST_LOG_FIELD_CHARS)
	assertEquals(entry.model?.length, MAX_REQUEST_LOG_MODEL_CHARS)
	assertEquals(entry.requestedModel?.length, MAX_REQUEST_LOG_MODEL_CHARS)
	await clearLogs()
})

Deno.test({
	name: "a stalled flush keeps total pending log memory bounded",
	permissions: { read: true, write: true },
	fn: async () => {
		const dir = await Deno.makeTempDir()
		const path = `${dir}/requests.jsonl`
		const originalWrite = Deno.writeTextFile
		let releaseWrite!: () => void
		let markWriteStarted!: () => void
		const writeGate = new Promise<void>((resolve) => releaseWrite = resolve)
		const writeStarted = new Promise<void>((resolve) => markWriteStarted = resolve)
		let writes = 0

		Deno.writeTextFile = (async () => {
			writes++
			if (writes === 1) {
				markWriteStarted()
				await writeGate
			}
		}) as typeof Deno.writeTextFile

		try {
			configureLogger({ path })
			// This test counts queue entries exactly. Detach the app-log sink so a
			// background task in another test file cannot enqueue into the same
			// queue mid-assertion.
			unregisterAppLogSink()
			fileLog({ kind: "test", sequence: -1 })
			const stalledFlush = flushLogs()
			await writeStarted

			const payload = "x".repeat(2_048)
			for (let i = 0; i < MAX_PENDING_LOG_ENTRIES * 2; i++) {
				fileLog({ kind: "test", sequence: i, payload })
			}

			const stalled = logQueueSnapshot()
			assert(stalled.activeEntries > 0)
			assertEquals(
				stalled.pendingEntries,
				stalled.activeEntries + stalled.queuedEntries,
			)
			assert(stalled.pendingEntries <= MAX_PENDING_LOG_ENTRIES)
			assert(stalled.pendingBytes <= MAX_PENDING_LOG_BYTES)
			assert(stalled.dropped > 0)

			releaseWrite()
			await stalledFlush
			await flushLogs()
			const drained = logQueueSnapshot()
			assertEquals(drained.pendingEntries, 0)
			assertEquals(drained.pendingBytes, 0)
		} finally {
			releaseWrite?.()
			Deno.writeTextFile = originalWrite
			configureLogger({ path: "" })
			unregisterAppLogSink()
			await clearLogs()
			await Deno.remove(dir, { recursive: true })
		}
	},
})

// ---------------------------------------------------------------------------
// Application log records reach the file (log.warn/error were console-only)
// ---------------------------------------------------------------------------

Deno.test({
	name: "configureLogger routes log.warn and log.error into the file log",
	permissions: { read: true, write: true },
	fn: () =>
		withLogFile(async (path) => {
			// Exactly what an admin handler does before returning an errorId.
			log.error("admin request failed", { errorId: "e_abc123", route: "/admin/channels" })
			log.warn("probe failed", { channel: "ch_1" })
			log.info("Heimdall listening", { port: 8080 })
			log.debug("verbose detail")
			await flushLogs()

			const entries = await readEntries(path)
			const app = entries.filter((e) => e.kind === "app")
			assertEquals(app.length, 3)
			assertEquals(app.map((e) => e.level), ["error", "warn", "info"])
			assertEquals(app[0].msg, "admin request failed")
			// The errorId in the response body must be greppable in the file.
			assertEquals((app[0].meta as Record<string, unknown>).errorId, "e_abc123")
			assertEquals((app[1].meta as Record<string, unknown>).channel, "ch_1")
			// debug stays console-only.
			assertEquals(entries.some((e) => e.msg === "verbose detail"), false)
			// Every line carries a timestamp for correlation.
			for (const entry of app) assertEquals(typeof entry.ts, "number")
		}),
})

Deno.test({
	name: "file-logged app records stay redacted",
	permissions: { read: true, write: true },
	fn: () =>
		withLogFile(async (path) => {
			log.error("upstream rejected Authorization: Bearer abcdef0123456789", {
				apiKey: "sk-abcdef0123456789",
				// Usage counters must not be mistaken for credentials.
				promptTokens: 12,
				totalTokens: 34,
			})
			await flushLogs()

			const raw = await Deno.readTextFile(path)
			assertEquals(raw.includes("abcdef0123456789"), false)
			assert(raw.includes(LOG_REDACTED))
			const [entry] = (await readEntries(path)).filter((e) => e.kind === "app")
			const meta = entry.meta as Record<string, unknown>
			assertEquals(meta.apiKey, LOG_REDACTED)
			assertEquals(meta.promptTokens, 12)
			assertEquals(meta.totalTokens, 34)
		}),
})

Deno.test("app log records are dropped while no log path is configured", async () => {
	configureLogger({ path: "" })
	await clearLogs()
	// configureLogger("") detaches the sink; logging must still be safe.
	assertEquals(getLogSink(), null)
	log.error("no sink attached")
	assertEquals(logQueueSnapshot().pendingEntries, 0)
})

Deno.test({
	name: "a failing file write does not recurse through the app log sink",
	permissions: { read: true, write: true },
	fn: () =>
		withLogFile(async (path) => {
			const originalWrite = Deno.writeTextFile
			let writes = 0
			Deno.writeTextFile = (() => {
				writes++
				return Promise.reject(new Error("ENOSPC"))
			}) as typeof Deno.writeTextFile
			const originalConsoleError = console.error
			let consoleErrors = 0
			console.error = () => consoleErrors++
			try {
				registerAppLogSink()
				log.error("triggering a write failure")
				// Must terminate: the write failure is reported to the console only,
				// so it cannot enqueue another entry that fails again.
				await flushLogs()
			} finally {
				console.error = originalConsoleError
				Deno.writeTextFile = originalWrite
			}
			// Bounded attempts, not an unbounded amplification loop.
			assert(writes > 0 && writes <= 8, `unexpected write attempts: ${writes}`)
			assert(consoleErrors > 0 && consoleErrors <= 8, `unexpected reports: ${consoleErrors}`)
			assertEquals(logQueueSnapshot().pendingEntries, 0)
			await Deno.writeTextFile(path, "")
		}),
})

// ---------------------------------------------------------------------------
// Flush backoff (item 2)
// ---------------------------------------------------------------------------

Deno.test("flush backoff grows exponentially, is capped, and is jittered", () => {
	// No failures: the original batching delay is preserved.
	assertEquals(flushBackoffDelay(0, () => 0), LOG_FLUSH_DELAY_MS)
	// First failure retries at the base delay, then multiplies.
	assertEquals(flushBackoffDelay(1, () => 0), LOG_FLUSH_DELAY_MS)
	assertEquals(flushBackoffDelay(2, () => 0), LOG_FLUSH_DELAY_MS * 4)
	assertEquals(flushBackoffDelay(3, () => 0), LOG_FLUSH_DELAY_MS * 16)
	assert(flushBackoffDelay(4, () => 0) > flushBackoffDelay(3, () => 0))

	// Capped, never unbounded.
	assertEquals(flushBackoffDelay(50, () => 0), LOG_FLUSH_BACKOFF_MAX_MS)
	for (let failures = 1; failures <= 50; failures++) {
		const delay = flushBackoffDelay(failures)
		assert(delay > 0, `delay must stay positive at ${failures}`)
		assert(delay <= LOG_FLUSH_BACKOFF_MAX_MS, `delay exceeded cap at ${failures}: ${delay}`)
	}

	// Jitter only shortens the wait, by at most 20%.
	assertAlmostEquals(flushBackoffDelay(50, () => 1), LOG_FLUSH_BACKOFF_MAX_MS * 0.8, 1)
	const jittered = new Set(Array.from({ length: 32 }, () => flushBackoffDelay(6)))
	assert(jittered.size > 1, "backoff must be jittered, not a fixed schedule")
})

Deno.test({
	name: "persistent write failures back off instead of retrying every 200ms",
	permissions: { read: true, write: true },
	fn: () =>
		withLogFile(async (path) => {
			unregisterAppLogSink()
			const originalWrite = Deno.writeTextFile
			const originalConsoleError = console.error
			console.error = () => {}
			let writes = 0
			Deno.writeTextFile = (() => {
				writes++
				return Promise.reject(new Error("EACCES"))
			}) as typeof Deno.writeTextFile
			try {
				fileLog({ kind: "test", attempt: 1 })
				// Three failed flushes, driven directly rather than by the timer.
				for (let i = 0; i < 3; i++) await flushLogs().catch(() => {})
				const snapshot = logQueueSnapshot()
				// flushLogs gives up after FLUSH_MAX_ATTEMPTS and drops the batch, but
				// the failure counter is what stretches the timer.
				assert(writes >= 3, `expected repeated attempts, got ${writes}`)
				assert(
					snapshot.consecutiveFailures >= 3,
					`failures were not tracked: ${snapshot.consecutiveFailures}`,
				)
				// The next scheduled retry is strictly later than the flat delay.
				assert(
					flushBackoffDelay(snapshot.consecutiveFailures, () => 0) > LOG_FLUSH_DELAY_MS,
					"a persistent failure must not retry at the flat delay",
				)
			} finally {
				Deno.writeTextFile = originalWrite
				console.error = originalConsoleError
			}

			// Recovery resets the counter so normal batching resumes.
			fileLog({ kind: "test", attempt: 2 })
			await flushLogs()
			assertEquals(logQueueSnapshot().consecutiveFailures, 0)
			const entries = await readEntries(path)
			assertEquals(entries.at(-1)?.attempt, 2)
		}),
})

// ---------------------------------------------------------------------------
// tailLog reads only the tail (item 3)
// ---------------------------------------------------------------------------

Deno.test({
	name: "tailLog returns the last N lines, newest first",
	permissions: { read: true, write: true },
	fn: () =>
		withLogFile(async (path) => {
			unregisterAppLogSink()
			const lines = Array.from(
				{ length: 500 },
				(_, i) => JSON.stringify({ ts: i, kind: "request", sequence: i }),
			)
			await Deno.writeTextFile(path, `${lines.join("\n")}\n`)

			const tail = await tailLogEntries(10)
			assertEquals(tail.length, 10)
			// Newest first.
			assertEquals(tail[0].sequence, 499)
			assertEquals(tail[9].sequence, 490)
		}),
})

Deno.test({
	name: "tailLog does not read the whole file",
	permissions: { read: true, write: true },
	fn: () =>
		withLogFile(async (path) => {
			unregisterAppLogSink()
			// Comfortably larger than one chunk so a full read is measurable.
			const padding = "p".repeat(4_096)
			const lines = Array.from(
				{ length: 2_000 },
				(_, i) => JSON.stringify({ ts: i, kind: "request", sequence: i, padding }),
			)
			await Deno.writeTextFile(path, `${lines.join("\n")}\n`)
			const size = (await Deno.stat(path)).size
			assert(size > LOG_TAIL_CHUNK_BYTES * 4, `fixture too small: ${size}`)

			// A full-file read would go through readTextFile; assert it is not used.
			const originalReadTextFile = Deno.readTextFile
			Deno.readTextFile = (() => {
				throw new Error("tailLog must not read the entire file")
			}) as typeof Deno.readTextFile
			let bytesRead = 0
			const originalOpen = Deno.open
			Deno.open = (async (...args: Parameters<typeof Deno.open>) => {
				const file = await originalOpen(...args)
				const read = file.read.bind(file)
				file.read = async (buffer: Uint8Array) => {
					const n = await read(buffer)
					if (n !== null) bytesRead += n
					return n
				}
				return file
			}) as typeof Deno.open
			try {
				const tail = await tailLogEntries(5)
				assertEquals(tail.length, 5)
				assertEquals(tail[0].sequence, 1_999)
				assertEquals(tail[4].sequence, 1_995)
			} finally {
				Deno.readTextFile = originalReadTextFile
				Deno.open = originalOpen
			}
			// The whole point: memory touched is a small multiple of the chunk size.
			assert(bytesRead < size / 4, `read ${bytesRead} of ${size} bytes`)
		}),
})

Deno.test({
	name: "tailLog never splits a multi-byte character",
	permissions: { read: true, write: true },
	fn: () =>
		withLogFile(async (path) => {
			unregisterAppLogSink()
			// Emoji are 4-byte sequences; CJK are 3-byte. Long values guarantee a
			// chunk boundary lands inside one of them.
			const message = `渠道签到失败：额度不足 🚨🚨 ${"漢".repeat(600)}`
			const lines = Array.from(
				{ length: 400 },
				(_, i) => JSON.stringify({ ts: i, kind: "app", sequence: i, message }),
			)
			await Deno.writeTextFile(path, `${lines.join("\n")}\n`)
			const size = (await Deno.stat(path)).size
			assert(size > LOG_TAIL_CHUNK_BYTES * 4)

			// Request enough lines to span several chunk reads, so the decode covers
			// at least one chunk seam.
			const wanted = 120
			const tail = await tailLogEntries(wanted)
			assertEquals(tail.length, wanted)
			for (const entry of tail) {
				// A split sequence decodes to U+FFFD; an exact match proves none happened.
				assertEquals(entry.message, message)
			}
			assertEquals(tail[0].sequence, 399)
			assertEquals(tail[wanted - 1].sequence, 400 - wanted)
			// No replacement character anywhere in the decoded tail.
			assertEquals(JSON.stringify(tail).includes("\uFFFD"), false)
		}),
})

Deno.test({
	name: "tailLog decodes correctly when a chunk boundary lands mid-character",
	permissions: { read: true, write: true },
	fn: () =>
		withLogFile(async (path) => {
			unregisterAppLogSink()
			const encoder = new TextEncoder()
			// A 4-byte character can straddle the seam three ways (1, 2, or 3 of its
			// bytes in the later chunk), plus the two aligned cases. The backward
			// walk's first seam sits at `size - LOG_TAIL_CHUNK_BYTES`; with this
			// fixture `seam - emojiStart == 7 + delta`, so deltas -7..-3 sweep
			// offsets 0..4 and -6/-5/-4 are the genuine splits.
			assertEquals(encoder.encode("🚨").byteLength, 4)
			let strictSplits = 0
			for (const delta of [-7, -6, -5, -4, -3]) {
				const filler = "a".repeat(LOG_TAIL_CHUNK_BYTES + delta)
				const message = `🚨${filler}`
				const last = JSON.stringify({ ts: 2, kind: "app", sequence: 2, message })
				const first = JSON.stringify({
					ts: 1,
					kind: "app",
					sequence: 1,
					message: "h".repeat(2_048),
				})
				await Deno.writeTextFile(path, `${first}\n${last}\n`)

				// Assert the fixture still lands where this test needs it to, so it
				// cannot silently stop covering the case it exists for.
				const bytes = encoder.encode(`${first}\n${last}\n`)
				const offset = bytes.length - LOG_TAIL_CHUNK_BYTES - bytes.indexOf(0xf0)
				assertEquals(offset, 7 + delta)
				if (offset > 0 && offset < 4) strictSplits++

				const tail = await tailLogEntries(1)
				assertEquals(tail.length, 1)
				assertEquals(tail[0].sequence, 2)
				assertEquals(tail[0].message, message)
				assertEquals(JSON.stringify(tail).includes("\uFFFD"), false)
			}
			assertEquals(strictSplits, 3)
		}),
})

Deno.test({
	name: "tailLog handles files smaller than one chunk and a missing final newline",
	permissions: { read: true, write: true },
	fn: () =>
		withLogFile(async (path) => {
			unregisterAppLogSink()
			// No trailing newline: the last line must still be returned.
			await Deno.writeTextFile(
				path,
				[
					JSON.stringify({ ts: 1, kind: "request", sequence: 1 }),
					JSON.stringify({ ts: 2, kind: "request", sequence: 2 }),
					JSON.stringify({ ts: 3, kind: "request", sequence: 3 }),
				].join("\n"),
			)
			const tail = await tailLogEntries(10)
			assertEquals(tail.map((e) => e.sequence), [3, 2, 1])

			// Asking for fewer lines than the file holds.
			assertEquals((await tailLogEntries(2)).map((e) => e.sequence), [3, 2])
			// Asking for exactly the line count.
			assertEquals((await tailLogEntries(3)).map((e) => e.sequence), [3, 2, 1])

			// A single line, with and without a trailing newline.
			await Deno.writeTextFile(path, JSON.stringify({ ts: 9, sequence: 9 }))
			assertEquals((await tailLogEntries(5)).map((e) => e.sequence), [9])
			await Deno.writeTextFile(path, `${JSON.stringify({ ts: 9, sequence: 9 })}\n`)
			assertEquals((await tailLogEntries(5)).map((e) => e.sequence), [9])

			// An empty file, and a zero-line request.
			await Deno.writeTextFile(path, "")
			assertEquals(await tailLogEntries(5), [])
			await Deno.writeTextFile(path, `${JSON.stringify({ ts: 9, sequence: 9 })}\n`)
			assertEquals(await tailLogEntries(0), [])
		}),
})

Deno.test({
	name: "tailLog skips unparsable lines and a truncated leading line",
	permissions: { read: true, write: true },
	fn: () =>
		withLogFile(async (path) => {
			unregisterAppLogSink()
			await Deno.writeTextFile(
				path,
				[
					"{not json at all",
					JSON.stringify({ ts: 1, sequence: 1 }),
					"",
					JSON.stringify({ ts: 2, sequence: 2 }),
				].join("\n") + "\n",
			)
			const tail = await tailLogEntries(10)
			assertEquals(tail.map((e) => e.sequence), [2, 1])
		}),
})

// ---------------------------------------------------------------------------
// Shutdown durability (item 4)
// ---------------------------------------------------------------------------

Deno.test({
	name: "flushLogsSync writes buffered entries without awaiting",
	permissions: { read: true, write: true },
	fn: () =>
		withLogFile(async (path) => {
			unregisterAppLogSink()
			fileLog({ kind: "test", sequence: 1 })
			fileLog({ kind: "test", sequence: 2 })
			assert(logQueueSnapshot().pendingEntries > 0)

			// No await: this is the path available when Deno.exit is imminent.
			const written = flushLogsSync()
			assertEquals(written, 2)
			const snapshot = logQueueSnapshot()
			assertEquals(snapshot.pendingEntries, 0)
			assertEquals(snapshot.pendingBytes, 0)

			const entries = await readEntries(path)
			assertEquals(entries.map((e) => e.sequence), [1, 2])
			// Idempotent: a second call has nothing left to do.
			assertEquals(flushLogsSync(), 0)
			assertEquals((await readEntries(path)).length, 2)
		}),
})

Deno.test({
	name: "flushLogs is idempotent and safe to call concurrently",
	permissions: { read: true, write: true },
	fn: () =>
		withLogFile(async (path) => {
			unregisterAppLogSink()
			for (let i = 0; i < 5; i++) fileLog({ kind: "test", sequence: i })
			// Concurrent callers must not duplicate or lose entries.
			await Promise.all([flushLogs(), flushLogs(), flushLogs()])
			assertEquals(logQueueSnapshot().pendingEntries, 0)
			assertEquals((await readEntries(path)).map((e) => e.sequence), [0, 1, 2, 3, 4])

			// Safe on an empty queue, repeatedly.
			await flushLogs()
			await flushLogs()
			assertEquals((await readEntries(path)).length, 5)
		}),
})

Deno.test("flushLogs and flushLogsSync are safe with no log path configured", async () => {
	configureLogger({ path: "" })
	await clearLogs()
	fileLog({ kind: "test", sequence: 1 })
	assertEquals(flushLogsSync(), 0)
	await flushLogs()
	assertEquals(logQueueSnapshot().pendingEntries, 0)
})

Deno.test({
	name: "buffered entries survive a forced Deno.exit",
	permissions: { read: true, write: true, run: true, env: true },
	fn: async () => {
		// The gap this closes only exists in a real process: main.ts's shutdown
		// timeout calls Deno.exit, which runs no pending microtasks, so an async
		// flush cannot land. Assert it in a subprocess rather than trusting that
		// `unload` behaves as documented.
		const dir = await Deno.makeTempDir()
		const path = `${dir}/exit.jsonl`
		const script = `${dir}/exit.ts`
		const loggerUrl = import.meta.resolve("./logger.ts")
		const logUrl = import.meta.resolve("../util/log.ts")
		await Deno.writeTextFile(
			script,
			`import { configureLogger, fileLog } from ${JSON.stringify(loggerUrl)}\n` +
				`import { log } from ${JSON.stringify(logUrl)}\n` +
				`configureLogger({ path: ${JSON.stringify(path)} })\n` +
				`fileLog({ kind: "request", marker: "buffered-request" })\n` +
				`log.error("startup alert", { errorId: "e_exit" })\n` +
				`Deno.exit(1)\n`,
		)
		try {
			const command = new Deno.Command(Deno.execPath(), {
				args: ["run", "--quiet", "--unstable-kv", "-A", "--no-check", script],
				stdout: "null",
				stderr: "null",
			})
			const { code } = await command.output()
			assertEquals(code, 1)

			const entries = await readEntries(path)
			// Both the request line and the application-level error must be durable.
			assertEquals(entries.length, 2)
			assertEquals(entries[0].marker, "buffered-request")
			assertEquals(entries[1].kind, "app")
			assertEquals(entries[1].level, "error")
			assertEquals((entries[1].meta as Record<string, unknown>).errorId, "e_exit")
		} finally {
			await Deno.remove(dir, { recursive: true })
		}
	},
})
