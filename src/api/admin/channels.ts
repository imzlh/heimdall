import { type Context, Hono } from "hono"
import type { Channel, ChannelCompat } from "../../types/channel.ts"
import { newId } from "../../util/id.ts"
import {
	deleteChannelIfCurrent,
	getBalanceSnapshot,
	getChannel,
	getChannelEntry,
	getCheckinState,
	getHealth,
	listBalanceSnapshots,
	listChannels,
	listCheckinStates,
	listHealth,
	updateChannelIfCurrent,
} from "../../store/channels.ts"
import { getCapabilities, listCapabilities } from "../../store/capabilities.ts"
import {
	ChannelValidationError,
	ChannelWriteConflictError,
	saveChannelWithProbe,
} from "../../core/probe/save.ts"
import { probeChannel } from "../../core/probe/capability.ts"
import { probeOne } from "../../router/probe.ts"
import { SECRET_MASK, serializeChannel } from "./serialize.ts"
import { log } from "../../util/log.ts"
import { invalidateModelCatalog } from "../../core/models/discovery.ts"
import { getPlugin } from "../../plugins/registry.ts"
import { validateExtra } from "../../plugins/base.ts"
import {
	channelRequiresApiKey,
	channelTransportConfigError,
	transportConfigError,
} from "../../core/upstream-transport.ts"
import { MAX_MODEL_ID_CHARS, MAX_MODELS_PER_CHANNEL } from "../../config/constants.ts"

/**
 * Channel CRUD. Writes go through `saveChannelWithProbe`, so every create/update
 * is probed and validated before it is persisted; a rejected channel (打回)
 * returns HTTP 400 with the exact reasons and never enters the store. Reads are
 * always redacted via `serializeChannel`.
 */

interface ChannelInput {
	id?: string
	name?: string
	notes?: string
	enabled?: boolean
	priority?: number
	apiKey?: string
	compat?: ChannelCompat
	modelMap?: Record<string, string>
	cooldownMs?: number | null
	treat401AsCooldown?: boolean
	pluginId?: string
	pluginExtra?: Record<string, unknown>
	checkinEnabled?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function channelInputError(value: unknown): string | null {
	if (!isRecord(value)) return "body must be a JSON object"
	for (const key of ["id", "name", "notes", "apiKey", "pluginId"] as const) {
		if (value[key] !== undefined && typeof value[key] !== "string") {
			return `${key} must be a string`
		}
	}
	if (typeof value.name === "string" && !value.name.trim()) return "name must not be empty"
	for (const key of ["enabled", "treat401AsCooldown", "checkinEnabled"] as const) {
		if (value[key] !== undefined && typeof value[key] !== "boolean") {
			return `${key} must be a boolean`
		}
	}
	if (
		value.priority !== undefined &&
		(typeof value.priority !== "number" || !Number.isFinite(value.priority))
	) return "priority must be a finite number"
	if (
		value.cooldownMs !== undefined && value.cooldownMs !== null &&
		(typeof value.cooldownMs !== "number" || !Number.isFinite(value.cooldownMs) ||
			value.cooldownMs < 0)
	) return "cooldownMs must be a non-negative number or null"
	if (value.modelMap !== undefined) {
		if (!isRecord(value.modelMap)) return "modelMap must be an object"
		const entries = Object.entries(value.modelMap)
		if (entries.length > MAX_MODELS_PER_CHANNEL) {
			return `modelMap must contain at most ${MAX_MODELS_PER_CHANNEL} entries`
		}
		if (
			entries.some(([key, entry]) =>
				!key.trim() || key.length > MAX_MODEL_ID_CHARS || typeof entry !== "string" ||
				!entry.trim() || entry.length > MAX_MODEL_ID_CHARS
			)
		) {
			return `modelMap ids must be non-empty strings of at most ${MAX_MODEL_ID_CHARS} characters`
		}
	}
	if (value.pluginExtra !== undefined && !isRecord(value.pluginExtra)) {
		return "pluginExtra must be an object"
	}
	if (value.compat !== undefined) {
		if (!isRecord(value.compat)) return "compat must be an object"
		for (const protocol of ["openai", "anthropic"] as const) {
			const config = value.compat[protocol]
			if (config === undefined) continue
			if (!isRecord(config)) return `compat.${protocol} must be an object`
			if (config.baseUrl !== undefined && typeof config.baseUrl !== "string") {
				return `compat.${protocol}.baseUrl must be a string`
			}
			if (
				config.level !== undefined &&
				!(["full", "partial", "none"] as unknown[]).includes(config.level)
			) return `compat.${protocol}.level is invalid`
			if (
				config.onlyEndpoint !== undefined &&
				!(["chat", "completions", "messages"] as unknown[]).includes(config.onlyEndpoint)
			) return `compat.${protocol}.onlyEndpoint is invalid`
			if (config.models !== undefined) {
				if (!Array.isArray(config.models)) {
					return `compat.${protocol}.models must be an array of strings`
				}
				if (config.models.length > MAX_MODELS_PER_CHANNEL) {
					return `compat.${protocol}.models must contain at most ${MAX_MODELS_PER_CHANNEL} entries`
				}
				if (
					config.models.some((model) =>
						typeof model !== "string" || !model.trim() || model.length > MAX_MODEL_ID_CHARS
					)
				) {
					return `compat.${protocol}.models ids must be non-empty strings of at most ${MAX_MODEL_ID_CHARS} characters`
				}
			}
			const transportError = transportConfigError(config.transport, protocol, undefined)
			if (transportError) return transportError
		}
	}
	return null
}

function baseUrlError(compat: ChannelCompat | undefined): string | null {
	for (const protocol of ["openai", "anthropic"] as const) {
		const raw = compat?.[protocol]?.baseUrl?.trim()
		if (!raw) continue
		try {
			const url = new URL(raw)
			if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
				return `${protocol} baseUrl must be an http(s) URL without embedded credentials`
			}
			if (url.search || url.hash) {
				return `${protocol} baseUrl must not contain a query string or fragment`
			}
		} catch {
			return `${protocol} baseUrl is invalid`
		}
	}
	return null
}

