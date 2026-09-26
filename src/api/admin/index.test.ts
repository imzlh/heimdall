import { assert, assertEquals, assertStringIncludes } from "@std/assert"
import { Hono } from "hono"
import { createAdminApp } from "./index.ts"
import { closeKv, setKvForTesting } from "../../store/kv.ts"

/**
 * Without a token, `adminAuth` requires a real loopback transport peer, which
 * the Hono test client does not provide. These tests therefore always configure
 * a token and present it, so what is under test is the error/response contract
 * rather than the auth gate.
 */
const TOKEN = "admin-test-token"

function authed(extra: Record<string, string> = {}): RequestInit {
	return { headers: { host: "localhost", authorization: `Bearer ${TOKEN}`, ...extra } }
}

function adminApp(): Hono {
	return createAdminApp({ adminToken: TOKEN })
}

Deno.test("admin API answers liveness without touching any dependency", async () => {
	// No KV configured at all: /health must still succeed.
	closeKv()
	const response = await adminApp().request("http://localhost/health", authed())
	assertEquals(response.status, 200)
	const body = await response.json()
	assertEquals(body.ok, true)
	assert(typeof body.ts === "number")
})

Deno.test("admin API exposes the protocol registry", async () => {
	const response = await adminApp().request("http://localhost/protocols", authed())
	assertEquals(response.status, 200)
	const body = await response.json()
	assertEquals(body.protocols.map((protocol: { key: string }) => protocol.key), [
		"anthropic",
		"chathub",
		"openai",
	])
})

Deno.test({
	name: "admin readiness exposes channel inventory that public /ready withholds",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		try {
			const response = await adminApp().request("http://localhost/ready", authed())
			assertEquals(response.status, 200)
			const body = await response.json()
			assertEquals(body.status, "ready")
			// Authenticated surface: inventory counts are allowed here.
			assertEquals(body.channels, { configured: 0, enabled: 0 })
			// Empty inventory is degraded, and it says why.
			assertEquals(body.state, "degraded")
			assertEquals(body.reason, "no_channels_configured")
			assert(typeof body.summary === "string" && body.summary.length > 0)
		} finally {
			closeKv()
		}
	},
})

Deno.test({
	name: "admin readiness reports a store outage as 503 with a reason classification",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		closeKv()
		const response = await adminApp().request("http://localhost/ready", authed())
		assertEquals(response.status, 503)
		const body = await response.json()
		assertEquals(body.status, "not_ready")
		assertEquals(body.state, "unready")
		assertEquals(body.reason, "store_unavailable")
		assertEquals(body.dependencies.kv, "unavailable")
		// Classification only — no store path or driver message.
		assertEquals(JSON.stringify(body).includes("initKv"), false)
	},
})

Deno.test("admin API returns a JSON error envelope for unknown endpoints", async () => {
	const app = adminApp()
	for (
		const [path, method] of [
			["http://localhost/nope", "GET"],
			["http://localhost/stats/bogus", "GET"],
			["http://localhost/health", "DELETE"],
		] as const
	) {
		const response = await app.request(path, { method, ...authed() })
		assertEquals(response.status, 404, `expected 404 for ${method} ${path}`)
		assertEquals(response.headers.get("content-type")?.includes("application/json"), true)
		const body = await response.json()
		assertEquals(body.error.type, "not_found")
		assertStringIncludes(body.error.message, "unknown admin endpoint")
	}
})

Deno.test("unknown-endpoint 404 bounds the path it echoes back", async () => {
	const long = "a".repeat(4_000)
	const response = await adminApp().request(`http://localhost/${long}`, authed())
	assertEquals(response.status, 404)
	const body = await response.json()
	assert(
		body.error.message.length < 300,
		`echoed path was not bounded: ${body.error.message.length}`,
	)
})

