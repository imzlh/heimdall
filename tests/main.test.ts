import { assertEquals } from "@std/assert"
import { buildApp, createShutdownSequence } from "../main.ts"
import { closeKv, setKvForTesting } from "../src/store/kv.ts"

Deno.test("ADMIN_TOKEN protects only the admin API, not the chat product", async () => {
	const app = buildApp({
		dataDir: "./data",
		port: 8088,
		host: "127.0.0.1",
		kvPath: "./data/heimdall.db",
		logPath: "./data/heimdall.log",
		sqlitePath: "./data/conversations.sqlite3",
		filesDir: "./data/files",
		adminToken: "admin-secret",
	})

	const [admin, chat] = await Promise.all([
		app.request("http://localhost/api/admin/health"),
		app.request("http://localhost/api/chat/message"),
	])

	assertEquals(admin.status, 401)
	assertEquals(chat.status, 426)
})

Deno.test({
	name: "readiness reports the control-plane store and channel inventory",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		try {
			const app = buildApp({
				dataDir: "./data",
				port: 8088,
				host: "127.0.0.1",
				kvPath: ":memory:",
				logPath: "./data/heimdall.log",
				sqlitePath: "./data/conversations.sqlite3",
				filesDir: "./data/files",
				adminToken: undefined,
			})
			const response = await app.request("http://localhost/ready")
			assertEquals(response.status, 200)
			assertEquals((await response.json()).status, "ready")
		} finally {
			closeKv()
		}
	},
})

Deno.test("shutdown stops workers, drains, flushes, then closes stores in order", async () => {
	const order: string[] = []
	let exitCode: number | undefined
	const shutdown = createShutdownSequence({
		timeoutMs: 5_000,
		stopWorkers: () => order.push("stopWorkers"),
		drainServer: async () => {
			order.push("drain:start")
			await new Promise((r) => setTimeout(r, 10))
			order.push("drain:end")
		},
		disposePlugins: async () => {
			order.push("disposePlugins")
		},
		flush: async () => {
			order.push("flush")
		},
		closeStores: () => order.push("closeStores"),
		exit: (code) => {
			exitCode = code
			order.push(`exit:${code}`)
		},
	})

	await shutdown()

	// Stores must close only after in-flight requests finish: those requests emit
	// fire-and-forget health/stats writes, which would fail on a closed handle.
	assertEquals(order, [
		"stopWorkers",
		"drain:start",
		"drain:end",
		"disposePlugins",
		"flush",
		"closeStores",
		"exit:0",
	])
	assertEquals(exitCode, 0)
})

Deno.test("a second signal does not restart the shutdown sequence", async () => {
	let closes = 0
	let exits = 0
	const shutdown = createShutdownSequence({
		timeoutMs: 5_000,
		stopWorkers: () => {},
		drainServer: () => new Promise((r) => setTimeout(r, 20)),
		flush: () => Promise.resolve(),
		closeStores: () => closes++,
		exit: () => exits++,
	})

	// An impatient operator pressing Ctrl+C twice must not close stores while the
	// first pass is still draining.
	await Promise.all([shutdown(), shutdown(), shutdown()])

	assertEquals(closes, 1)
	assertEquals(exits, 1)
})

Deno.test("a wedged drain forces exit(1) instead of hanging", async () => {
	let exitCode: number | undefined
	let closed = false
	const shutdown = createShutdownSequence({
		timeoutMs: 30,
		stopWorkers: () => {},
		// Never settles: an upstream holding a stream open past the grace period.
		drainServer: () => new Promise<void>(() => {}),
		flush: () => Promise.resolve(),
		closeStores: () => {
			closed = true
		},
		exit: (code) => {
			exitCode ??= code
		},
	})

	shutdown()
	await new Promise((r) => setTimeout(r, 200))

	assertEquals(exitCode, 1)
	assertEquals(closed, false)
})

Deno.test("a wedged log flush still closes stores and exits 0", async () => {
	let closed = false
	let exitCode: number | undefined
	const shutdown = createShutdownSequence({
		timeoutMs: 5_000,
		flushTimeoutMs: 20,
		stopWorkers: () => {},
		drainServer: () => Promise.resolve(),
		// A wedged filesystem must not keep KV and SQLite open.
		flush: () => new Promise<void>(() => {}),
		closeStores: () => {
			closed = true
		},
		exit: (code) => {
			exitCode ??= code
		},
	})

	await shutdown()

	assertEquals(closed, true)
	assertEquals(exitCode, 0)
})

Deno.test("a failing drain does not prevent stores from closing", async () => {
	let closed = false
	let exitCode: number | undefined
	const shutdown = createShutdownSequence({
		timeoutMs: 5_000,
		stopWorkers: () => {},
		drainServer: () => Promise.reject(new Error("listener already gone")),
		flush: () => Promise.resolve(),
		closeStores: () => {
			closed = true
		},
		exit: (code) => {
			exitCode ??= code
		},
	})

	await shutdown()

	assertEquals(closed, true)
	assertEquals(exitCode, 0)
})