function changedUpstreamOrigin(existing: Channel, input: ChannelInput): boolean {
	if (!input.compat) return false
	for (const protocol of ["openai", "anthropic"] as const) {
		const nextRaw = input.compat[protocol]?.baseUrl?.trim()
		if (!nextRaw) continue
		const priorRaw = existing.compat[protocol]?.baseUrl?.trim()
		try {
			if (!priorRaw || new URL(priorRaw).origin !== new URL(nextRaw).origin) return true
		} catch {
			return true
		}
	}
	return false
}

const PLUGIN_SECRET_KEY_RE = /(?:password|passwd|pass|secret|token|cookie|api[_-]?key)/i
const PLUGIN_URL_KEY_RE = /(?:^|[_-])(?:url|uri|endpoint)(?:$|[_-])/i

function normalizedPluginKey(key: string): string {
	return key.replace(/([a-z])([A-Z])/g, "$1_$2")
}

function pluginBaseUrl(channel: Channel): string | undefined {
	return channel.compat.openai?.baseUrl ?? channel.compat.anthropic?.baseUrl
}

function credentialOrigin(raw: unknown, baseUrl?: string): string | null {
	if (typeof raw !== "string" || !raw.trim()) return null
	try {
		const url = baseUrl ? new URL(raw.trim(), baseUrl) : new URL(raw.trim())
		// Opaque origins such as data: must not all collapse to the string "null".
		return url.origin === "null" ? url.href : url.origin
	} catch {
		// A changed invalid target is still a changed credential scope. Validation
		// may reject it later, but it must never unlock an old secret first.
		return `invalid:${raw.trim()}`
	}
}

function pluginCredentialTargetsChanged(existing: Channel, next: Channel): boolean {
	const plugin = getPlugin(next.pluginId)
	const priorExtra = existing.pluginExtra ?? {}
	const nextExtra = next.pluginExtra ?? {}
	const urlKeys = new Set(
		(plugin?.fields ?? [])
			.filter((field) => PLUGIN_URL_KEY_RE.test(normalizedPluginKey(field.key)))
			.map((field) => field.key),
	)
	for (const key of [...Object.keys(priorExtra), ...Object.keys(nextExtra)]) {
		if (PLUGIN_URL_KEY_RE.test(normalizedPluginKey(key))) urlKeys.add(key)
	}

	const priorBase = pluginBaseUrl(existing)
	const nextBase = pluginBaseUrl(next)
	if (urlKeys.size === 0) {
		const nextOrigin = credentialOrigin(nextBase)
		return nextOrigin !== null && credentialOrigin(priorBase) !== nextOrigin
	}
	for (const key of urlKeys) {
		const nextOrigin = credentialOrigin(nextExtra[key], nextBase)
		if (nextOrigin !== null && credentialOrigin(priorExtra[key], priorBase) !== nextOrigin) {
			return true
		}
	}
	return false
}

