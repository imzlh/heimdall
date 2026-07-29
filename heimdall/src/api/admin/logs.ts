import { Hono } from "jsr:@hono/hono"
import { clearLogs, listRecentRequests, tailLog } from "../../services/logger.ts"

/**
 * Read-only log surface for the admin UI:
 *   GET    /requests?limit  — recent request ring buffer (newest first)
 *   GET    /file?lines      — tail of the structured file log
 *   DELETE /                — truncate file log + clear the ring buffer
 */
export function createLogsApp(): Hono {
	const app = new Hono()

	app.get("/requests", (c) => {
		const raw = Number(c.req.query("limit"))
		const limit = Number.isInteger(raw) && raw > 0 ? Math.min(raw, 200) : 100
		return c.json({ requests: listRecentRequests(limit) })
	})

	app.get("/file", async (c) => {
		const raw = Number(c.req.query("lines"))
		const lines = Number.isInteger(raw) && raw > 0 ? Math.min(raw, 1000) : 200
		const entries = await tailLog(lines)
		return c.json({ lines: entries.length, entries })
	})

	app.delete("/", async (c) => {
		await clearLogs()
		return c.json({ ok: true })
	})

	return app
}
