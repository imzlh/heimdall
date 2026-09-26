import type { StatsCounters } from "../types/stats.ts"
import { emptyCounters } from "../types/stats.ts"
import { getKv, KV_KEYS } from "./kv.ts"
import { lastNDates, todayISO } from "../util/time.ts"
import { log } from "../util/log.ts"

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
 * Retry budget for the counter CAS loop.
 *
 * Increments are coalesced per date before committing, so only one writer per
 * date is ever in flight from this process and a lost race is close to
 * impossible. The budget therefore only has to absorb a genuinely external
 * writer (another process against the same KV), not in-process contention.
 */
const MAX_STAT_ATTEMPTS = 16

/**
 * Distinct models one batch may carry.
 *
 * `commitBatch` issues one CAS check per model plus one for the day bucket, and
 * Deno KV rejects an atomic operation above 100 checks. That rejection is thrown
 * BY `commit()` rather than returned as a failed commit, so it escapes the retry
 * loop and discards the whole merged batch — silently losing every increment in
 * it, daily and per-model together.
 *
 * Chunking the commit would avoid the throw but give up the property the whole
 * design exists for: the day bucket and its per-model buckets move in one
 * transaction, so the daily total can never disagree with the sum of its models.
 * Bounding the batch keeps that intact, and the drain loop already commits
 * batches back to back, so a burst spanning more models than this simply costs
 * one more commit.
 */
const MAX_MODELS_PER_BATCH = 99

/**
 * Pending increments for one date, waiting to be folded into a single commit.
 *
 * Concurrent requests used to race each other with independent
 * read-modify-write CAS loops on the same two keys. Each writer had to win a CAS
 * to make progress, so N simultaneous requests produced N competing commits and
 * the losers burned their retry budget. Once exhausted, the increment was
 * *discarded*: at 100 concurrent requests only 16 of them — exactly
 * MAX_STAT_ATTEMPTS — ever landed, silently under-reporting requests and tokens
 * by 84%. Token counts feed the usage figures an operator reads to reason about
 * cost, so the loss was not harmless.
 *
 * Buffering collapses that contention: everything that arrives while a commit is
 * in flight merges into the next batch, so a burst of any size costs about two
 * commits instead of N racing ones.
 */
interface PendingBatch {
	/** Merged delta for the day bucket. */
	daily: StatDelta
	/** Merged delta per model, for the day+model buckets. */
	models: Map<string, StatDelta>
	/** Settles once this batch has been committed (or has definitively failed). */
	settled: Promise<void>
	resolve: () => void
	reject: (err: unknown) => void
}

/** Batches accumulating per date, keyed by ISO date. */
const pendingBatches = new Map<string, PendingBatch>()
/** Drain loop per date, so exactly one writer per date is in flight. */
const draining = new Map<string, Promise<void>>()

function mergeInto(target: StatDelta, add: StatDelta): void {
	target.requests = (target.requests ?? 0) + (add.requests ?? 0)
	target.successes = (target.successes ?? 0) + (add.successes ?? 0)
	target.failures = (target.failures ?? 0) + (add.failures ?? 0)
	target.promptTokens = (target.promptTokens ?? 0) + (add.promptTokens ?? 0)
	target.completionTokens = (target.completionTokens ?? 0) + (add.completionTokens ?? 0)
	target.totalTokens = (target.totalTokens ?? 0) + (add.totalTokens ?? 0)
}

function batchFor(date: string): PendingBatch {
	const existing = pendingBatches.get(date)
	if (existing) return existing
	let resolve!: () => void
	let reject!: (err: unknown) => void
	const settled = new Promise<void>((res, rej) => {
		resolve = res
		reject = rej
	})
	const batch: PendingBatch = { daily: {}, models: new Map(), settled, resolve, reject }
	pendingBatches.set(date, batch)
	return batch
}

/** Commit one merged batch. Returns false when the CAS budget is exhausted. */
async function commitBatch(date: string, batch: PendingBatch): Promise<boolean> {
	const kv = getKv()
	const dailyKey = KV_KEYS.dailyStats(date)
	const modelEntries = [...batch.models.entries()].filter(([model]) => model)
	for (let attempt = 0; attempt < MAX_STAT_ATTEMPTS; attempt++) {
		const [dailyEntry, ...modelReads] = await Promise.all([
			kv.get<StatsCounters>(dailyKey),
			...modelEntries.map(([model]) =>
				kv.get<StatsCounters>(KV_KEYS.modelDailyStats(date, model))
			),
		])
		let atomic = kv.atomic()
			.check(dailyEntry)
			.set(dailyKey, applyDelta(dailyEntry.value ?? emptyCounters(), batch.daily))
		modelEntries.forEach(([model, delta], i) => {
			const entry = modelReads[i]
			atomic = atomic
				.check(entry)
				.set(
					KV_KEYS.modelDailyStats(date, model),
					applyDelta(entry.value ?? emptyCounters(), delta),
				)
		})
		if ((await atomic.commit()).ok) return true
	}
	return false
}

