import { Hono } from "hono"
import {
	getChannel,
	getChannelEntry,
	getCheckinState,
	recordBalanceFailure,
	recordBalanceSuccess,
} from "../../store/channels.ts"
import { getPlugin, listPlugins, queryChannelBalance } from "../../plugins/registry.ts"
import { runCheckinForChannel } from "../../services/scheduler.ts"
import { log } from "../../util/log.ts"
import type { Channel } from "../../types/channel.ts"
import { maskUrlCredentials } from "./serialize.ts"

function isAbortError(err: unknown): boolean {
	return err instanceof DOMException && err.name === "AbortError" ||
		err instanceof Error && err.name === "AbortError"
}

/** Upper bound for any plugin-derived text that leaves this module. */
const MAX_PLUGIN_ERROR_DETAIL_CHARS = 256

/**
 * Plugin/upstream failures are not client-safe. A plugin error routinely embeds
 * the upstream URL (with credentials in the query), fragments of the provider
 * response body, and has no length bound at all — forwarding `err.message`
 * verbatim turned a provider hiccup into an information-disclosure and
 * response-amplification vector.
 *
 * `sanitizePluginText` is the single chokepoint: configured secrets are replaced,
 * credentials inside any interpolated URL are masked (origin + path survive so
 * the target stays recognizable), whitespace is collapsed, and the result is
 * truncated. It feeds the server log, the admin-visible `lastError` on the
 * balance snapshot, and the check-in `result.message` the UI displays.
 *
 * The 502 response body gets no plugin text at all — only a fixed sentence plus a
 * short `ref` that ties it to the log line.
 */
function sanitizePluginText(value: unknown, channel: Channel): string {
	const raw = value instanceof Error ? value.message : String(value)
	const plugin = getPlugin(channel.pluginId)
	const secrets = [
		channel.apiKey,
		...(plugin?.fields ?? [])
			.filter((field) => field.type === "password")
			.map((field) => channel.pluginExtra?.[field.key]),
	].filter((secret): secret is string => typeof secret === "string" && secret.length > 0)

	let text = raw.replace(/\s+/g, " ").trim()
	for (const secret of secrets) text = text.split(secret).join("[redacted]")
	// Strip credentials out of any URL the plugin interpolated into its message.
	text = text.replace(/\bhttps?:\/\/[^\s"'<>]+/gi, (url) => maskUrlCredentials(url) ?? url)
	if (text.length > MAX_PLUGIN_ERROR_DETAIL_CHARS) {
		text = `${text.slice(0, MAX_PLUGIN_ERROR_DETAIL_CHARS)}…`
	}
	return text
}

function pluginErrorDetail(err: unknown, channel: Channel): string {
	return sanitizePluginText(err, channel) || "plugin reported no detail"
}

/** Short correlation id shared by the response envelope and the log line. */
function newErrorRef(): string {
	return crypto.randomUUID().slice(0, 8)
}

/**
 * Plugin admin surface:
 *   GET  /                      — list available plugins + their field schema
 *   POST /channels/:id/balance  — run the channel plugin's balance query
 *   POST /channels/:id/checkin  — run the channel plugin's check-in
 *
 * Balance/check-in are triggered here (rather than in channels.ts) so plugin
 * concerns stay in one place. Failures answer with a fixed 502 message plus a
 * correlation `ref`; the sanitized cause is only written to the server log.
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
			const ref = newErrorRef()
			const detail = pluginErrorDetail(err, channel)
			log.warn("plugin balance query failed", {
				ref,
				channel: channel.id,
				plugin: channel.pluginId,
				error: detail,
			})
			await recordBalanceFailure(channel, channelEntry.versionstamp!, detail).catch(
				(persistErr) => {
					log.warn("failed to persist balance query error", {
						ref,
						channel: channel.id,
						error: String(persistErr),
					})
				},
			)
			if (isAbortError(err)) {
				return c.json({
					error: { message: "balance query cancelled", type: "plugin_error", ref },
				}, 502)
			}
			return c.json({
				error: {
					message: "balance query failed; see the server log for details",
					type: "plugin_error",
					ref,
				},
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
			// `performCheckin` converts a thrown plugin/upstream error into an
			// unsuccessful *result* (`异常: <err.message>`) rather than rethrowing, so
			// this 200 body — not the 502 below — is where an unbounded upstream
			// message would otherwise reach the admin. Sanitize it on the way out.
			const message = result.message === undefined
				? undefined
				: sanitizePluginText(result.message, channel)
			return c.json({
				result: { ...result, ...(message === undefined ? {} : { message }) },
				lastCheckinAt: checkin?.lastCheckinAt,
			})
		} catch (err) {
			const ref = newErrorRef()
			log.warn("plugin check-in failed", {
				ref,
				channel: channel.id,
				plugin: channel.pluginId,
				error: pluginErrorDetail(err, channel),
			})
			return c.json({
				error: {
					message: "check-in failed; see the server log for details",
					type: "plugin_error",
					ref,
				},
			}, 502)
		}
	})

	return app
}
