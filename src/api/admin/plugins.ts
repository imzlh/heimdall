import { Hono } from "hono"
import {
	getChannel,
	getChannelEntry,
	getCheckinState,
	recordBalanceFailure,
	recordBalanceSuccess,
} from "../../store/channels.ts"
import { listPlugins, queryChannelBalance } from "../../plugins/registry.ts"
import { runCheckinForChannel } from "../../services/scheduler.ts"
import { log } from "../../util/log.ts"

function isAbortError(err: unknown): boolean {
	return err instanceof DOMException && err.name === "AbortError" ||
		err instanceof Error && err.name === "AbortError"
}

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
		const channelEntry = await getChannelEntry(c.req.param("id"))
		const channel = channelEntry.value
		if (!channel) return c.json({ error: { message: "channel not found", type: "not_found" } }, 404)
		if (!channel.pluginId) {
			return c.json(
				{ error: { message: "channel has no plugin", type: "invalid_request_error" } },
				400,
			)
		}
		try {
			const balance = await queryChannelBalance(channel, { signal: c.req.raw.signal })
			if (balance === null) {
				return c.json({
					error: {
						message: "plugin does not support balance queries",
						type: "invalid_request_error",
					},
				}, 400)
			}
			const snapshot = await recordBalanceSuccess(
				channel,
				channelEntry.versionstamp!,
				balance,
			).catch((err) => {
				log.warn("failed to persist balance snapshot", { channel: channel.id, error: String(err) })
				return null
			})
			return c.json({ balance, snapshot })
		} catch (err) {
			// A disconnected admin caller must not expose its abort reason (which may
			// contain request metadata or credentials) in the plugin error envelope.
			if (c.req.raw.signal.aborted) {
				return c.json({
					error: { message: "balance request cancelled", type: "cancelled" },
				}, 502)
			}
			const message = String(err instanceof Error ? err.message : err)
			await recordBalanceFailure(channel, channelEntry.versionstamp!, message).catch(
				(persistErr) => {
					log.warn("failed to persist balance query error", {
						channel: channel.id,
						error: String(persistErr),
					})
				},
			)
			if (isAbortError(err)) {
				return c.json({
					error: { message: "balance query cancelled", type: "plugin_error" },
				}, 502)
			}
			return c.json({
				error: { message, type: "plugin_error" },
			}, 502)
		}
	})

	app.post("/channels/:id/checkin", async (c) => {
		const channel = await getChannel(c.req.param("id"))
		if (!channel) return c.json({ error: { message: "channel not found", type: "not_found" } }, 404)
		if (!channel.pluginId) {
			return c.json(
				{ error: { message: "channel has no plugin", type: "invalid_request_error" } },
				400,
			)
		}
		try {
			const result = await runCheckinForChannel(channel.id)
			const checkin = result.success ? await getCheckinState(channel.id) : null
			return c.json({ result, lastCheckinAt: checkin?.lastCheckinAt })
		} catch (err) {
			return c.json({
				error: { message: String(err instanceof Error ? err.message : err), type: "plugin_error" },
			}, 502)
		}
	})

	return app
}