function pluginCredentialError(
	existing: Channel,
	input: ChannelInput,
	next: Channel,
): string | null {
	if (!next.pluginId || existing.pluginId !== next.pluginId) return null
	if (!pluginCredentialTargetsChanged(existing, next)) return null
	const plugin = getPlugin(next.pluginId)
	const secretKeys = new Set(
		(plugin?.fields ?? []).filter((field) => field.type === "password").map((field) => field.key),
	)
	for (const key of Object.keys(existing.pluginExtra ?? {})) {
		if (PLUGIN_SECRET_KEY_RE.test(normalizedPluginKey(key))) secretKeys.add(key)
	}
	const staleSecrets = [...secretKeys].filter((key) => {
		const stored = existing.pluginExtra?.[key]
		if (stored === undefined || stored === null || String(stored).length === 0) return false
		return input.pluginExtra === undefined || input.pluginExtra[key] === SECRET_MASK
	})
	if (staleSecrets.length === 0) return null
	return `${
		staleSecrets.map((key) => `pluginExtra.${key}`).join(", ")
	} must be provided again when a credential URL origin changes`
}

function probeInputsChanged(existing: Channel, next: Channel): boolean {
	return existing.apiKey !== next.apiKey ||
		JSON.stringify(existing.compat) !== JSON.stringify(next.compat) ||
		JSON.stringify(existing.modelMap) !== JSON.stringify(next.modelMap) ||
		existing.pluginId !== next.pluginId ||
		JSON.stringify(existing.pluginExtra) !== JSON.stringify(next.pluginExtra)
}

function pluginConfigError(channel: Channel): string | null {
	if (!channel.pluginId) {
		return channel.checkinEnabled ? "checkinEnabled requires a check-in plugin" : null
	}
	const plugin = getPlugin(channel.pluginId)
	if (!plugin) return `unknown plugin: ${channel.pluginId}`
	const errors = validateExtra(plugin.fields, channel.pluginExtra ?? {})
	if (errors.length > 0) return errors.join("; ")
	if (channel.checkinEnabled && !plugin.doCheckin) {
		return `plugin ${channel.pluginId} does not support check-in`
	}
	return null
}

function pluginInputChanged(input: ChannelInput): boolean {
	return input.pluginId !== undefined || input.pluginExtra !== undefined ||
		input.checkinEnabled !== undefined
}

/** Merge user input over an existing channel (or defaults for a new one). */
function buildChannel(input: ChannelInput, existing: Channel | null): Channel {
	const now = new Date().toISOString()
	const pluginId = input.pluginId === undefined
		? existing?.pluginId
		: input.pluginId.trim() || undefined
	const samePlugin = pluginId !== undefined && pluginId === existing?.pluginId
	const pluginExtra = !pluginId
		? undefined
		: input.pluginExtra === undefined
		? samePlugin ? existing?.pluginExtra : undefined
		: Object.fromEntries(
			Object.entries(input.pluginExtra).map(([key, value]) => [
				key,
				value === SECRET_MASK ? (samePlugin ? existing?.pluginExtra?.[key] : undefined) : value,
			]),
		)
	return {
		id: existing?.id ?? newId(),
		name: input.name?.trim() ?? existing?.name ?? "",
		notes: input.notes === undefined ? existing?.notes : input.notes.trim() || undefined,
		enabled: input.enabled ?? existing?.enabled ?? true,
		priority: input.priority ?? existing?.priority ?? 0,
		// Keep the stored key when the client omits it (it only ever sees a mask).
		apiKey: input.apiKey && input.apiKey !== SECRET_MASK ? input.apiKey : existing?.apiKey ?? "",
		compat: input.compat ?? existing?.compat ?? {},
		modelMap: input.modelMap ?? existing?.modelMap,
		cooldownMs: input.cooldownMs === undefined
			? existing?.cooldownMs
			: input.cooldownMs ?? undefined,
		treat401AsCooldown: input.treat401AsCooldown ?? existing?.treat401AsCooldown,
		pluginId,
		// Same redaction concern as apiKey: omitted plugin config keeps the stored one.
		pluginExtra,
		checkinEnabled: input.checkinEnabled ?? existing?.checkinEnabled,
		createdAt: existing?.createdAt ?? now,
		updatedAt: now,
	}
}

function validationError(c: Context, err: unknown) {
	if (err instanceof ChannelValidationError) {
		return c.json({
			error: { message: err.message, type: "validation_error", reasons: err.errors },
		}, 400)
	}
	if (err instanceof ChannelWriteConflictError) {
		return c.json({
			error: {
				message: "channel changed while this update was being validated; reload and retry",
				type: "conflict_error",
			},
		}, 409)
	}
	throw err
}

