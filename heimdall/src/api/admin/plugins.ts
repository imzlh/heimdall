import { Hono } from "jsr:@hono/hono"
import { getChannel } from "../../store/channels.ts"
import { listPlugins, queryChannelBalance, runChannelCheckin } from "../../plugins/registry.ts"

/**
 * Plugin admin surface:
 *   GET  /                      — list available plugins + their field schema
 *   POST /channels/:id/balance  — run the channel plugin's balance query
 *   POST /channels/:id/checkin  — run the channel plugin's check-in
 *
 * Balance/check-in are triggered here (rather than in channels.ts) so plugin
 * concerns stay in one place. They surface the plugin error verbatim with a 502
 * so the UI can show why a provider query failed.
 */
export function createPluginsApp(): Hono {
	const app = new Hono()

	app.get("/", (c) => c.json({ plugins: listPlugins() }))

	app.post("/channels/:id/balance", async (c) => {
		const channel = await getChannel(c.req.param("id"))
		if (!channel) return c.json({ error: { message: "channel not found", type: "not_found" } }, 404)
		if (!channel.pluginId) return c.json({ error: { message: "channel has no plugin", type: "invalid_request_error" } }, 400)
		try {
			const balance = await queryChannelBalance(channel)
			if (balance === null) {
				return c.json({ error: { message: "plugin does not support balance queries", type: "invalid_request_error" } }, 400)
			}
			return c.json({ balance })
		} catch (err) {
			return c.json({ error: { message: String(err instanceof Error ? err.message : err), type: "plugin_error" } }, 502)
		}
	})

	app.post("/channels/:id/checkin", async (c) => {
		const channel = await getChannel(c.req.param("id"))
		if (!channel) return c.json({ error: { message: "channel not found", type: "not_found" } }, 404)
		if (!channel.pluginId) return c.json({ error: { message: "channel has no plugin", type: "invalid_request_error" } }, 400)
		try {
			const result = await runChannelCheckin(channel)
			if (result === null) {
				return c.json({ error: { message: "plugin does not support check-in", type: "invalid_request_error" } }, 400)
			}
			return c.json({ result })
		} catch (err) {
			return c.json({ error: { message: String(err instanceof Error ? err.message : err), type: "plugin_error" } }, 502)
		}
	})

	return app
}
