import { assertEquals, assertStringIncludes } from "@std/assert"
import { createLogsApp } from "./logs.ts"
import { clearRecentRequests, configureLogger, recordRequest } from "../../services/logger.ts"

function app(): ReturnType<typeof createLogsApp> {
	return createLogsApp()
}

Deno.test("logs API rejects malformed pagination instead of silently defaulting", async () => {
	clearRecentRequests()
	const logs = app()
	for (
		const [path, param, max] of [
			["/requests?limit=", "limit", 200],
			["/file?lines=", "lines", 1_000],
		] as const
	) {
		for (const raw of ["0", "-5", "abc", "12.5", "1e3", " 12", "+12", "NaN", "Infinity"]) {
			const response = await logs.request(`${path}${encodeURIComponent(raw)}`)
			assertEquals(response.status, 400, `expected 400 for ${param}=${raw}`)
			const body = await response.json()
			assertEquals(body.error.type, "invalid_request_error")
			assertEquals(body.error.param, param)
			assertStringIncludes(body.error.message, `between 1 and ${max}`)
		}
	}

	// Above the cap is refused rather than clamped, so the response can never
	// claim to answer a query it actually narrowed.
	const tooMany = await logs.request("/requests?limit=201")
	assertEquals(tooMany.status, 400)
	const tooManyLines = await logs.request("/file?lines=1001")
	assertEquals(tooManyLines.status, 400)
})

Deno.test("logs API echoes the effective limit alongside recent requests", async () => {
	clearRecentRequests()
	for (let i = 0; i < 5; i++) {
		recordRequest({
			ts: 1_000 + i,
			method: "POST",
			path: "/v1/chat/completions",
			status: 200,
			durationMs: 12,
			model: `m${i}`,
		})
	}

	const limited = await app().request("/requests?limit=2")
	assertEquals(limited.status, 200)
	const body = await limited.json()
	assertEquals(body.limit, 2)
	assertEquals(body.count, 2)
	assertEquals(body.requests.length, 2)
	// Newest first.
	assertEquals(body.requests[0].model, "m4")

	const defaulted = await app().request("/requests")
	const defaultedBody = await defaulted.json()
	assertEquals(defaultedBody.limit, 100)
	assertEquals(defaultedBody.count, 5)

	const boundary = await app().request("/requests?limit=200")
	assertEquals(boundary.status, 200)
	assertEquals((await boundary.json()).limit, 200)
	clearRecentRequests()
})

Deno.test({
	name: "logs API tails the configured file log and reports the requested size",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const dir = await Deno.makeTempDir()
		const path = `${dir}/heimdall.log`
		try {
			configureLogger({ path })
			clearRecentRequests()
			recordRequest({
				ts: 1_000,
				method: "POST",
				path: "/v1/messages",
				status: 200,
				durationMs: 5,
			})

			const response = await app().request("/file?lines=10")
			assertEquals(response.status, 200)
			const body = await response.json()
			assertEquals(body.requested, 10)
			assertEquals(body.lines, body.entries.length)
			assertEquals(body.entries[0].kind, "request")
		} finally {
			configureLogger({ path: "" })
			clearRecentRequests()
			await Deno.remove(dir, { recursive: true })
		}
	},
})

Deno.test({
	name: "logs API maps a log storage failure to 503 without leaking the log path",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const dir = await Deno.makeTempDir()
		// A directory where a file is expected: reads and writes both fail with an
		// I/O error whose message embeds the absolute path.
		const path = `${dir}/heimdall-log-dir`
		await Deno.mkdir(path)
		try {
			configureLogger({ path })
			clearRecentRequests()

			const cleared = await app().request("/", { method: "DELETE" })
			assertEquals(cleared.status, 503)
			const clearedBody = await cleared.json()
			assertEquals(clearedBody.error.type, "service_unavailable")
			assertStringIncludes(clearedBody.error.message, "clear the log file")
			assertEquals(JSON.stringify(clearedBody).includes(path), false)
			assertEquals(JSON.stringify(clearedBody).includes("heimdall-log-dir"), false)

			// The read path must report the same fault. `tailLog` swallows its own
			// I/O error and returns [], so an unreadable log used to answer
			// 200 {"lines":0} — indistinguishable from an empty log, which sends an
			// operator looking for missing traffic in exactly the wrong direction.
			const read = await app().request("/file?lines=10")
			assertEquals(read.status, 503)
			const readBody = await read.json()
			assertEquals(readBody.error.type, "service_unavailable")
			assertStringIncludes(readBody.error.message, "read the log file")
			assertEquals(JSON.stringify(readBody).includes(path), false)
			assertEquals(JSON.stringify(readBody).includes("heimdall-log-dir"), false)
		} finally {
			configureLogger({ path: "" })
			clearRecentRequests()
			await Deno.remove(dir, { recursive: true })
		}
	},
})

Deno.test({
	name: "logs API distinguishes a readable empty log from an unreadable one",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const dir = await Deno.makeTempDir()
		const path = `${dir}/heimdall.log`
		try {
			// A configured, readable, genuinely empty log is not a failure: it must
			// stay a 200 so a quiet gateway does not look like a broken one.
			configureLogger({ path })
			clearRecentRequests()
			const empty = await app().request("/file?lines=10")
			assertEquals(empty.status, 200)
			const emptyBody = await empty.json()
			assertEquals(emptyBody.requested, 10)
			assertEquals(emptyBody.lines, emptyBody.entries.length)

			// With file logging switched off there is nothing to read and nothing
			// broken, so this is also a 200 with an empty result.
			configureLogger({ path: "" })
			const disabled = await app().request("/file?lines=10")
			assertEquals(disabled.status, 200)
			const disabledBody = await disabled.json()
			assertEquals(disabledBody.lines, 0)
			assertEquals(disabledBody.entries, [])
		} finally {
			configureLogger({ path: "" })
			clearRecentRequests()
			await Deno.remove(dir, { recursive: true })
		}
	},
})

Deno.test({
	name: "logs API clears the ring buffer and the file log",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const dir = await Deno.makeTempDir()
		const path = `${dir}/heimdall.log`
		try {
			configureLogger({ path })
			clearRecentRequests()
			recordRequest({ ts: 1, method: "GET", path: "/v1/models", status: 200, durationMs: 1 })

			const response = await app().request("/", { method: "DELETE" })
			assertEquals(response.status, 200)
			assertEquals(await response.json(), { ok: true })

			const after = await app().request("/requests")
			assertEquals((await after.json()).count, 0)
			assertEquals(await Deno.readTextFile(path), "")
		} finally {
			configureLogger({ path: "" })
			clearRecentRequests()
			await Deno.remove(dir, { recursive: true })
		}
	},
})