export function createChannelsApp(): Hono {
	const app = new Hono()

	app.get("/", async (c) => {
		const [channels, healthMap, capsMap, checkinMap, balanceMap] = await Promise.all([
			listChannels(),
			listHealth(),
			listCapabilities(),
			listCheckinStates(),
			listBalanceSnapshots(),
		])
		return c.json({
			channels: channels.map((ch) =>
				serializeChannel(ch, {
					health: healthMap.get(ch.id),
					capabilities: capsMap.get(ch.id),
					lastCheckinAt: checkinMap.get(ch.id)?.lastCheckinAt,
					balance: balanceMap.get(ch.id),
				})
			),
		})
	})

	// Probe the form's current connection details without persisting anything.
	// This lets new channels discover models before the user commits the record.
	app.post("/probe", async (c) => {
		const raw = await c.req.json<unknown>().catch(() => null)
		const inputError = channelInputError(raw)
		if (inputError) {
			return c.json({ error: { message: inputError, type: "invalid_request_error" } }, 400)
		}
		const input = raw as ChannelInput
		const urlError = baseUrlError(input.compat)
		if (urlError) {
			return c.json({ error: { message: urlError, type: "invalid_request_error" } }, 400)
		}

		const existing = input.id ? await getChannel(input.id) : null
		if (input.id && !existing) {
			return c.json({ error: { message: "channel not found", type: "not_found" } }, 404)
		}
		if (
			existing?.apiKey && changedUpstreamOrigin(existing, input) &&
			(!input.apiKey || input.apiKey === SECRET_MASK)
		) {
			return c.json({
				error: {
					message: "apiKey must be provided again when the upstream origin changes",
					type: "invalid_request_error",
				},
			}, 400)
		}

		const channel = buildChannel(input, existing)
		if (existing) {
			const credentialError = pluginCredentialError(existing, input, channel)
			if (credentialError) {
				return c.json({
					error: { message: credentialError, type: "invalid_request_error" },
				}, 400)
			}
		}
		const transportError = channelTransportConfigError(channel)
		if (transportError) {
			return c.json({ error: { message: transportError, type: "invalid_request_error" } }, 400)
		}
		if (!channel.apiKey && channelRequiresApiKey(channel)) {
			return c.json(
				{
					error: {
						message: "apiKey is required by the configured transport",
						type: "invalid_request_error",
					},
				},
				400,
			)
		}
		const capabilities = await probeChannel(channel, { signal: c.req.raw.signal })
		return c.json({ capabilities })
	})

	app.get("/:id", async (c) => {
		const id = c.req.param("id")
		const channel = await getChannel(id)
		if (!channel) return c.json({ error: { message: "channel not found", type: "not_found" } }, 404)
		const [health, capabilities, checkin, balance] = await Promise.all([
			getHealth(id),
			getCapabilities(id),
			getCheckinState(id),
			getBalanceSnapshot(id),
		])
		return c.json({
			channel: serializeChannel(channel, {
				health: health ?? undefined,
				capabilities: capabilities ?? undefined,
				lastCheckinAt: checkin?.lastCheckinAt,
				balance: balance ?? undefined,
			}),
		})
	})

	app.post("/", async (c) => {
		const raw = await c.req.json<unknown>().catch(() => null)
		const inputError = channelInputError(raw)
		if (inputError) {
			return c.json({ error: { message: inputError, type: "invalid_request_error" } }, 400)
		}
		const input = raw as ChannelInput
		if (!input.name) {
			return c.json(
				{ error: { message: "'name' is required", type: "invalid_request_error" } },
				400,
			)
		}
		const urlError = baseUrlError(input.compat)
		if (urlError) {
			return c.json({ error: { message: urlError, type: "invalid_request_error" } }, 400)
		}
		const channel = buildChannel(input, null)
		const transportError = channelTransportConfigError(channel)
		if (transportError) {
			return c.json({ error: { message: transportError, type: "invalid_request_error" } }, 400)
		}
		const pluginError = pluginConfigError(channel)
		if (pluginError) {
			return c.json({ error: { message: pluginError, type: "invalid_request_error" } }, 400)
		}
		if (!channel.apiKey && channelRequiresApiKey(channel)) {
			return c.json(
				{
					error: {
						message: "apiKey is required by the configured transport",
						type: "invalid_request_error",
					},
				},
				400,
			)
		}
		try {
			const { channel: saved, capabilities } = await saveChannelWithProbe(channel, {
				signal: c.req.raw.signal,
				expectedVersionstamp: null,
			})
			return c.json({ channel: serializeChannel(saved, { capabilities }) }, 201)
		} catch (err) {
			return validationError(c, err)
		}
	})

	app.put("/:id", async (c) => {
		const id = c.req.param("id")
		const existingEntry = await getChannelEntry(id)
		const existing = existingEntry.value
		if (!existing) {
			return c.json({ error: { message: "channel not found", type: "not_found" } }, 404)
		}
		const raw = await c.req.json<unknown>().catch(() => null)
		const inputError = channelInputError(raw)
		if (inputError) {
			return c.json({ error: { message: inputError, type: "invalid_request_error" } }, 400)
		}
		const input = raw as ChannelInput
		const urlError = baseUrlError(input.compat)
		if (urlError) {
			return c.json({ error: { message: urlError, type: "invalid_request_error" } }, 400)
		}
		if (
			existing.apiKey && changedUpstreamOrigin(existing, input) &&
			(!input.apiKey || input.apiKey === SECRET_MASK)
		) {
			return c.json({
				error: {
					message: "apiKey must be provided again when the upstream origin changes",
					type: "invalid_request_error",
				},
			}, 400)
		}
		const channel = buildChannel(input, existing)
		const credentialError = pluginCredentialError(existing, input, channel)
		if (credentialError) {
			return c.json({
				error: { message: credentialError, type: "invalid_request_error" },
			}, 400)
		}
		const transportError = channelTransportConfigError(channel)
		if (transportError) {
			return c.json({ error: { message: transportError, type: "invalid_request_error" } }, 400)
		}
		if (pluginInputChanged(input)) {
			const pluginError = pluginConfigError(channel)
			if (pluginError) {
				return c.json({ error: { message: pluginError, type: "invalid_request_error" } }, 400)
			}
		}
		if (!channel.apiKey && channelRequiresApiKey(channel)) {
			return c.json(
				{
					error: {
						message: "apiKey is required by the configured transport",
						type: "invalid_request_error",
					},
				},
				400,
			)
		}
		if (!probeInputsChanged(existing, channel)) {
			const updated = await updateChannelIfCurrent(channel, existingEntry.versionstamp!)
			if (!updated) return validationError(c, new ChannelWriteConflictError(id))
			invalidateModelCatalog()
			const [health, capabilities, checkin, balance] = await Promise.all([
				getHealth(id),
				getCapabilities(id),
				getCheckinState(id),
				getBalanceSnapshot(id),
			])
			log.info("channel metadata updated", { channelId: id })
			return c.json({
				channel: serializeChannel(channel, {
					health: health ?? undefined,
					capabilities: capabilities ?? undefined,
					lastCheckinAt: checkin?.lastCheckinAt,
					balance: balance ?? undefined,
				}),
			})
		}
		try {
			const { channel: saved, capabilities } = await saveChannelWithProbe(channel, {
				signal: c.req.raw.signal,
				expectedVersionstamp: existingEntry.versionstamp,
			})
			return c.json({ channel: serializeChannel(saved, { capabilities }) })
		} catch (err) {
			return validationError(c, err)
		}
	})

	app.delete("/:id", async (c) => {
		const id = c.req.param("id")
		const existingEntry = await getChannelEntry(id)
		if (!existingEntry.value) {
			return c.json({ error: { message: "channel not found", type: "not_found" } }, 404)
		}
		const deleted = await deleteChannelIfCurrent(id, existingEntry.versionstamp!)
		if (!deleted) return validationError(c, new ChannelWriteConflictError(id))
		invalidateModelCatalog()
		log.info("channel deleted", { channelId: id })
		return c.json({ ok: true })
	})

	// Manual re-probe (recovery / capability refresh) without changing config.
	app.post("/:id/probe", async (c) => {
		const id = c.req.param("id")
		const channel = await getChannel(id)
		if (!channel) return c.json({ error: { message: "channel not found", type: "not_found" } }, 404)
		await probeOne(channel, probeChannel, { signal: c.req.raw.signal })
		const [current, health, capabilities, checkin, balance] = await Promise.all([
			getChannel(id),
			getHealth(id),
			getCapabilities(id),
			getCheckinState(id),
			getBalanceSnapshot(id),
		])
		if (!current) {
			return c.json(
				{ error: { message: "channel was deleted during probe", type: "not_found" } },
				404,
			)
		}
		return c.json({
			channel: serializeChannel(current, {
				health: health ?? undefined,
				capabilities: capabilities ?? undefined,
				lastCheckinAt: checkin?.lastCheckinAt,
				balance: balance ?? undefined,
			}),
		})
	})
	return app
}
