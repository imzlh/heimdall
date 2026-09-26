import { Hono } from "hono"
import {
	getChannel,
	getChannelEntry,
	getCheckinState,
	recordBalanceFailure,
	recordBalanceSuccess,
} from "../../store/channels.ts"
import {
	getPlugin,
	listPlugins,
	queryChannelBalance,
	registerDynamicPlugin,
	unregisterDynamicPlugin,
} from "../../plugins/registry.ts"
import { getBusinessCapability, listBusinessCapabilities } from "../../plugins/business/index.ts"
import { PluginLifecycleManager } from "../../plugins/lifecycle.ts"
import { runCheckinForChannel } from "../../services/scheduler.ts"
import { log } from "../../util/log.ts"
import type { Channel } from "../../types/channel.ts"
import { maskUrlCredentials } from "./serialize.ts"
import { listProtocolDefinitions } from "../../plugins/protocol/registry.ts"
import type { AdminUiExtension } from "../../plugins/api/index.ts"

function normalizeUiExtensions(value: unknown): AdminUiExtension[] {
	if (!Array.isArray(value)) return []
	const seen = new Set<string>()
	const result: AdminUiExtension[] = []
	for (const candidate of value) {
		if (!candidate || typeof candidate !== "object") continue
		const item = candidate as Record<string, unknown>
		const id = typeof item.id === "string" ? item.id.trim() : ""
		const href = typeof item.href === "string" ? item.href.trim() : ""
		// UI modules are same-origin resources. A path beginning with // would
		// become an off-origin import in the browser, so reject it explicitly.
		if (!id || !href.startsWith("/") || href.startsWith("//") || seen.has(id)) continue
		seen.add(id)
		const extension: AdminUiExtension = { id, href }
		if (typeof item.title === "string" && item.title.trim()) extension.title = item.title.trim()
		if (typeof item.order === "number" && Number.isFinite(item.order)) {
			extension.order = item.order
		}
		result.push(extension)
	}
	return result
}

async function discoverAdminUiExtensions(): Promise<AdminUiExtension[]> {
	const extensions: AdminUiExtension[] = []
	// Keep the original aggregate capability as an override for backwards
	// compatibility. New plugins should expose one capability per extension;
	// older packages may still own the well-known ui.admin.extensions id.
	const legacy = getBusinessCapability("ui.admin.extensions")
	const capabilities = legacy
		? [legacy]
		: listBusinessCapabilities("ui").sort((a, b) => a.id.localeCompare(b.id))
	for (const capability of capabilities) {
		try {
			const value = await capability.invoke(undefined, { deadline: Date.now() + 1_000 })
			extensions.push(...normalizeUiExtensions(value))
		} catch (error) {
			log.warn("UI extension capability failed", {
				capability: capability.id,
				error: error instanceof Error ? error.message : String(error),
			})
		}
	}
	const deduped = new Map<string, AdminUiExtension>()
	for (const extension of extensions) {
		if (!deduped.has(extension.id)) deduped.set(extension.id, extension)
	}
	return [...deduped.values()].sort((a, b) =>
		(a.order ?? 0) - (b.order ?? 0) || a.id.localeCompare(b.id)
	)
}

function serializeProtocolDefinition(protocol: ReturnType<typeof listProtocolDefinitions>[number]) {
	return {
		key: protocol.key,
		id: protocol.id,
		compatKey: protocol.compatKey ?? protocol.key,
		ownerPluginId: protocol.ownerPluginId,
		name: protocol.name,
		protocol: protocol.protocol,
		baseUrlLabel: protocol.baseUrlLabel ?? "Base URL",
		baseUrlPlaceholder: protocol.baseUrlPlaceholder ?? "",
		...(protocol.ui ? { ui: protocol.ui } : {}),
	}
}

export const pluginLifecycle = new PluginLifecycleManager({
	register: registerDynamicPlugin,
	unregister: unregisterDynamicPlugin,
})

async function listManagedPlugins() {
	try {
		return await pluginLifecycle.list()
	} catch (error) {
		// The registry-only admin surface is also used by tests and tooling before
		// application startup opens KV. Preserve that read path while still
		// surfacing real storage failures.
		if (
			error instanceof Error &&
			error.message === "KV not initialized — call initKv() during startup"
		) {
			return []
		}
		throw error
	}
}

function lifecycleError(c: Parameters<Parameters<Hono["onError"]>[0]>[1], error: unknown) {
	const message = error instanceof Error ? error.message : String(error)
	const notFound = message.startsWith("plugin is not installed:")
	return c.json({
		error: {
			message,
			type: notFound ? "not_found" : "invalid_request_error",
		},
	}, notFound ? 404 : 400)
}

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
 *   POST /:id/business/:cap     — invoke a plugin-owned business capability
 *
 * Balance/check-in are triggered here (rather than in channels.ts) so plugin
 * concerns stay in one place. Failures answer with a fixed 502 message plus a
 * correlation `ref`; the sanitized cause is only written to the server log.
 */
