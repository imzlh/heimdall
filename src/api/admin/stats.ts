import { type Context, Hono } from "hono"
import {
	getDailyStats,
	getModelStatsForDate,
	getRangeTotals,
	getRecentDailyStats,
} from "../../store/stats.ts"
import { todayISO } from "../../util/time.ts"
import { log, summarizeError } from "../../util/log.ts"

/**
 * Read-only stats endpoints backed by the KV counter store. Every bucket is
 * labeled with its explicit ISO date (see store/stats.ts) so the UI cannot
 * mislabel "today" vs "this week" — the legacy bug we fixed.
 *
 * Query parameters are validated strictly and rejected with 400. Silently
 * coercing a bad `date` or clamping an out-of-range `days` makes the response
 * look authoritative while answering a different question than the one asked —
 * the worst possible failure mode for a metrics surface.
 */

const MAX_RANGE_DAYS = 90
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
/** Guard against KV scans for dates that cannot hold data. */
const MIN_DATE = "2020-01-01"

interface ParamError {
	param: string
	message: string
}

/**
 * Reject anything that is not a real calendar date in `YYYY-MM-DD`. A shape
 * check alone accepts `2024-02-31`, which reads back as an empty bucket and
 * looks like "no traffic" rather than a client bug.
 */
function parseDate(raw: string | undefined): { date: string } | { error: ParamError } {
	if (raw === undefined || raw === "") return { date: todayISO() }
	if (!DATE_RE.test(raw)) {
		return { error: { param: "date", message: "date must be formatted as YYYY-MM-DD" } }
	}
	const parsed = new Date(`${raw}T00:00:00Z`)
	if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== raw) {
		return { error: { param: "date", message: `date is not a valid calendar date: ${raw}` } }
	}
	// Local-time buckets (see util/time.ts) mean "today" is the newest bucket
	// that can exist; a future date is always a caller mistake.
	if (raw > todayISO()) {
		return { error: { param: "date", message: "date must not be in the future" } }
	}
	if (raw < MIN_DATE) {
		return { error: { param: "date", message: `date must not be earlier than ${MIN_DATE}` } }
	}
	return { date: raw }
}

function parseDays(raw: string | undefined): { days: number } | { error: ParamError } {
	if (raw === undefined || raw === "") return { days: 7 }
	// Number("") is 0 and Number(" 7 ") is 7; require exact integer digits so
	// `days=7.5` and `days=abc` are both refused rather than rounded.
	if (!/^\d+$/.test(raw)) {
		return {
			error: {
				param: "days",
				message: `days must be an integer between 1 and ${MAX_RANGE_DAYS}`,
			},
		}
	}
	const days = Number(raw)
	if (!Number.isInteger(days) || days < 1 || days > MAX_RANGE_DAYS) {
		return {
			error: {
				param: "days",
				message: `days must be an integer between 1 and ${MAX_RANGE_DAYS}`,
			},
		}
	}
	return { days }
}

/**
 * The counter store is a hard dependency of this surface. Surface its outage as
 * 503 (retry later) instead of a bare 500, and keep the driver's message — which
 * can contain a database path — in the log only.
 */
async function readStore<T>(operation: string, read: () => Promise<T>): Promise<
	{ value: T } | { unavailable: true }
> {
	try {
		return { value: await read() }
	} catch (err) {
		log.error("stats store read failed", { operation, error: summarizeError(err) })
		return { unavailable: true }
	}
}

function badRequest(c: Context, error: ParamError) {
	return c.json({
		error: { message: error.message, type: "invalid_request_error", param: error.param },
	}, 400)
}

function storeUnavailable(c: Context) {
	return c.json({
		error: {
			message: "statistics store is unavailable; retry shortly",
			type: "service_unavailable",
		},
	}, 503)
}

export function createStatsApp(): Hono {
	const app = new Hono()

	// Overview: today's totals, trailing-7-day totals, and today's per-model split.
	app.get("/", async (c) => {
		// Resolve the date once. Letting each store call default independently can
		// straddle local midnight and return a mismatched today/models pair.
		const date = todayISO()
		const result = await readStore("overview", () =>
			Promise.all([
				getDailyStats(date),
				getRangeTotals(7),
				getModelStatsForDate(date),
			]))
		if ("unavailable" in result) return storeUnavailable(c)
		const [today, week, models] = result.value
		return c.json({ date, today, week, models })
	})

	// Daily time series for charts. ?days=N (default 7, max 90).
	app.get("/range", async (c) => {
		const parsed = parseDays(c.req.query("days"))
		if ("error" in parsed) return badRequest(c, parsed.error)
		const result = await readStore("range", () => getRecentDailyStats(parsed.days))
		if ("unavailable" in result) return storeUnavailable(c)
		return c.json({ days: parsed.days, series: result.value })
	})

	// Per-model breakdown for a specific date (?date=YYYY-MM-DD, default today).
	app.get("/models", async (c) => {
		const parsed = parseDate(c.req.query("date"))
		if ("error" in parsed) return badRequest(c, parsed.error)
		const result = await readStore("models", () => getModelStatsForDate(parsed.date))
		if ("unavailable" in result) return storeUnavailable(c)
		return c.json({ date: parsed.date, models: result.value })
	})

	return app
}
