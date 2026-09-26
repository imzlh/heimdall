import { type Context, Hono } from "hono"
import type { Channel, ChannelBindings, ChannelCompat } from "../../types/channel.ts"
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
import { healthProtocols, redeemHealth } from "../../router/health.ts"
import {
	isPluginSecretKey,
	isPluginUrlKey,
	redactPluginExtra,
	SECRET_MASK,
	serializeChannel,
} from "./serialize.ts"
import { log } from "../../util/log.ts"
import { invalidateModelCatalog } from "../../core/models/discovery.ts"
import { getPlugin } from "../../plugins/registry.ts"
import { isPluginRole } from "../../plugins/api/roles.ts"
import { validateExtra } from "../../plugins/base.ts"
import {
	channelRequiresApiKey,
	channelTransportConfigError,
	transportConfigError,
} from "../../core/upstream-transport.ts"
import { MAX_MODEL_ID_CHARS, MAX_MODELS_PER_CHANNEL } from "../../config/constants.ts"
import { ChannelProxyConfigurationError, getChannelProxy } from "../../core/outbound-proxy.ts"

/**
 * Channel CRUD. Writes go through `saveChannelWithProbe`, so every create/update
 * is probed and validated before it is persisted; a rejected channel (打回)
 * returns HTTP 400 with the exact reasons and never enters the store. Reads are
 * always redacted via `serializeChannel`.
 *
 * Every mutating route bounds its input BEFORE it touches the store or the
 * network. Deno KV refuses a value over 64 KiB and a key over 2049 bytes by
 * throwing from inside the write, which surfaced as an opaque 500 ("Value too
 * large") for what is really a malformed request — and, because the probe runs
 * ahead of the commit, each such request also spent a live upstream fetch before
 * failing. Bounds are therefore checked at the edge: the caller gets an
 * actionable 400 naming the field, and no probe is issued.
 */

/**
 * Per-field input bounds.
 *
 * Chosen to be far above any legitimate value — a provider name, a relay URL, an
 * API key, an operator note — while leaving the assembled record comfortably
 * inside the store's per-value limit. They are validation limits, not storage
 * accounting; MAX_CHANNEL_RECORD_BYTES below is what actually guarantees the
 * record fits.
 */
const MAX_CHANNEL_ID_CHARS = 128
const MAX_CHANNEL_NAME_CHARS = 200
const MAX_CHANNEL_NOTES_CHARS = 4_000
const MAX_API_KEY_CHARS = 8_192
const MAX_PLUGIN_ID_CHARS = 128
const MAX_BASE_URL_CHARS = 2_048
const MAX_PLUGIN_EXTRA_KEYS = 64
const MAX_PLUGIN_EXTRA_KEY_CHARS = 128
const MAX_PLUGIN_EXTRA_VALUE_CHARS = 4_096
const MAX_BINDINGS_PER_ROLE = 32
const MAX_BINDING_CONFIG_BYTES = 8 * 1024
/** KV versionstamps are 20 bytes hex-encoded; this only rejects absurd input. */
const MAX_VERSION_CHARS = 128

/**
 * Ceiling on one cooldown override.
 *
 * A fixed `cooldownMs` is applied verbatim — not jittered, not capped by the
 * backoff ladder — so the value an admin types is exactly how long the channel
 * leaves the rotation. Without an upper bound a mistyped `1e300` (or a stray
 * exponent in a pasted config) benched a working channel until the heat death of
 * the universe, with nothing in the UI to suggest the number was unreasonable.
 * One day is already far longer than any recovery this gateway models and still
 * covers a provider whose quota resets daily.
 */
const MAX_COOLDOWN_MS = 24 * 60 * 60_000

/**
 * Bound on `priority`. Only affects sort order, so this is hygiene rather than a
 * storage or availability concern: it keeps the stored value inside a range the
 * UI can render and a human can reason about.
 */
const MAX_PRIORITY = 1_000_000

/**
 * Ceiling on one assembled channel record.
 *
 * Deno KV rejects a value over 64 KiB. The stored form is V8-serialized rather
 * than JSON, so this measures JSON bytes and keeps ~16 KiB of headroom instead
 * of trying to predict the exact encoded size. The per-field caps above cannot
 * substitute for this: `modelMap` and `compat.*.models` are each bounded by
 * count and by per-id length, and the product of those bounds is far larger than
 * any single KV value may be.
 */