/**
 * Drain batches for `date` until none remain. Runs as a single writer, so
 * increments arriving mid-commit accumulate into the following batch rather than
 * competing with it.
 */
function startDraining(date: string): Promise<void> {
	const existing = draining.get(date)
	if (existing) return existing
	const loop = (async () => {
		try {
			while (true) {
				const batch = pendingBatches.get(date)
				if (!batch) return
				// Detach before committing: anything that arrives from here on belongs
				// to the next batch, and must not be lost by this one's commit.
				pendingBatches.delete(date)
				try {
					if (await commitBatch(date, batch)) batch.resolve()
					else {
						const models = [...batch.models.keys()].join(",") || "-"
						console.warn(
							`stats: dropped merged increment for date=${date} models=${models} after ` +
								`${MAX_STAT_ATTEMPTS} retries`,
						)
						batch.resolve()
					}
				} catch (err) {
					batch.reject(err)
				}
			}
		} finally {
			draining.delete(date)
			// A batch may have arrived between the emptiness check and cleanup.
			if (pendingBatches.has(date)) startDraining(date)
		}
	})()
	draining.set(date, loop)
	return loop
}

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
 * Record a stat delta into the daily and the per-model daily buckets.
 *
 * Increments for the same date are merged and written by a single writer, so a
 * burst of concurrent requests costs about two commits rather than one per
 * request. Both buckets still move in one all-or-nothing transaction, so a day
 * total can never disagree with the sum of its models.
 *
 * The returned promise settles once the delta has been committed, so callers
 * that need to observe their own write can await it.
 */
export async function recordStat(
	model: string,
	delta: StatDelta,
	date: string = todayISO(),
): Promise<void> {
	// A model this batch has no room for waits for the batch to commit and joins
	// the next one. Draining is started first so the wait cannot deadlock on a
	// batch nobody is committing, and the loop re-reads because several callers
	// can be released together.
	while (model) {
		const batch = batchFor(date)
		if (batch.models.has(model) || batch.models.size < MAX_MODELS_PER_BATCH) break
		const settled = batch.settled
		startDraining(date)
		await settled.catch(() => {})
	}
	const batch = batchFor(date)
	mergeInto(batch.daily, delta)
	if (model) {
		const existing = batch.models.get(model)
		if (existing) mergeInto(existing, delta)
		else {
			const fresh: StatDelta = {}
			mergeInto(fresh, delta)
			batch.models.set(model, fresh)
		}
	}
	const settled = batch.settled
	startDraining(date)
	await settled
}

/**
 * Flush buffered stat increments. Tests that assert on totals need the buffer
 * empty before reading, and shutdown should not leave counted work unwritten.
 */
export async function drainPendingStats(): Promise<void> {
	while (pendingBatches.size > 0 || draining.size > 0) {
		await Promise.allSettled([...draining.values()])
		for (const date of [...pendingBatches.keys()]) await startDraining(date)
	}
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

/**
 * Ceiling on per-model rows a single date read will materialize.
 *
 * Cardinality here is bounded by what an operator configured, so this is not the
 * primary defence — it is the backstop for the day that assumption stops holding.
 * The read materializes and sorts every row, so an unbounded prefix turns one
 * dashboard poll into a multi-megabyte response and a sort over it. Far above any
 * plausible configured-model count, so reaching it means something is wrong
 * rather than that an operator has been busy.
 */
export const MAX_MODEL_STAT_ROWS = 5_000

/** Per-model counters for a given date. */
export async function getModelStatsForDate(
	date: string = todayISO(),
): Promise<Array<{ model: string; counters: StatsCounters }>> {
	const out: Array<{ model: string; counters: StatsCounters }> = []
	let truncated = false
	const iter = getKv().list<StatsCounters>({ prefix: KV_KEYS.modelDailyPrefix(date) })
	for await (const entry of iter) {
		if (out.length >= MAX_MODEL_STAT_ROWS) {
			truncated = true
			break
		}
		const model = String(entry.key[entry.key.length - 1])
		out.push({ model, counters: entry.value })
	}
	if (truncated) {
		// Worth an operator's attention: the per-model breakdown is now incomplete,
		// and the cause is upstream of this read.
		log.warn("per-model stats truncated: more distinct models than the read ceiling", {
			date,
			ceiling: MAX_MODEL_STAT_ROWS,
		})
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
 * `runMaintenance` drives it on the maintenance timer, looping while `!done` up
 * to its own per-pass round cap, so a large backlog drains across several passes
 * rather than holding KV for one long one.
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
