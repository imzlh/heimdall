import type { StatsCounters } from "../types/stats.ts"
import { emptyCounters } from "../types/stats.ts"
import { getKv, KV_KEYS } from "./kv.ts"
import { lastNDates, todayISO } from "../util/time.ts"

/**
 * Aggregated request statistics, persisted in Deno KV as plain counter records
 * (one per day, plus one per day+model). Increments use an optimistic atomic
 * read-modify-write so concurrent requests don't lose updates.
 *
 * FIX (legacy bug): today/week stats were mislabeled because buckets were keyed
 * inconsistently. Here every bucket is keyed by an explicit local ISO date and
 * reads return the date alongside the counters, so the UI can't mislabel them.
 */

export interface StatDelta {
	requests?: number
	successes?: number
	failures?: number
	promptTokens?: number
	completionTokens?: number
	totalTokens?: number
}

export interface DatedCounters {
	date: string
	counters: StatsCounters
}

function applyDelta(base: StatsCounters, d: StatDelta): StatsCounters {
	return {
		requests: base.requests + (d.requests ?? 0),
		successes: base.successes + (d.successes ?? 0),
		failures: base.failures + (d.failures ?? 0),
		promptTokens: base.promptTokens + (d.promptTokens ?? 0),
		completionTokens: base.completionTokens + (d.completionTokens ?? 0),
		totalTokens: base.totalTokens + (d.totalTokens ?? 0),
	}
}

async function bumpKey(key: Deno.KvKey, delta: StatDelta): Promise<void> {
	const kv = getKv()
	for (let i = 0; i < 8; i++) {
		const cur = await kv.get<StatsCounters>(key)
		const next = applyDelta(cur.value ?? emptyCounters(), delta)
		const res = await kv.atomic().check(cur).set(key, next).commit()
		if (res.ok) return
	}
	// Best-effort: under extreme contention we drop a single increment rather
	// than spin forever. Stats are advisory, not billing-grade.
}

/** Record a stat delta into both the daily and the per-model daily buckets. */
export async function recordStat(
	model: string,
	delta: StatDelta,
	date: string = todayISO(),
): Promise<void> {
	const tasks = [bumpKey(KV_KEYS.dailyStats(date), delta)]
	if (model) tasks.push(bumpKey(KV_KEYS.modelDailyStats(date, model), delta))
	await Promise.all(tasks)
}

export async function getDailyStats(date: string = todayISO()): Promise<DatedCounters> {
	const res = await getKv().get<StatsCounters>(KV_KEYS.dailyStats(date))
	return { date, counters: res.value ?? emptyCounters() }
}

/** Daily counters for the last `n` days, most recent first. */
export async function getRecentDailyStats(n: number): Promise<DatedCounters[]> {
	const dates = lastNDates(n)
	const kv = getKv()
	const out: DatedCounters[] = []
	for (const date of dates) {
		const res = await kv.get<StatsCounters>(KV_KEYS.dailyStats(date))
		out.push({ date, counters: res.value ?? emptyCounters() })
	}
	return out
}

/** Sum of daily counters across the last `n` days (e.g. n=7 for a week). */
export async function getRangeTotals(n: number): Promise<StatsCounters> {
	const rows = await getRecentDailyStats(n)
	return rows.reduce((acc, r) => applyDelta(acc, r.counters), emptyCounters())
}

/** Per-model counters for a given date. */
export async function getModelStatsForDate(
	date: string = todayISO(),
): Promise<Array<{ model: string; counters: StatsCounters }>> {
	const out: Array<{ model: string; counters: StatsCounters }> = []
	const iter = getKv().list<StatsCounters>({ prefix: KV_KEYS.modelDailyPrefix(date) })
	for await (const entry of iter) {
		const model = String(entry.key[entry.key.length - 1])
		out.push({ model, counters: entry.value })
	}
	out.sort((a, b) => b.counters.requests - a.counters.requests)
	return out
}
