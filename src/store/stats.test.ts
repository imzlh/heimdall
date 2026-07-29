import { assertEquals } from "@std/assert"
import { setKvForTesting } from "./kv.ts"
import { getDailyStats, getModelStatsForDate, getRangeTotals, recordStat } from "./stats.ts"

async function freshKv(): Promise<Deno.Kv> {
	const kv = await Deno.openKv(":memory:")
	setKvForTesting(kv)
	return kv
}

Deno.test("recordStat: accumulates daily + per-model counters", async () => {
	const kv = await freshKv()
	const date = "2026-06-12"
	await recordStat("gpt-4o", { requests: 1 }, date)
	await recordStat("gpt-4o", {
		successes: 1,
		promptTokens: 10,
		completionTokens: 5,
		totalTokens: 15,
	}, date)
	await recordStat("claude-3", { requests: 1, failures: 1 }, date)

	const daily = await getDailyStats(date)
	assertEquals(daily.counters.requests, 2)
	assertEquals(daily.counters.successes, 1)
	assertEquals(daily.counters.failures, 1)
	assertEquals(daily.counters.totalTokens, 15)

	const models = await getModelStatsForDate(date)
	assertEquals(models.length, 2)
	const gpt = models.find((m) => m.model === "gpt-4o")!
	assertEquals(gpt.counters.requests, 1)
	assertEquals(gpt.counters.promptTokens, 10)
	await kv.close()
})

Deno.test("recordStat: empty model only touches the daily bucket", async () => {
	const kv = await freshKv()
	const date = "2026-06-12"
	await recordStat("", { requests: 1 }, date)
	assertEquals((await getDailyStats(date)).counters.requests, 1)
	assertEquals((await getModelStatsForDate(date)).length, 0)
	await kv.close()
})

Deno.test("getRangeTotals: sums across days", async () => {
	const kv = await freshKv()
	const today = new Date()
	const iso = (d: Date) => {
		const y = d.getFullYear()
		const m = String(d.getMonth() + 1).padStart(2, "0")
		const day = String(d.getDate()).padStart(2, "0")
		return `${y}-${m}-${day}`
	}
	const yesterday = new Date(today)
	yesterday.setDate(today.getDate() - 1)
	await recordStat("m", { requests: 3 }, iso(today))
	await recordStat("m", { requests: 4 }, iso(yesterday))
	const totals = await getRangeTotals(7)
	assertEquals(totals.requests, 7)
	await kv.close()
})