const MAX_CHANNEL_RECORD_BYTES = 48 * 1024

interface ChannelInput {
	id?: string
	version?: string
	name?: string
	notes?: string
	enabled?: boolean
	priority?: number
	apiKey?: string
	proxyId?: string
	compat?: ChannelCompat
	modelMap?: Record<string, string>
	cooldownMs?: number | null
	treat401AsCooldown?: boolean
	pluginId?: string
	pluginExtra?: Record<string, unknown>
	checkinEnabled?: boolean
	bindings?: ChannelBindings
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

const BINDING_ROLES = ["source", "middleware", "discovery", "health", "account"] as const
type BindingCollection = typeof BINDING_ROLES[number]

function bindingItemError(
	value: unknown,
	path: string,
	expectedRole: BindingCollection,
): string | null {
	if (!isRecord(value)) return `${path} must be an object`
	const allowed = new Set(["id", "pluginId", "config", "enabled", "order", "role", "version"])
	const unknown = Object.keys(value).find((key) => !allowed.has(key))
	if (unknown) return `${path}.${unknown} is not supported`
	if (typeof value.pluginId !== "string" || !value.pluginId.trim()) {
		return `${path}.pluginId must be a non-empty string`
	}
	if (value.pluginId.length > MAX_PLUGIN_ID_CHARS) {
		return `${path}.pluginId must be at most ${MAX_PLUGIN_ID_CHARS} characters`
	}
	if (!isRecord(value.config)) return `${path}.config must be an object`
	if (jsonByteLength(value.config) > MAX_BINDING_CONFIG_BYTES) {
		return `${path}.config is too large (limit ${MAX_BINDING_CONFIG_BYTES} bytes)`
	}
	if (value.id !== undefined && (typeof value.id !== "string" || value.id.length > 128)) {
		return `${path}.id must be a string of at most 128 characters`
	}
	if (
		value.version !== undefined &&
		(typeof value.version !== "string" || value.version.length > 128)
	) {
		return `${path}.version must be a string of at most 128 characters`
	}
	if (value.enabled !== undefined && typeof value.enabled !== "boolean") {
		return `${path}.enabled must be a boolean`
	}
	if (
		value.order !== undefined &&
		(typeof value.order !== "number" || !Number.isSafeInteger(value.order) ||
			Math.abs(value.order) > 1_000_000)
	) return `${path}.order must be an integer between -1000000 and 1000000`
	if (value.role !== undefined && (typeof value.role !== "string" || !isPluginRole(value.role))) {
		return `${path}.role is invalid`
	}
	if (value.role !== undefined && value.role !== expectedRole) {
		return `${path}.role must be ${expectedRole}`
	}
	return null
}

/** Validate the role-separated plugin binding wire shape before probing/storing. */
function bindingsError(value: unknown): string | null {
	if (value === undefined) return null
	if (!isRecord(value)) return "bindings must be an object"
	for (const key of Object.keys(value)) {
		if (!(BINDING_ROLES as readonly string[]).includes(key)) {
			return `bindings.${key} is not supported`
		}
	}
	for (const role of BINDING_ROLES) {
		const raw = value[role]
		if (raw === undefined) continue
		if (role === "source") {
			const error = bindingItemError(raw, "bindings.source", role)
			if (error) return error
			continue
		}
		if (!Array.isArray(raw)) return `bindings.${role} must be an array`
		if (raw.length > MAX_BINDINGS_PER_ROLE) {
			return `bindings.${role} must contain at most ${MAX_BINDINGS_PER_ROLE} entries`
		}
		for (let index = 0; index < raw.length; index++) {
			const error = bindingItemError(raw[index], `bindings.${role}[${index}]`, role)
			if (error) return error
		}
	}
	return null
}

const STRING_FIELD_LIMITS = {
	id: MAX_CHANNEL_ID_CHARS,
	version: MAX_VERSION_CHARS,
	name: MAX_CHANNEL_NAME_CHARS,
	notes: MAX_CHANNEL_NOTES_CHARS,
	apiKey: MAX_API_KEY_CHARS,
	proxyId: MAX_CHANNEL_ID_CHARS,
	pluginId: MAX_PLUGIN_ID_CHARS,
} as const

/** Byte length of a value's JSON form, used for store-limit checks. */
function jsonByteLength(value: unknown): number {
	return new TextEncoder().encode(JSON.stringify(value) ?? "").byteLength
}

function pluginExtraError(extra: Record<string, unknown>): string | null {
	const keys = Object.keys(extra)
	if (keys.length > MAX_PLUGIN_EXTRA_KEYS) {
		return `pluginExtra must contain at most ${MAX_PLUGIN_EXTRA_KEYS} keys`
	}
	for (const key of keys) {
		if (key.length > MAX_PLUGIN_EXTRA_KEY_CHARS) {
			return `pluginExtra key names must be at most ${MAX_PLUGIN_EXTRA_KEY_CHARS} characters`
		}
		const value = extra[key]
		// Non-string values (numbers, booleans, nested config) are measured in
		// their serialized form so no shape escapes the per-value bound.
		const length = typeof value === "string" ? value.length : jsonByteLength(value)
		if (length > MAX_PLUGIN_EXTRA_VALUE_CHARS) {
			return `pluginExtra.${key} must be at most ${MAX_PLUGIN_EXTRA_VALUE_CHARS} characters`
		}
	}
	return null
}

function channelInputError(value: unknown): string | null {
	if (!isRecord(value)) return "body must be a JSON object"
	for (
		const key of ["id", "version", "name", "notes", "apiKey", "proxyId", "pluginId"] as const
	) {
		if (value[key] === undefined) continue
		if (typeof value[key] !== "string") return `${key} must be a string`
		const limit = STRING_FIELD_LIMITS[key]
		if ((value[key] as string).length > limit) {
			return `${key} must be at most ${limit} characters`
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
		(typeof value.priority !== "number" || !Number.isFinite(value.priority) ||
			Math.abs(value.priority) > MAX_PRIORITY)
	) return `priority must be a finite number between -${MAX_PRIORITY} and ${MAX_PRIORITY}`
	if (
		value.cooldownMs !== undefined && value.cooldownMs !== null &&
		(typeof value.cooldownMs !== "number" || !Number.isFinite(value.cooldownMs) ||
			value.cooldownMs < 0 || value.cooldownMs > MAX_COOLDOWN_MS)
	) return `cooldownMs must be a number between 0 and ${MAX_COOLDOWN_MS}, or null`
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
	if (value.pluginExtra !== undefined) {
		if (!isRecord(value.pluginExtra)) return "pluginExtra must be an object"
		const extraError = pluginExtraError(value.pluginExtra)
		if (extraError) return extraError
	}
	const bindingsErrorMessage = bindingsError(value.bindings)
	if (bindingsErrorMessage) return bindingsErrorMessage
	if (value.compat !== undefined) {
		if (!isRecord(value.compat)) return "compat must be an object"
		for (const protocol of ["openai", "anthropic"] as const) {
			const config = value.compat[protocol]
			if (config === undefined) continue
			if (!isRecord(config)) return `compat.${protocol} must be an object`
			if (config.baseUrl !== undefined) {
				if (typeof config.baseUrl !== "string") {
					return `compat.${protocol}.baseUrl must be a string`
				}
				if (config.baseUrl.length > MAX_BASE_URL_CHARS) {
					return `compat.${protocol}.baseUrl must be at most ${MAX_BASE_URL_CHARS} characters`
				}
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
						typeof model !== "string" || !model.trim() ||
						model.length > MAX_MODEL_ID_CHARS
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

/**
 * Reject an assembled record the store could not hold.
 *
 * Runs on the merged channel rather than the request body: an update carries
 * only the fields being changed, so the size that matters is the size of what
 * would actually be written.
 */
function channelRecordError(channel: Channel): string | null {
	const bytes = jsonByteLength(channel)
	if (bytes <= MAX_CHANNEL_RECORD_BYTES) return null
	return `channel configuration is too large (${bytes} bytes; limit ${MAX_CHANNEL_RECORD_BYTES})`
}

/**
 * Bound an id taken from the URL path.
 *
 * KV refuses a key over 2049 bytes by throwing from inside the read, so an
 * oversized id in `GET`/`PUT`/`DELETE /channels/:id` failed as a 500 before it
 * could ever be reported as "not found".
 */
function idParamError(id: string): string | null {
	return id.length > MAX_CHANNEL_ID_CHARS
		? `channel id must be at most ${MAX_CHANNEL_ID_CHARS} characters`
		: null
}

function baseUrlError(compat: ChannelCompat | undefined): string | null {
	for (const protocol of ["openai", "anthropic"] as const) {
		const raw = compat?.[protocol]?.baseUrl?.trim()
		if (!raw) continue
		try {
			const url = new URL(raw)
			if (
				(url.protocol !== "http:" && url.protocol !== "https:") || url.username ||
				url.password
			) {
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

/**
 * Private/loopback/link-local target detection for probe responses.
 *
 * DESIGN NOTE (SSRF): `/probe` fetches an admin-supplied `baseUrl`, which is a
 * genuine SSRF primitive — but it is also the product's primary use case. Many
 * deployments point the gateway at a LAN vLLM/Ollama/LM Studio box, so hard
 * blocking private ranges would break normal operation. `baseUrlError` already
 * constrains the surface to http(s) with no embedded credentials and no query
 * string, and the route sits behind admin auth, so the residual risk is an
 * authenticated admin scanning their own network.
 *
 * Chosen trade-off: allow the request, but label it. The probe response carries
 * a `warnings` entry and the attempt is logged, so an internal target is visible
 * in the UI and auditable afterwards instead of happening silently. This is
 * detection-by-address only; a public hostname that resolves to a private IP is
 * not caught (resolving here would add a DNS side channel and a TOCTOU gap
 * against the actual fetch).
 */
const PRIVATE_HOST_SUFFIXES = [".local", ".internal", ".localdomain", ".home.arpa"]

function isPrivateIpv4(host: string): boolean {
	const parts = host.split(".")
	if (parts.length !== 4) return false
	const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : -1))
	if (octets.some((octet) => octet < 0 || octet > 255)) return false
	const [a, b] = octets
	return a === 10 || a === 127 || a === 0 ||
		(a === 172 && b >= 16 && b <= 31) ||
		(a === 192 && b === 168) ||
		(a === 169 && b === 254) ||
		(a === 100 && b >= 64 && b <= 127) ||
		(a === 192 && b === 0) ||
		a >= 224
}

function isPrivateIpv6(host: string): boolean {
	const raw = host.replace(/^\[|\]$/g, "").toLowerCase()
	if (raw === "::1" || raw === "::") return true
	// IPv4-mapped/compatible forms such as ::ffff:10.0.0.1 delegate to the v4 rules.
	const mapped = /^::(?:ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/.exec(raw)
	if (mapped) return isPrivateIpv4(mapped[1])
	// fc00::/7 unique-local, fe80::/10 link-local.
	return /^f[cd][0-9a-f]{0,2}:/.test(raw) || /^fe[89ab][0-9a-f]?:/.test(raw)
}

function isPrivateHost(hostname: string): boolean {
	const host = hostname.toLowerCase()
	if (host === "localhost" || host === "localhost.") return true
	if (PRIVATE_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true
	if (host.includes(":") || host.startsWith("[")) return isPrivateIpv6(host)
	// A bare single-label name is resolved by internal DNS/hosts by definition.
	if (!host.includes(".")) return true
	return isPrivateIpv4(host)
}

/** Human-readable notes about internal probe targets, empty when all public. */
function privateTargetWarnings(compat: ChannelCompat | undefined): string[] {
	const warnings: string[] = []
	for (const protocol of ["openai", "anthropic"] as const) {
		const raw = compat?.[protocol]?.baseUrl?.trim()
		if (!raw) continue
		let host: string
		try {
			host = new URL(raw).hostname
		} catch {
			continue
		}
		if (!isPrivateHost(host)) continue
		warnings.push(
			`${protocol} baseUrl targets a private or loopback address (${host}); ` +
				"this is allowed for LAN upstreams but the gateway is reaching inside your network",
		)
	}
	return warnings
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
			.filter((field) => isPluginUrlKey(field.key))
			.map((field) => field.key),
	)
	for (const key of [...Object.keys(priorExtra), ...Object.keys(nextExtra)]) {
		if (isPluginUrlKey(key)) urlKeys.add(key)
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
		(plugin?.fields ?? []).filter((field) => field.type === "password").map((field) =>
			field.key
		),
	)
	for (const key of Object.keys(existing.pluginExtra ?? {})) {
		if (isPluginSecretKey(key)) secretKeys.add(key)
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
		existing.proxyId !== next.proxyId ||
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

/**
 * Resolve which plugin the merged channel will use, and whether that is still
 * the plugin whose stored `pluginExtra` may be reused.
 */
function resolvePluginTarget(
	input: ChannelInput,
	existing: Channel | null,
): { pluginId: string | undefined; samePlugin: boolean } {
	const pluginId = input.pluginId === undefined
		? existing?.pluginId
		: input.pluginId.trim() || undefined
	return { pluginId, samePlugin: pluginId !== undefined && pluginId === existing?.pluginId }
}

/**
 * Reverse display redaction on write. `serializeChannel` now masks more than a
 * bare `SECRET_MASK` (secret-shaped keys, every value of an unknown plugin, and
 * credential parts inside URLs), and the admin UI submits the form it was given
 * back verbatim. A submitted value that is identical to what the admin was shown
 * therefore means "unchanged" and must resolve to the stored value; otherwise
 * saving a channel would overwrite real credentials with bullets.
 *
 * Resolution is deliberately all-or-nothing per field. A value that still carries
 * a mask but does *not* match what was displayed (e.g. the admin edited the path
 * of `https://host/daily?token=••••••••`) is reported unresolved so the request
 * can be rejected: splicing a stored token onto an admin-edited URL would let a
 * masked secret follow a changed target, and persisting the bullets verbatim
 * would silently destroy the credential.
 */
type ResolvedExtraValue = { resolved: true; value: unknown } | { resolved: false }

function resolvePluginExtraValue(
	key: string,
	value: unknown,
	shown: Record<string, unknown>,
	stored: Record<string, unknown> | undefined,
): ResolvedExtraValue {
	// The bare mask keeps its long-standing meaning: preserve the stored value.
	if (value === SECRET_MASK) return { resolved: true, value: stored?.[key] }
	if (typeof value !== "string" || !value.includes(SECRET_MASK)) {
		return { resolved: true, value }
	}
	return shown[key] === value ? { resolved: true, value: stored?.[key] } : { resolved: false }
}

/**
 * Masked values that could not be mapped back to a stored credential. Returning
 * 400 keeps this fail-closed: the alternatives are persisting bullets as if they
 * were the real secret, or letting a stored secret follow an edited URL.
 */
function maskedPluginValueError(input: ChannelInput, existing: Channel | null): string | null {
	if (input.pluginExtra === undefined) return null
	const { pluginId, samePlugin } = resolvePluginTarget(input, existing)
	if (!pluginId) return null
	const stored = samePlugin ? existing?.pluginExtra : undefined
	const shown = stored ? redactPluginExtra(stored, getPlugin(pluginId)?.fields) : {}
	const unresolved = Object.entries(input.pluginExtra)
		.filter(([key, value]) => !resolvePluginExtraValue(key, value, shown, stored).resolved)
		.map(([key]) => `pluginExtra.${key}`)
	if (unresolved.length === 0) return null
	return `${unresolved.join(", ")} still contains the redaction mask; submit the real value again`
}

/** Merge user input over an existing channel (or defaults for a new one). */
function buildChannel(input: ChannelInput, existing: Channel | null): Channel {
	const now = new Date().toISOString()
	const { pluginId, samePlugin } = resolvePluginTarget(input, existing)
	const storedExtra = samePlugin ? existing?.pluginExtra : undefined
	const shownExtra = storedExtra
		? redactPluginExtra(storedExtra, getPlugin(pluginId)?.fields)
		: {}
	const pluginExtra = !pluginId
		? undefined
		: input.pluginExtra === undefined
		? storedExtra
		: Object.fromEntries(
			Object.entries(input.pluginExtra).map(([key, value]) => {
				const resolved = resolvePluginExtraValue(key, value, shownExtra, storedExtra)
				// Handlers reject unresolved masks before saving; keeping the stored
				// value here guarantees bullets can never be persisted even so.
				return [key, resolved.resolved ? resolved.value : storedExtra?.[key]]
			}),
		)
	return {
		id: existing?.id ?? newId(),
		name: input.name?.trim() ?? existing?.name ?? "",
		notes: input.notes === undefined ? existing?.notes : input.notes.trim() || undefined,
		enabled: input.enabled ?? existing?.enabled ?? true,
		priority: input.priority ?? existing?.priority ?? 0,
		// Keep the stored key when the client omits it (it only ever sees a mask).
		apiKey: input.apiKey && input.apiKey !== SECRET_MASK
			? input.apiKey
			: existing?.apiKey ?? "",
		proxyId: input.proxyId === undefined
			? existing?.proxyId
			: input.proxyId.trim() || undefined,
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
		bindings: input.bindings ?? existing?.bindings,
		createdAt: existing?.createdAt ?? now,
		updatedAt: now,
	}
}

async function proxyBindingError(channel: Channel): Promise<string | null> {
	try {
		await getChannelProxy(channel)
		return null
	} catch (err) {
		if (err instanceof ChannelProxyConfigurationError) return err.message
		throw err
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

/**
 * Refuse a write built from a view of the channel that is no longer current.
 *
 * The CAS inside `saveChannelWithProbe` only ever guarded the probe window,
 * because the version it checked was read during the same request. That leaves
 * the admin's own read-modify-write unprotected: two admins who open the edit
 * form together both submit against whatever is stored at commit time, so the
 * slower save silently reinstates every field the other one changed — the
 * classic lost update, and invisible from both browsers since both get a 200.
 *
 * Requiring the version the client was actually shown closes that window. A
 * write with no version is refused outright rather than treated as "latest":
 * defaulting would hand back exactly the silent-overwrite behaviour this exists
 * to prevent.
 */
function staleWriteError(c: Context, supplied: string | undefined, current: string | undefined) {
	if (!supplied) {
		return c.json({
			error: {
				message: "version is required; re-read the channel and submit its current version",
				type: "invalid_request_error",
			},
		}, 400)
	}
	if (supplied !== current) {
		return c.json({
			error: {
				message:
					"channel was modified by someone else since it was loaded; reload and reapply your changes",
				type: "conflict_error",
			},
		}, 409)
	}
	return null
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
		// The list view is what the UI edits from, so each row has to carry the
		// version its form will be submitted with. `listChannels` returns values
		// only, hence the second pass for versionstamps.
		const versions = await Promise.all(channels.map((ch) => getChannelEntry(ch.id)))
		return c.json({
			channels: channels.map((ch, index) =>
				serializeChannel(ch, {
					health: healthMap.get(ch.id),
					capabilities: capsMap.get(ch.id),
					lastCheckinAt: checkinMap.get(ch.id)?.lastCheckinAt,
					balance: balanceMap.get(ch.id),
					version: versions[index].versionstamp ?? undefined,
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
		const maskedError = maskedPluginValueError(input, existing)
		if (maskedError) {
			return c.json({ error: { message: maskedError, type: "invalid_request_error" } }, 400)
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
		const bindingError = bindingsError(channel.bindings)
		if (bindingError) {
			return c.json({ error: { message: bindingError, type: "invalid_request_error" } }, 400)
		}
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
			return c.json(
				{ error: { message: transportError, type: "invalid_request_error" } },
				400,
			)
		}
		const proxyError = await proxyBindingError(channel)
		if (proxyError) {
			return c.json({ error: { message: proxyError, type: "invalid_request_error" } }, 400)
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
		const warnings = privateTargetWarnings(channel.compat)
		if (warnings.length > 0) {
			log.info("probing a private upstream target", {
				channelId: channel.id,
				warnings: warnings.length,
			})
		}
		const capabilities = await probeChannel(channel, { signal: c.req.raw.signal })
		return c.json(warnings.length > 0 ? { capabilities, warnings } : { capabilities })
	})

	app.get("/:id", async (c) => {
		const id = c.req.param("id")
		const idError = idParamError(id)
		if (idError) {
			return c.json({ error: { message: idError, type: "invalid_request_error" } }, 400)
		}
		const entry = await getChannelEntry(id)
		const channel = entry.value
		if (!channel) {
			return c.json({ error: { message: "channel not found", type: "not_found" } }, 404)
		}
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
				version: entry.versionstamp ?? undefined,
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
		const maskedError = maskedPluginValueError(input, null)
		if (maskedError) {
			return c.json({ error: { message: maskedError, type: "invalid_request_error" } }, 400)
		}
		const channel = buildChannel(input, null)
		const bindingError = bindingsError(channel.bindings)
		if (bindingError) {
			return c.json({ error: { message: bindingError, type: "invalid_request_error" } }, 400)
		}
		const recordError = channelRecordError(channel)
		if (recordError) {
			return c.json({ error: { message: recordError, type: "invalid_request_error" } }, 400)
		}
		const transportError = channelTransportConfigError(channel)
		if (transportError) {
			return c.json(
				{ error: { message: transportError, type: "invalid_request_error" } },
				400,
			)
		}
		const pluginError = pluginConfigError(channel)
		if (pluginError) {
			return c.json({ error: { message: pluginError, type: "invalid_request_error" } }, 400)
		}
		const proxyError = await proxyBindingError(channel)
		if (proxyError) {
			return c.json({ error: { message: proxyError, type: "invalid_request_error" } }, 400)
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
			// Read back the committed version so the client can immediately save
			// again without a separate refresh.
			const committed = await getChannelEntry(saved.id)
			return c.json({
				channel: serializeChannel(saved, {
					capabilities,
					version: committed.versionstamp ?? undefined,
				}),
			}, 201)
		} catch (err) {
			return validationError(c, err)
		}
	})

	app.put("/:id", async (c) => {
		const id = c.req.param("id")
		const idError = idParamError(id)
		if (idError) {
			return c.json({ error: { message: idError, type: "invalid_request_error" } }, 400)
		}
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
		// Checked before any probe or upstream call: a stale form must cost nothing.
		const stale = staleWriteError(c, input.version, existingEntry.versionstamp ?? undefined)
		if (stale) return stale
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
		const bindingError = bindingsError(channel.bindings)
		if (bindingError) {
			return c.json({ error: { message: bindingError, type: "invalid_request_error" } }, 400)
		}
		const enablesUnlimitedRetry = existing.cooldownMs !== 0 && channel.cooldownMs === 0
		const recordError = channelRecordError(channel)
		if (recordError) {
			return c.json({ error: { message: recordError, type: "invalid_request_error" } }, 400)
		}
		const maskedError = maskedPluginValueError(input, existing)
		if (maskedError) {
			return c.json({ error: { message: maskedError, type: "invalid_request_error" } }, 400)
		}
		const credentialError = pluginCredentialError(existing, input, channel)
		if (credentialError) {
			return c.json({
				error: { message: credentialError, type: "invalid_request_error" },
			}, 400)
		}
		const transportError = channelTransportConfigError(channel)
		if (transportError) {
			return c.json(
				{ error: { message: transportError, type: "invalid_request_error" } },
				400,
			)
		}
		if (pluginInputChanged(input)) {
			const pluginError = pluginConfigError(channel)
			if (pluginError) {
				return c.json(
					{ error: { message: pluginError, type: "invalid_request_error" } },
					400,
				)
			}
		}
		const proxyError = await proxyBindingError(channel)
		if (proxyError) {
			return c.json({ error: { message: proxyError, type: "invalid_request_error" } }, 400)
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
			// A newly enabled zero-cooldown policy must take effect immediately, even
			// when an older policy left this channel in cooldown/dead. Redemption is
			// not recorded as an upstream success.
			if (enablesUnlimitedRetry) await redeemHealth(channel)
			const [health, capabilities, checkin, balance, committed] = await Promise.all([
				getHealth(id),
				getCapabilities(id),
				getCheckinState(id),
				getBalanceSnapshot(id),
				getChannelEntry(id),
			])
			log.info("channel metadata updated", { channelId: id })
			return c.json({
				channel: serializeChannel(channel, {
					health: health ?? undefined,
					capabilities: capabilities ?? undefined,
					lastCheckinAt: checkin?.lastCheckinAt,
					balance: balance ?? undefined,
					version: committed.versionstamp ?? undefined,
				}),
			})
		}
		try {
			const { channel: saved, capabilities } = await saveChannelWithProbe(channel, {
				signal: c.req.raw.signal,
				expectedVersionstamp: existingEntry.versionstamp,
			})
			const committed = await getChannelEntry(saved.id)
			return c.json({
				channel: serializeChannel(saved, {
					capabilities,
					version: committed.versionstamp ?? undefined,
				}),
			})
		} catch (err) {
			return validationError(c, err)
		}
	})

	app.delete("/:id", async (c) => {
		const id = c.req.param("id")
		const idError = idParamError(id)
		if (idError) {
			return c.json({ error: { message: idError, type: "invalid_request_error" } }, 400)
		}
		const existingEntry = await getChannelEntry(id)
		if (!existingEntry.value) {
			return c.json({ error: { message: "channel not found", type: "not_found" } }, 404)
		}
		// Deleting is a write like any other: doing it from a stale view discards
		// whatever another admin changed in the meantime, with no way to recover it.
		const supplied = c.req.query("version")
		const stale = staleWriteError(c, supplied, existingEntry.versionstamp ?? undefined)
		if (stale) return stale
		const deleted = await deleteChannelIfCurrent(id, existingEntry.versionstamp!)
		if (!deleted) return validationError(c, new ChannelWriteConflictError(id))
		invalidateModelCatalog()
		log.info("channel deleted", { channelId: id })
		return c.json({ ok: true })
	})

	// Operator-forced recovery. Unlike a probe, redemption does not contact the
	// upstream: it clears every protocol-scoped bench immediately and lets the
	// next real request provide the authoritative health signal.
	app.post("/:id/redeem", async (c) => {
		const id = c.req.param("id")
		const idError = idParamError(id)
		if (idError) {
			return c.json({ error: { message: idError, type: "invalid_request_error" } }, 400)
		}
		const channel = await getChannel(id)
		if (!channel) {
			return c.json({ error: { message: "channel not found", type: "not_found" } }, 404)
		}

		const protocols = healthProtocols(channel)
		await redeemHealth(channel)
		const [current, health, capabilities, checkin, balance] = await Promise.all([
			getChannelEntry(id),
			getHealth(id),
			getCapabilities(id),
			getCheckinState(id),
			getBalanceSnapshot(id),
		])
		if (!current.value) {
			return c.json(
				{ error: { message: "channel was deleted during redemption", type: "not_found" } },
				404,
			)
		}
		log.info("channel health redeemed", { channelId: id, protocols })
		return c.json({
			channel: serializeChannel(current.value, {
				health: health ?? undefined,
				capabilities: capabilities ?? undefined,
				lastCheckinAt: checkin?.lastCheckinAt,
				balance: balance ?? undefined,
				version: current.versionstamp ?? undefined,
			}),
		})
	})

	// Manual re-probe (recovery / capability refresh) without changing config.
	app.post("/:id/probe", async (c) => {
		const id = c.req.param("id")
		const idError = idParamError(id)
		if (idError) {
			return c.json({ error: { message: idError, type: "invalid_request_error" } }, 400)
		}
		const channel = await getChannel(id)
		if (!channel) {
			return c.json({ error: { message: "channel not found", type: "not_found" } }, 404)
		}
		const proxyError = await proxyBindingError(channel)
		if (proxyError) {
			return c.json({ error: { message: proxyError, type: "invalid_request_error" } }, 400)
		}
		await probeOne(channel, probeChannel, { signal: c.req.raw.signal })
		const [current, health, capabilities, checkin, balance] = await Promise.all([
			getChannelEntry(id),
			getHealth(id),
			getCapabilities(id),
			getCheckinState(id),
			getBalanceSnapshot(id),
		])
		if (!current.value) {
			return c.json(
				{ error: { message: "channel was deleted during probe", type: "not_found" } },
				404,
			)
		}
		return c.json({
			channel: serializeChannel(current.value, {
				health: health ?? undefined,
				capabilities: capabilities ?? undefined,
				lastCheckinAt: checkin?.lastCheckinAt,
				balance: balance ?? undefined,
				version: current.versionstamp ?? undefined,
			}),
		})
	})
	return app
}
