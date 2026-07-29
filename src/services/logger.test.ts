import { assert, assertEquals, assertRejects } from "@std/assert"
import {
	clearLogs,
	configureLogger,
	fileLog,
	flushLogs,
	listRecentRequests,
	logQueueSnapshot,
	MAX_PENDING_LOG_BYTES,
	MAX_PENDING_LOG_ENTRIES,
	MAX_REQUEST_LOG_FIELD_CHARS,
	MAX_REQUEST_LOG_MODEL_CHARS,
	recordRequest,
} from "./logger.ts"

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
			await clearLogs()
			await Deno.remove(dir, { recursive: true })
		}
	},
})
