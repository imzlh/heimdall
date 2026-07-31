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
 *
 * FIX: the daily and per-model buckets are now written by ONE atomic
 * transaction, so `daily.requests === sum(model.requests)` always holds. They
 * used to be two independent CAS loops running concurrently, which let a single
 * increment land in one bucket but not the other (contention drop, or a crash
 * between the two commits) and permanently skewed the totals.
 *
 * FIX: buckets are no longer immortal. `pruneOldStats` reclaims day partitions
 * outside the retention window; without it `stats/daily/*` and
 * `stats/model_daily/*` grow without bound (one record per day, per model).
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

/**
 * Retry budget for the counter CAS loop. The merged transaction checks two
 * records instead of one, so it is a slightly wider target for a concurrent
 * writer; the budget is doubled from the original 8 to compensate.
 */
const MAX_STAT_ATTEMPTS = 16

/** Records deleted per atomic commit, well under the KV mutation cap. */
const PRUNE_COMMIT_SIZE = 64

/** Default per-call ceiling on deletions, so one prune pass stays short. */
const DEFAULT_PRUNE_BUDGET = 1_000

/**
 * Root prefixes of the two stat partitions. `KV_KEYS` only exposes
 * date-qualified helpers, so the roots are derived from them (rather than
 * duplicated as literals) to stay in sync if the key-space moves.
 */
const DAILY_ROOT: Deno.KvKey = KV_KEYS.dailyStatsPrefix()
const MODEL_DAILY_ROOT: Deno.KvKey = KV_KEYS.modelDailyPrefix("").slice(0, 2)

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

/**
 * Record a stat delta into the daily and the per-model daily buckets as a
 * single all-or-nothing transaction. Deno KV atomics accept several checks and
 * several mutations, so both counters share one commit: either both advance or
 * neither does, and the day total can never disagree with the sum of its models.
 */
export async function recordStat(
	model: string,
	delta: StatDelta,
	date: string = todayISO(),
): Promise<void> {
	const kv = getKv()
	const dailyKey = KV_KEYS.dailyStats(date)
	const modelKey = model ? KV_KEYS.modelDailyStats(date, model) : null
	for (let attempt = 0; attempt < MAX_STAT_ATTEMPTS; attempt++) {
		const [dailyEntry, modelEntry] = await Promise.all([
			kv.get<StatsCounters>(dailyKey),
			modelKey ? kv.get<StatsCounters>(modelKey) : Promise.resolve(null),
		])
		let atomic = kv.atomic()
			.check(dailyEntry)
			.set(dailyKey, applyDelta(dailyEntry.value ?? emptyCounters(), delta))
		if (modelKey && modelEntry) {
			atomic = atomic
				.check(modelEntry)
				.set(modelKey, applyDelta(modelEntry.value ?? emptyCounters(), delta))
		}
		if ((await atomic.commit()).ok) return
	}
	// Best-effort: under extreme contention we drop a single increment rather
	// than spin forever. Stats are advisory, not billing-grade. Dropping is now
	// symmetric (both buckets or neither), so totals stay internally consistent.
	console.warn(
		`stats: dropped increment for date=${date} model=${model || "-"} after ` +
			`${MAX_STAT_ATTEMPTS} retries`,
	)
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

// ---------------------------------------------------------------------------
// Retention
// ---------------------------------------------------------------------------

export interface PruneStatsOptions {
	/**
	 * Maximum records removed by this call, shared across both partitions.
	 * Keeps a single pass bounded; call again while `done` is false.
	 */
	maxDeletes?: number
	/** Injectable clock for deterministic tests. */
	now?: Date
}

export interface PruneStatsResult {
	/** Retention boundary (ISO date). Buckets strictly older were removed. */
	cutoff: string
	deletedDaily: number
	deletedModelDaily: number
	/** True when no prunable record remained within the budget. */
	done: boolean
}

/**
 * Oldest date kept for `retentionDays`. `retentionDays = n` keeps exactly the
 * window that `getRecentDailyStats(n)` / `getRangeTotals(n)` can read, so
 * pruning never removes a bucket the dashboards still display.
 */
export function statsRetentionCutoff(retentionDays: number, from: Date = new Date()): string {
	const d = new Date(from)
	d.setDate(from.getDate() - (retentionDays - 1))
	return todayISO(d)
}

/**
 * Delete every record in `[prefix, end)`, at most `budget` of them.
 *
 * Bounded: the scan is upper-bounded by `end` (the retention boundary) so it
 * never walks the live window, and `limit` caps each pass. Re-entrant: deletes
 * are idempotent and the next call simply re-scans from the start of the range,
 * so a partial pass, a lost CAS, or two concurrent prunes all converge.
 */
async function pruneRange(
	kv: Deno.Kv,
	prefix: Deno.KvKey,
	end: Deno.KvKey,
	budget: number,
): Promise<{ deleted: number; done: boolean }> {
	let deleted = 0
	while (deleted < budget) {
		const limit = Math.min(PRUNE_COMMIT_SIZE, budget - deleted)
		const keys: Deno.KvKey[] = []
		for await (const entry of kv.list({ prefix, end }, { limit })) keys.push(entry.key)
		if (keys.length === 0) return { deleted, done: true }
		let atomic = kv.atomic()
		for (const key of keys) atomic = atomic.delete(key)
		// Deletes carry no checks: they are idempotent and must not lose a race
		// against a concurrent increment for a date that is already expired.
		if (!(await atomic.commit()).ok) return { deleted, done: false }
		deleted += keys.length
		// A short page means the range drained.
		if (keys.length < limit) return { deleted, done: true }
	}
	return { deleted, done: false }
}

/**
 * Reclaim daily and per-model daily buckets older than the retention window.
 *
 * Safe to call concurrently and safe to call repeatedly; deletion is batched
 * (`PRUNE_COMMIT_SIZE` per commit) so no single transaction is long-lived, and
 * the total is capped by `maxDeletes` so one pass cannot monopolize KV. When
 * `done` is false there is more to reclaim — call again.
 *
 * NOT WIRED UP YET: nothing schedules this. `src/services/scheduler.ts` has to
 * invoke it (e.g. once per day, looping while `!done`) for retention to take
 * effect.
 */
export async function pruneOldStats(
	retentionDays: number,
	options: PruneStatsOptions = {},
): Promise<PruneStatsResult> {
	if (!Number.isFinite(retentionDays) || retentionDays < 1) {
		throw new RangeError("stats retention must be at least 1 day")
	}
	const budget = options.maxDeletes ?? DEFAULT_PRUNE_BUDGET
	if (!Number.isFinite(budget) || budget < 1) {
		throw new RangeError("stats prune budget must be at least 1 record")
	}
	const kv = getKv()
	const cutoff = statsRetentionCutoff(Math.floor(retentionDays), options.now ?? new Date())
	const daily = await pruneRange(kv, DAILY_ROOT, [...DAILY_ROOT, cutoff], budget)
	const remaining = budget - daily.deleted
	const model = remaining > 0
		? await pruneRange(kv, MODEL_DAILY_ROOT, [...MODEL_DAILY_ROOT, cutoff], remaining)
		: { deleted: 0, done: false }
	return {
		cutoff,
		deletedDaily: daily.deleted,
		deletedModelDaily: model.deleted,
		done: daily.done && model.done,
	}
}