Deno.test("admin auth failures use the shared error envelope", async () => {
	const app = adminApp()
	const unauthorized = await app.request("http://localhost/health", {
		headers: { host: "localhost" },
	})
	assertEquals(unauthorized.status, 401)
	const body = await unauthorized.json()
	assertEquals(body.error.type, "auth_error")
	assert(typeof body.error.message === "string")
	// The expected credential must never appear in the rejection.
	assertEquals(JSON.stringify(body).includes(TOKEN), false)

	const wrongToken = await app.request("http://localhost/health", {
		headers: { host: "localhost", authorization: "Bearer wrong" },
	})
	assertEquals(wrongToken.status, 401)
	assertEquals((await wrongToken.json()).error.type, "auth_error")
})

/**
 * A real unmodelled failure: with no KV connection, `/channels` and `/settings`
 * let the store's initialization error escape their handlers. Hono's own
 * default for an uncaught throw is a plain-text "Internal Server Error" with no
 * envelope and no correlation id, so this is what the guard middleware replaces.
 */
Deno.test({
	name: "an unhandled admin error is converted to a controlled 500 with a correlation id",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		closeKv()
		const app = adminApp()
		for (const path of ["http://localhost/channels", "http://localhost/settings"]) {
			const response = await app.request(path, authed())
			assertEquals(response.status, 500, `expected 500 for ${path}`)
			assertEquals(response.headers.get("content-type")?.includes("application/json"), true)
			const body = await response.json()
			assertEquals(body.error.type, "internal_error")
			assertStringIncludes(body.error.message, "error id")
			// A correlation id lets an admin find the detail in the log.
			assert(/^err_[0-9a-f]{12}$/.test(body.error.errorId), `bad id: ${body.error.errorId}`)
			// Nothing internal is echoed: no store path, no stack, no driver text.
			const serialized = JSON.stringify(body)
			assertEquals(serialized.includes("initKv"), false)
			assertEquals(serialized.includes("kv.ts"), false)
			assertEquals(serialized.toLowerCase().includes("stack"), false)
			assertEquals(Object.keys(body.error).sort(), ["errorId", "message", "type"])
		}
	},
})

Deno.test({
	name: "each unhandled admin error gets its own correlation id",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		closeKv()
		const app = adminApp()
		const ids = new Set<string>()
		for (let i = 0; i < 3; i++) {
			const response = await app.request("http://localhost/channels", authed())
			assertEquals(response.status, 500)
			ids.add((await response.json()).error.errorId)
		}
		assertEquals(ids.size, 3)
	},
})

Deno.test({
	name: "the admin error envelope survives being mounted inside a parent app",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		// main.ts mounts this router with `route()`, and a sub-app `notFound` handler
		// is ignored in that arrangement — hence guard middleware + a catch-all route.
		closeKv()
		const parent = new Hono()
		parent.route("/api/admin", adminApp())

		const boom = await parent.request("http://localhost/api/admin/channels", authed())
		assertEquals(boom.status, 500)
		const body = await boom.json()
		assertEquals(body.error.type, "internal_error")
		assertEquals(JSON.stringify(body).includes("initKv"), false)

		const missing = await parent.request("http://localhost/api/admin/nope", authed())
		assertEquals(missing.status, 404)
		assertEquals((await missing.json()).error.type, "not_found")
	},
})

Deno.test("every admin error response uses the { error: { message, type } } envelope", async () => {
	closeKv()
	const app = adminApp()
	const cases: Array<[string, number]> = [
		["http://localhost/nope", 404],
		["http://localhost/stats/range?days=0", 400],
		["http://localhost/stats/models?date=2024-02-31", 400],
		["http://localhost/logs/requests?limit=abc", 400],
		["http://localhost/logs/file?lines=0", 400],
		["http://localhost/stats", 503],
	]
	for (const [path, expected] of cases) {
		const response = await app.request(path, authed())
		assertEquals(response.status, expected, `unexpected status for ${path}`)
		const body = await response.json()
		assert(typeof body.error === "object" && body.error !== null, `no envelope for ${path}`)
		assert(typeof body.error.message === "string" && body.error.message.length > 0)
		assert(typeof body.error.type === "string" && body.error.type.length > 0)
	}
})
