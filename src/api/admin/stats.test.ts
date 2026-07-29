import { assertEquals, assertStringIncludes } from "@std/assert"
import { createStatsApp } from "./stats.ts"
import { closeKv, setKvForTesting } from "../../store/kv.ts"
import { recordStat } from "../../store/stats.ts"
import { todayISO } from "../../util/time.ts"

async function withKv(
	fn: (app: ReturnType<typeof createStatsApp>) => Promise<void>,
): Promise<void> {
	const kv = await Deno.openKv(":memory:")
	setKvForTesting(kv)
	try {
		await fn(createStatsApp())
	} finally {
		closeKv()
	}
}

Deno.test({
	name: "stats API labels every bucket with an explicit date",
	permissions: { env: true, read: true, write: true },
	fn: () =>
		withKv(async (app) => {
			const today = todayISO()
			await recordStat("gpt-4o", { requests: 2, successes: 2, totalTokens: 30 }, today)

			const overview = await app.request("/")
			assertEquals(overview.status, 200)
			const body = await overview.json()
			assertEquals(body.date, today)
			assertEquals(body.today.date, today)
			assertEquals(body.today.counters.requests, 2)
			assertEquals(body.week.requests, 2)
			assertEquals(body.models, [{
				model: "gpt-4o",
				counters: {
					requests: 2,
					successes: 2,
					failures: 0,
					promptTokens: 0,
					completionTokens: 0,
					totalTokens: 30,
				},
			}])
		}),
})

Deno.test({
	name: "stats API rejects malformed date parameters instead of returning an empty bucket",
	permissions: { env: true, read: true, write: true },
	fn: () =>
		withKv(async (app) => {
			// A silently-coerced date reads back as "no traffic", which is
			// indistinguishable from a real zero. Each of these must be a 400.
			for (
				const date of [
					"2024-1-1",
					"24-01-01",
					"2024/01/01",
					"not-a-date",
					"2024-02-31",
					"2024-13-01",
					"2024-00-10",
					"9999-01-01",
					"2019-12-31",
					"2024-01-01T00:00:00Z",
					" 2024-01-01",
				]
			) {
				const response = await app.request(`/models?date=${encodeURIComponent(date)}`)
				assertEquals(response.status, 400, `expected 400 for date=${date}`)
				const body = await response.json()
				assertEquals(body.error.type, "invalid_request_error")
				assertEquals(body.error.param, "date")
				// The message must tell the admin what shape is expected.
				assertStringIncludes(JSON.stringify(body.error.message), "date")
			}
		}),
})

Deno.test({
	name: "stats API accepts a valid explicit date and defaults to today",
	permissions: { env: true, read: true, write: true },
	fn: () =>
		withKv(async (app) => {
			await recordStat("claude", { requests: 1 }, "2024-03-05")

			const explicit = await app.request("/models?date=2024-03-05")
			assertEquals(explicit.status, 200)
			const explicitBody = await explicit.json()
			assertEquals(explicitBody.date, "2024-03-05")
			assertEquals(explicitBody.models[0].model, "claude")

			for (const path of ["/models", "/models?date="]) {
				const response = await app.request(path)
				assertEquals(response.status, 200)
				assertEquals((await response.json()).date, todayISO())
			}
		}),
})

Deno.test({
	name: "stats API rejects out-of-range and non-integer day counts",
	permissions: { env: true, read: true, write: true },
	fn: () =>
		withKv(async (app) => {
			// Clamping 500 -> 90 answers a different question than the caller asked.
			for (const days of ["0", "-1", "91", "500", "7.5", "abc", "1e2", " 7", "+7", "NaN"]) {
				const response = await app.request(`/range?days=${encodeURIComponent(days)}`)
				assertEquals(response.status, 400, `expected 400 for days=${days}`)
				const body = await response.json()
				assertEquals(body.error.type, "invalid_request_error")
				assertEquals(body.error.param, "days")
				assertStringIncludes(body.error.message, "between 1 and 90")
			}

			for (const [query, expected] of [["", 7], ["?days=1", 1], ["?days=90", 90]] as const) {
				const response = await app.request(`/range${query}`)
				assertEquals(response.status, 200)
				const body = await response.json()
				assertEquals(body.days, expected)
				assertEquals(body.series.length, expected)
			}
		}),
})

Deno.test({
	name: "stats API reports a store outage as 503 without leaking store internals",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		// No KV is configured: every store read throws. The handler must classify
		// that as a dependency outage, not answer 500 with the raw message.
		closeKv()
		const app = createStatsApp()
		for (const path of ["/", "/range?days=3", "/models?date=2024-03-05"]) {
			const response = await app.request(path)
			assertEquals(response.status, 503, `expected 503 for ${path}`)
			const body = await response.json()
			assertEquals(body.error.type, "service_unavailable")
			assertStringIncludes(body.error.message, "retry shortly")
			// No stack, no store path, no driver text.
			assertEquals(JSON.stringify(body).toLowerCase().includes("kv"), false)
			assertEquals(Object.hasOwn(body.error, "stack"), false)
		}
	},
})
