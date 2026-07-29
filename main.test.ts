import { assertEquals } from "@std/assert"
import { buildApp } from "./main.ts"
import { closeKv, setKvForTesting } from "./src/store/kv.ts"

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
