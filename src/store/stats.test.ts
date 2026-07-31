import { assert, assertEquals, assertRejects } from "@std/assert"
import { getKv, KV_KEYS, setKvForTesting } from "./kv.ts"
import {
	getDailyStats,
	getModelStatsForDate,
	getRangeTotals,
	pruneOldStats,
	recordStat,
	statsRetentionCutoff,
} from "./stats.ts"

async function freshKv(): Promise<Deno.Kv> {
	const kv = await Deno.openKv(":memory:")
	setKvForTesting(kv)
	return kv
}

/** Count records under a prefix without going through the public readers. */
async function countPrefix(prefix: Deno.KvKey): Promise<number> {
	let n = 0
	for await (const _ of getKv().list({ prefix })) n++
	return n
}

async function listDates(prefix: Deno.KvKey, index: number): Promise<string[]> {
	const out = new Set<string>()
	for await (const entry of getKv().list({ prefix })) out.add(String(entry.key[index]))
	return [...out].sort()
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

// ---------------------------------------------------------------------------
// Item 2: the daily and per-model buckets share one transaction
// ---------------------------------------------------------------------------

Deno.test("recordStat: daily total always equals the sum of its models", async () => {
	const kv = await freshKv()
	const date = "2026-06-13"
	// Hammer the same date from several models at once. The two buckets are
	// written by one atomic commit, so no interleaving can leave the day total
	// disagreeing with the per-model rows.
	await Promise.all([
		...Array.from({ length: 8 }, () => recordStat("a", { requests: 1, successes: 1 }, date)),
		...Array.from({ length: 8 }, () => recordStat("b", { requests: 1, successes: 1 }, date)),
	])

	const daily = await getDailyStats(date)
	const models = await getModelStatsForDate(date)
	const summed = models.reduce((n, m) => n + m.counters.requests, 0)
	assertEquals(daily.counters.requests, 16)
	assertEquals(summed, daily.counters.requests)
	assertEquals(
		models.reduce((n, m) => n + m.counters.successes, 0),
		daily.counters.successes,
	)
	await kv.close()
})

Deno.test("recordStat: a contended increment is dropped from BOTH buckets or neither", async () => {
	const kv = await freshKv()
	const date = "2026-06-14"
	await Promise.all(
		Array.from({ length: 24 }, (_, i) => recordStat(`m${i % 3}`, { requests: 1 }, date)),
	)
	const daily = await getDailyStats(date)
	const models = await getModelStatsForDate(date)
	// Whatever survived contention, the invariant holds: the day is exactly the
	// sum of its models. (Pre-fix, an independent CAS drop broke this.)
	assertEquals(
		models.reduce((n, m) => n + m.counters.requests, 0),
		daily.counters.requests,
	)
	await kv.close()
})

// ---------------------------------------------------------------------------
// Item 1: retention pruning
// ---------------------------------------------------------------------------

Deno.test("statsRetentionCutoff: keeps exactly the window the readers expose", () => {
	const from = new Date(2026, 5, 20)
	// retentionDays=7 keeps the 7 days getRangeTotals(7) reads: 14th..20th.
	assertEquals(statsRetentionCutoff(7, from), "2026-06-14")
	assertEquals(statsRetentionCutoff(1, from), "2026-06-20")
	assertEquals(statsRetentionCutoff(30, from), "2026-05-22")
})

Deno.test("pruneOldStats: deletes beyond the retention window, keeps inside it", async () => {
	const kv = await freshKv()
	const now = new Date(2026, 5, 20)
	// Seed 10 consecutive days ending at `now`, two models per day.
	const dates: string[] = []
	for (let i = 0; i < 10; i++) {
		const d = new Date(now)
		d.setDate(now.getDate() - i)
		const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${
			String(d.getDate()).padStart(2, "0")
		}`
		dates.push(iso)
		await recordStat("gpt", { requests: 1 }, iso)
		await recordStat("claude", { requests: 1 }, iso)
	}
	assertEquals(await countPrefix(KV_KEYS.dailyStatsPrefix()), 10)
	assertEquals(await countPrefix(["stats", "model_daily"]), 20)

	const result = await pruneOldStats(3, { now })
	assertEquals(result.cutoff, "2026-06-18")
	assert(result.done, "prune finished within budget")
	// 3 days retained (18th, 19th, 20th) => 7 daily and 14 model records removed.
	assertEquals(result.deletedDaily, 7)
	assertEquals(result.deletedModelDaily, 14)
	assertEquals(await countPrefix(KV_KEYS.dailyStatsPrefix()), 3)
	assertEquals(await countPrefix(["stats", "model_daily"]), 6)

	// The retained days are the newest ones, and their counters are untouched.
	assertEquals(await listDates(KV_KEYS.dailyStatsPrefix(), 2), [
		"2026-06-18",
		"2026-06-19",
		"2026-06-20",
	])
	assertEquals((await getDailyStats("2026-06-20")).counters.requests, 2)
	assertEquals((await getModelStatsForDate("2026-06-18")).length, 2)
	// And the boundary day itself survived (cutoff is inclusive of retention).
	assertEquals((await getDailyStats(dates[2])).counters.requests, 2)
	// One day past the boundary is gone.
	assertEquals((await getDailyStats("2026-06-17")).counters.requests, 0)
	await kv.close()
})

Deno.test("pruneOldStats: respects maxDeletes and is re-entrant until done", async () => {
	const kv = await freshKv()
	const now = new Date(2026, 5, 20)
	for (let i = 0; i < 40; i++) {
		const d = new Date(now)
		d.setDate(now.getDate() - i)
		const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${
			String(d.getDate()).padStart(2, "0")
		}`
		await recordStat("m", { requests: 1 }, iso)
	}
	const before = await countPrefix(["stats"])
	assertEquals(before, 80)

	// A capped pass must delete no more than the budget and report "not done".
	const first = await pruneOldStats(5, { now, maxDeletes: 10 })
	assertEquals(first.deletedDaily + first.deletedModelDaily, 10)
	assertEquals(first.done, false)
	assertEquals(await countPrefix(["stats"]), 70)

	// Re-entrant: calling again resumes and eventually converges.
	let guard = 0
	let done = first.done
	while (!done && guard++ < 20) {
		done = (await pruneOldStats(5, { now, maxDeletes: 10 })).done
	}
	assert(done, "repeated passes converge")
	// 5 days retained, 1 daily + 1 model record each.
	assertEquals(await countPrefix(["stats"]), 10)
	assertEquals(await countPrefix(KV_KEYS.dailyStatsPrefix()), 5)

	// Idempotent: another pass on a pruned store deletes nothing.
	const noop = await pruneOldStats(5, { now, maxDeletes: 10 })
	assertEquals(noop.deletedDaily + noop.deletedModelDaily, 0)
	assert(noop.done)
	await kv.close()
})

Deno.test("pruneOldStats: never touches unrelated key-spaces", async () => {
	const kv = await freshKv()
	const now = new Date(2026, 5, 20)
	await recordStat("m", { requests: 1 }, "2026-01-01")
	await kv.set(KV_KEYS.settings(), { checkinHour: 3 })
	await kv.set(KV_KEYS.channel("c1"), { id: "c1" })
	await kv.set(KV_KEYS.health("c1"), { channelId: "c1" })

	const result = await pruneOldStats(7, { now })
	assertEquals(result.deletedDaily, 1)
	assertEquals(result.deletedModelDaily, 1)
	assertEquals(await countPrefix(["stats"]), 0)
	// Neighboring prefixes are intact.
	assert((await kv.get(KV_KEYS.settings())).value !== null)
	assert((await kv.get(KV_KEYS.channel("c1"))).value !== null)
	assert((await kv.get(KV_KEYS.health("c1"))).value !== null)
	await kv.close()
})

Deno.test("pruneOldStats: rejects a nonsensical retention or budget", async () => {
	const kv = await freshKv()
	await assertRejects(() => pruneOldStats(0), RangeError)
	await assertRejects(() => pruneOldStats(-1), RangeError)
	await assertRejects(() => pruneOldStats(Number.NaN), RangeError)
	await assertRejects(() => pruneOldStats(7, { maxDeletes: 0 }), RangeError)
	await kv.close()
})

Deno.test("pruneOldStats: concurrent passes stay consistent", async () => {
	const kv = await freshKv()
	const now = new Date(2026, 5, 20)
	for (let i = 0; i < 20; i++) {
		const d = new Date(now)
		d.setDate(now.getDate() - i)
		const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${
			String(d.getDate()).padStart(2, "0")
		}`
		await recordStat("m", { requests: 1 }, iso)
	}
	// Two overlapping prunes: deletes are idempotent, so double-deleting a key
	// is harmless and the retained window is still exactly right.
	await Promise.all([
		pruneOldStats(4, { now }),
		pruneOldStats(4, { now }),
	])
	assertEquals(await countPrefix(KV_KEYS.dailyStatsPrefix()), 4)
	assertEquals(await countPrefix(["stats", "model_daily"]), 4)
	await kv.close()
})