export function createPluginsApp(): Hono {
	const app = new Hono()

	app.get("/managed", async (c) => c.json({ plugins: await listManagedPlugins() }))

	/** Protocol choices are registry-driven so installed protocol plugins can
	 * contribute metadata without requiring a dashboard release. */
	app.get("/protocols", (c) =>
		c.json({
			protocols: listProtocolDefinitions().map(serializeProtocolDefinition),
		}))

	app.post("/install", async (c) => {
		try {
			const body = await c.req.json<{ packagePath?: unknown; enabled?: unknown }>()
			if (typeof body.packagePath !== "string" || !body.packagePath.trim()) {
				return c.json({
					error: { message: "packagePath is required", type: "invalid_request_error" },
				}, 400)
			}
			if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
				return c.json({
					error: { message: "enabled must be a boolean", type: "invalid_request_error" },
				}, 400)
			}
			const plugin = await pluginLifecycle.install(body.packagePath, body.enabled ?? true)
			return c.json({ plugin }, 201)
		} catch (error) {
			return lifecycleError(c, error)
		}
	})

	app.post("/:id/enable", async (c) => {
		try {
			return c.json({ plugin: await pluginLifecycle.enable(c.req.param("id")) })
		} catch (error) {
			return lifecycleError(c, error)
		}
	})

	app.post("/:id/disable", async (c) => {
		try {
			return c.json({ plugin: await pluginLifecycle.disable(c.req.param("id")) })
		} catch (error) {
			return lifecycleError(c, error)
		}
	})

	app.delete("/:id", async (c) => {
		try {
			await pluginLifecycle.uninstall(c.req.param("id"))
			return c.body(null, 204)
		} catch (error) {
			return lifecycleError(c, error)
		}
	})

	app.get("/:id/assets/*", async (c) => {
		try {
			const prefix = `/${c.req.param("id")}/assets/`
			const path = new URL(c.req.url).pathname.slice(
				new URL(c.req.url).pathname.indexOf(prefix) + prefix.length,
			)
			return await pluginLifecycle.asset(c.req.param("id"), path)
		} catch (error) {
			return lifecycleError(c, error)
		}
	})

	app.get("/", async (c) => {
		const uiExtensions = await discoverAdminUiExtensions()
		return c.json({
			plugins: listPlugins(),
			// Lifecycle state is persisted separately from the live registry. Keep it
			// on the read-only plugin response so disabled/unrestored packages remain
			// visible to an admin without loading their entry modules.
			managed: await listManagedPlugins(),
			protocols: listProtocolDefinitions().map(serializeProtocolDefinition),
			businessCapabilities: listBusinessCapabilities().map((capability) => ({
				id: capability.id,
				role: capability.role,
			})),
			uiExtensions,
		})
	})

	app.post("/channels/:id/balance", async (c) => {
		const channelEntry = await getChannelEntry(c.req.param("id"))
		const channel = channelEntry.value
		if (!channel) {
			return c.json({ error: { message: "channel not found", type: "not_found" } }, 404)
		}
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
				log.warn("failed to persist balance snapshot", {
					channel: channel.id,
					error: String(err),
				})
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
		if (!channel) {
			return c.json({ error: { message: "channel not found", type: "not_found" } }, 404)
		}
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

	/**
	 * Invoke a plugin-owned business capability (for example a browser login flow).
	 * Capability ids are namespaced `<pluginId>.<name>`; enforcing the prefix
	 * here means a plugin's admin surface can only ever reach its own
	 * capabilities, and unprefixed core-reserved ids (ui.admin.extensions)
	 * stay unreachable over HTTP.
	 */
	app.post("/:id/business/:capabilityId", async (c) => {
		const pluginId = c.req.param("id")
		const capabilityId = c.req.param("capabilityId")
		if (!capabilityId.startsWith(`${pluginId}.`)) {
			return c.json({
				error: {
					message: "capability does not belong to this plugin",
					type: "invalid_request_error",
				},
			}, 400)
		}
		const capability = getBusinessCapability(capabilityId)
		if (!capability) {
			return c.json({ error: { message: "capability not found", type: "not_found" } }, 404)
		}
		let input: unknown = {}
		try {
			const body = await c.req.json()
			if (body && typeof body === "object" && !Array.isArray(body)) input = body
		} catch {
			// An empty or non-JSON body is a valid empty input.
		}
		try {
			const result = await capability.invoke(input, {
				signal: c.req.raw.signal,
				deadline: Date.now() + 30_000,
			})
			return c.json(result)
		} catch (err) {
			if (c.req.raw.signal.aborted) {
				return c.json({
					error: { message: "capability call cancelled", type: "cancelled" },
				}, 502)
			}
			const ref = newErrorRef()
			// Never echo the request body; plugin errors may embed upstream URLs
			// or partial tokens, so only a collapsed, truncated summary is logged.
			const detail = String(err instanceof Error ? err.message : err)
				.replace(/\s+/g, " ").trim()
			log.warn("plugin business capability failed", {
				ref,
				plugin: pluginId,
				capability: capabilityId,
				error: detail.slice(0, MAX_PLUGIN_ERROR_DETAIL_CHARS),
			})
			if (isAbortError(err)) {
				return c.json({
					error: { message: "capability call cancelled", type: "cancelled" },
				}, 502)
			}
			return c.json({
				error: {
					message: "capability call failed; see the server log for details",
					type: "plugin_error",
					ref,
				},
			}, 502)
		}
	})

	return app
}
