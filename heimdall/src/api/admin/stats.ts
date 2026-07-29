import { Hono } from "jsr:@hono/hono"
import {
	getDailyStats,
	getModelStatsForDate,
	getRangeTotals,
	getRecentDailyStats,
} from "../../store/stats.ts"
import { todayISO } from "../../util/time.ts"

/**
 * Read-only stats endpoints backed by the KV counter store. Every bucket is
 * labeled with its explicit ISO date (see store/stats.ts) so the UI cannot
 * mislabel "today" vs "this week" — the legacy bug we fixed.
 */

export function createStatsApp(): Hono {
	const app = new Hono()

	// Overview: today's totals, trailing-7-day totals, and today's per-model split.
	app.get("/", async (c) => {
		const [today, week, models] = await Promise.all([
			getDailyStats(),
			getRangeTotals(7),
			getModelStatsForDate(),
		])
		return c.json({ today, week, models })
	})

	// Daily time series for charts. ?days=N (default 7, capped at 90).
	app.get("/range", async (c) => {
		const raw = Number(c.req.query("days"))
		const days = Number.isInteger(raw) && raw > 0 ? Math.min(raw, 90) : 7
		const series = await getRecentDailyStats(days)
		return c.json({ days, series })
	})

	// Per-model breakdown for a specific date (?date=YYYY-MM-DD, default today).
	app.get("/models", async (c) => {
		const date = c.req.query("date") || todayISO()
		const models = await getModelStatsForDate(date)
		return c.json({ date, models })
	})

	return app
}
