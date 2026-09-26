import { type Context, Hono } from "hono"
import { adminAuth } from "./auth.ts"
import { createChannelsApp } from "./channels.ts"
import { createStatsApp } from "./stats.ts"
import { createSettingsApp } from "./settings.ts"
import { createPluginsApp } from "./plugins.ts"
import { createLogsApp } from "./logs.ts"
import { createMemoryApp } from "./memory.ts"
import { createProxyPoolApp } from "./proxy-pool.ts"
import { checkReadiness } from "../../services/readiness.ts"
import { newId } from "../../util/id.ts"
import { log, summarizeError } from "../../util/log.ts"
import { listProtocolDefinitions } from "../../plugins/protocol/index.ts"

/**
 * Composed admin API, mounted under `/admin`. A single auth gate (see auth.ts)
 * fronts every sub-router so individual handlers never repeat the check.
 *
 * Layout:
 *   /admin/health         — liveness of this process (no dependency reads)
 *   /admin/ready          — readiness incl. channel inventory (authenticated)
 *   /admin/channels       — CRUD + manual re-probe (probe-on-save enforced)
 *   /admin/stats          — read-only counters / time series
 *   /admin/settings       — global settings (secrets redacted)
 *   /admin/plugins        — list plugins/protocols; run balance / check-in for a channel
 *   /admin/logs           — recent requests + file log tail
 *
 * Every response — including failures — uses one envelope:
 *   { error: { message, type, ...detail } }
 * so the UI has exactly one shape to parse. `type` is a stable machine token;
 * `message` is written for an admin who must decide what to do next.
 *
 * Chat product routes live under /api/chat and use the SQLite chat store.
 */

/** A Hono HTTPException already carries its own response; don't rewrite it. */
function carriesResponse(err: unknown): err is { getResponse: () => Response } {
	return typeof err === "object" && err !== null &&
		typeof (err as { getResponse?: unknown }).getResponse === "function"
}

/**
 * Terminal handler for anything a route did not model. An unmodelled throw is a
 * gateway bug, so it must not be echoed: raw messages here have carried KV
 * paths, SMTP credentials, and upstream auth headers. The caller gets a
 * correlation id; the detail (with stack) goes to the log under that id.
 */
function internalError(c: Context, err: unknown) {
	if (carriesResponse(err)) return err.getResponse()
	const errorId = newId("err")
	log.error("unhandled admin API error", {
		errorId,
		method: c.req.method,
		// Route path only. The raw URL can carry query-string credentials.
		path: new URL(c.req.url).pathname,
		error: summarizeError(err),
	})
	return c.json({
		error: {
			message: "internal error; check the server log for the referenced error id",
			type: "internal_error",
			errorId,
		},
	}, 500)
}

export function createAdminApp(opts: { adminToken?: string } = {}): Hono {
	const app = new Hono()

	// Runs even when this router is mounted with `route()`, where a parent app's
	// own handler would otherwise own the error. Registered before auth so an
	// auth-layer throw is contained too.
	app.use("*", async (c, next) => {
		try {
			await next()
		} catch (err) {
			return internalError(c, err)
		}
	})
	app.use("*", adminAuth(opts.adminToken))

	// Liveness: this process answers. Deliberately reads no dependency, so it
	// stays meaningful when KV is down (use /ready for dependency health).
	app.get("/health", (c) => c.json({ ok: true, ts: Date.now() }))

	// Readiness with inventory. The public /ready is intentionally coarse; this
	// authenticated variant may report how many channels exist and are enabled.
	app.get("/ready", async (c) => {
		const result = await checkReadiness({ includeInventory: true })
		return c.json(result.body, result.httpStatus)
	})

	app.route("/channels", createChannelsApp())
	app.route("/stats", createStatsApp())
	app.route("/settings", createSettingsApp())
	app.route("/proxy-pool", createProxyPoolApp())
	app.route("/plugins", createPluginsApp())
	app.get("/protocols", (c) =>
		c.json({
			protocols: listProtocolDefinitions().map((protocol) => ({
				key: protocol.key,
				id: protocol.id,
				compatKey: protocol.compatKey ?? protocol.key,
				ownerPluginId: protocol.ownerPluginId,
				name: protocol.name,
				protocol: protocol.protocol,
				baseUrlLabel: protocol.baseUrlLabel ?? "Base URL",
				baseUrlPlaceholder: protocol.baseUrlPlaceholder ?? "",
			})),
		}))
	app.route("/logs", createLogsApp())
	app.route("/memory", createMemoryApp())

	// Unknown admin path. A sub-app `notFound` handler is ignored once the router
	// is mounted via `route()`, so this is a real catch-all route instead — it
	// keeps a typo'd endpoint from falling through to the framework's bare
	// "404 Not Found" text body. The echoed path is length-bounded so a long
	// request line cannot be reflected back verbatim.
	app.all("*", (c) => {
		const path = new URL(c.req.url).pathname
		const shown = path.length > 128 ? `${path.slice(0, 128)}…` : path
		return c.json({
			error: {
				message: `unknown admin endpoint: ${c.req.method} ${shown}`,
				type: "not_found",
			},
		}, 404)
	})

	// Standalone use (and any throw that escapes the middleware above).
	app.onError((err, c) => internalError(c, err))

	return app
}
