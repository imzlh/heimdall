import { Hono } from "jsr:@hono/hono"
import { adminAuth } from "./auth.ts"
import { createChannelsApp } from "./channels.ts"
import { createStatsApp } from "./stats.ts"
import { createSettingsApp } from "./settings.ts"
import { createPluginsApp } from "./plugins.ts"
import { createLogsApp } from "./logs.ts"
import { createConversationsApp } from "./conversations.ts"
import { createChatApp } from "./chat.ts"

/**
 * Composed admin API, mounted under `/admin`. A single auth gate (see auth.ts)
 * fronts every sub-router so individual handlers never repeat the check.
 *
 * Layout:
 *   /admin/channels       — CRUD + manual re-probe (probe-on-save enforced)
 *   /admin/stats          — read-only counters / time series
 *   /admin/settings       — global settings (secrets redacted)
 *   /admin/plugins        — list plugins; run balance / check-in for a channel
 *   /admin/logs           — recent requests + file log tail
 *   /admin/conversations  — chat conversation CRUD (Deno KV backed)
 *   /admin/chat           — admin chat proxy (/models + /completions)
 */
export function createAdminApp(opts: { adminToken?: string } = {}): Hono {
	const app = new Hono()
	app.use("*", adminAuth(opts.adminToken))

	app.get("/health", (c) => c.json({ ok: true }))
	app.route("/channels", createChannelsApp())
	app.route("/stats", createStatsApp())
	app.route("/settings", createSettingsApp())
	app.route("/plugins", createPluginsApp())
	app.route("/logs", createLogsApp())
	app.route("/conversations", createConversationsApp())
	app.route("/chat", createChatApp())

	return app
}
