import { type Context, Hono } from "hono"
import { clearLogs, listRecentRequests, tailLog } from "../../services/logger.ts"
import { log, summarizeError } from "../../util/log.ts"

/**
 * Read-only log surface for the admin UI:
 *   GET    /requests?limit  — recent request ring buffer (newest first)
 *   GET    /file?lines      — tail of the structured file log
 *   DELETE /                — truncate file log + clear the ring buffer
 *
 * Pagination parameters are validated strictly (400 on bad input) rather than
 * coerced: an operator who asks for `limit=abc` and silently receives the
 * default has no way to tell that their query was ignored.
 *
 * The file log lives on disk, so every handler that touches it can fail with an
 * I/O error whose message embeds the log path. Those are mapped to a controlled
 * 503 and the detail is kept in the application log.
 */

const MAX_REQUEST_LIMIT = 200
const MAX_FILE_LINES = 1_000

interface ParamError {
	param: string
	message: string
}

function parseBoundedInt(
	raw: string | undefined,
	param: string,
	fallback: number,
	max: number,
): { value: number } | { error: ParamError } {
	if (raw === undefined || raw === "") return { value: fallback }
	const message = `${param} must be an integer between 1 and ${max}`
	// Digits only: rejects "12.5", "1e3", " 12", "abc", and negative values,
	// all of which Number() would otherwise accept or silently coerce.
	if (!/^\d+$/.test(raw)) return { error: { param, message } }
	const value = Number(raw)
	if (!Number.isInteger(value) || value < 1 || value > max) return { error: { param, message } }
	return { value }
}

function badRequest(c: Context, error: ParamError) {
	return c.json({
		error: { message: error.message, type: "invalid_request_error", param: error.param },
	}, 400)
}

function logStoreUnavailable(c: Context, action: string) {
	return c.json({
		error: {
			message: `log storage is unavailable; could not ${action}`,
			type: "service_unavailable",
		},
	}, 503)
}

export function createLogsApp(): Hono {
	const app = new Hono()

	app.get("/requests", (c) => {
		const parsed = parseBoundedInt(c.req.query("limit"), "limit", 100, MAX_REQUEST_LIMIT)
		if ("error" in parsed) return badRequest(c, parsed.error)
		const requests = listRecentRequests(parsed.value)
		return c.json({ limit: parsed.value, count: requests.length, requests })
	})

	app.get("/file", async (c) => {
		const parsed = parseBoundedInt(c.req.query("lines"), "lines", 200, MAX_FILE_LINES)
		if ("error" in parsed) return badRequest(c, parsed.error)
		try {
			const entries = await tailLog(parsed.value)
			return c.json({ requested: parsed.value, lines: entries.length, entries })
		} catch (err) {
			log.error("failed to read the file log", { error: summarizeError(err) })
			return logStoreUnavailable(c, "read the log file")
		}
	})

	app.delete("/", async (c) => {
		try {
			await clearLogs()
		} catch (err) {
			log.error("failed to clear the file log", { error: summarizeError(err) })
			return logStoreUnavailable(c, "clear the log file")
		}
		log.info("logs cleared by an admin request")
		return c.json({ ok: true })
	})

	return app
}
