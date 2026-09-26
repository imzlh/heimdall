import type { Channel } from "../../types/channel.ts"
import type { ChannelCapabilities } from "../../types/capability.ts"
import type { ChannelHealth } from "../../types/stats.ts"
import type { BalanceSnapshot, FieldDef } from "../../types/plugin.ts"
import { getPlugin } from "../../plugins/registry.ts"

/**
 * Admin serialization never returns a reusable credential. Password-shaped
 * plugin fields are masked and update handlers interpret the same mask as
 * "preserve the stored value".
 *
 * Redaction is fail-closed. Two cases used to leak plaintext:
 *   - An unknown plugin (uninstalled/renamed while channels kept their old
 *     `pluginExtra`) left only a key-name regex between a stored secret and the
 *     response. Key names are attacker-chosen data, not a security boundary, so
 *     every value of an unknown plugin is masked instead of guessed at.
 *   - Credentials embedded in `*_url` fields (`?token=...`, `user:pass@host`)
 *     were echoed verbatim. URL-shaped values keep only origin + path so the
 *     target stays recognizable in the UI while the secret parts are masked.
 */

export const SECRET_MASK = "••••••••"

/**
 * Field names whose value is treated as a credential regardless of the declared
 * field type. Deliberately excludes bare `auth`/`key` so legitimate config such
 * as `auth_mode`, `header_name`, or `success_keyword` stays visible; `auth` only
 * matches when paired with a secret-bearing suffix (`auth_token`, `auth_value`).
 */
export const PLUGIN_SECRET_KEY_RE =
	/(?:password|passwd|pass|passphrase|secret|token|cookie|credential|session|bearer|signature|api[_-]?key|private[_-]?key|access[_-]?key|auth[_-]?(?:token|value|header|key|secret))/i

const PLUGIN_URL_KEY_RE = /(?:^|[_-])(?:url|uri|endpoint)(?:$|[_-])/i

/** `checkinUrl` -> `checkin_Url` so camelCase keys match the snake_case regexes. */
export function normalizedPluginKey(key: string): string {
	return key.replace(/([a-z])([A-Z])/g, "$1_$2")
}

export function isPluginSecretKey(key: string): boolean {
	return PLUGIN_SECRET_KEY_RE.test(normalizedPluginKey(key))
}

export function isPluginUrlKey(key: string): boolean {
	return PLUGIN_URL_KEY_RE.test(normalizedPluginKey(key))
}

/**
 * Strip credentials from a URL while keeping it identifiable: `origin + path`
 * survive, `user:pass@` and secret-shaped query values are masked, and any
 * fragment is dropped (implicit-flow tokens live there). Returns null when the
 * value is not an absolute http(s) URL, so callers can fall back to their own
 * redaction policy.
 */
export function maskUrlCredentials(value: string): string | null {
	let url: URL
	try {
		url = new URL(value)
	} catch {
		return null
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return null

	const hadUserInfo = Boolean(url.username || url.password)
	const hadHash = url.hash.length > 0
	// The query is rewritten textually rather than through URLSearchParams: the
	// latter would percent-encode the bullet mask into noise and reorder pairs.
	let maskedQuery = false
	const query = url.search.slice(1)
	const maskedSearch = query
		.split("&")
		.map((pair) => {
			if (!pair) return pair
			const eq = pair.indexOf("=")
			const rawKey = eq === -1 ? pair : pair.slice(0, eq)
			let key = rawKey.replace(/\+/g, " ")
			try {
				key = decodeURIComponent(key)
			} catch {
				// Malformed escape: fall through and match on the raw key.
			}
			if (!isPluginSecretKey(key)) return pair
			maskedQuery = true
			return `${rawKey}=${SECRET_MASK}`
		})
		.join("&")

	// Nothing sensitive present: return the value verbatim so URL normalization
	// (e.g. an appended trailing slash) never rewrites stored config.
	if (!hadUserInfo && !maskedQuery && !hadHash) return value
	const userInfo = hadUserInfo ? `${SECRET_MASK}@` : ""
	const search = maskedSearch ? `?${maskedSearch}` : ""
	return `${url.protocol}//${userInfo}${url.host}${url.pathname}${search}`
}

/**
 * Redact a channel's `pluginExtra` for display. Shared with the write path so
 * "what the admin was shown" and "what may be interpreted as unchanged" can
 * never drift apart.
 */
export function redactPluginExtra(
	extra: Record<string, unknown>,
	fields: FieldDef[] | undefined,
): Record<string, unknown> {
	const out: Record<string, unknown> = { ...extra }
	// Unknown plugin: no field schema to trust, so mask every populated value
	// rather than inferring sensitivity from key names.
	const unknownPlugin = fields === undefined
	const secretFields = new Set(
		(fields ?? []).filter((field) => field.type === "password").map((field) => field.key),
	)
	for (const key of Object.keys(out)) {
		const value = out[key]
		if (value === undefined || value === null || value === "") continue
		if (unknownPlugin || secretFields.has(key) || isPluginSecretKey(key)) {
			out[key] = SECRET_MASK
			continue
		}
		if (typeof value === "string") {
			const masked = maskUrlCredentials(value)
			if (masked !== null) out[key] = masked
		}
	}
	return out
}

export interface SerializedChannel {
	id: string
	/**
	 * KV version of the record this view was built from, echoed back on write so
	 * the store can reject a stale read-modify-write.
	 *
	 * Optional because a version is only meaningful for a persisted record: it is
	 * absent when a channel is serialized outside a committed read (and a write
	 * that omits it is refused rather than silently applied).
	 */
	version?: string
	name: string
	notes?: string
	enabled: boolean
	priority: number
	hasApiKey: boolean
	apiKeyMasked?: string
	proxyId?: string
	compat: Channel["compat"]
	modelMap?: Record<string, string>
	cooldownMs?: number
	treat401AsCooldown?: boolean
	pluginId?: string
	pluginExtra?: Record<string, unknown>
	checkinEnabled?: boolean
	bindings?: Channel["bindings"]
	createdAt: string
	updatedAt: string
	health?: ChannelHealth
	capabilities?: ChannelCapabilities
	lastCheckinAt?: number
	balance?: BalanceSnapshot
}

export function serializeChannel(
	channel: Channel,
	extras: {
		health?: ChannelHealth
		capabilities?: ChannelCapabilities
		lastCheckinAt?: number
		balance?: BalanceSnapshot
		version?: string
	} = {},
): SerializedChannel {
	const plugin = getPlugin(channel.pluginId)
	const pluginExtra = channel.pluginExtra
		? redactPluginExtra(channel.pluginExtra, plugin?.fields)
		: undefined
	return {
		id: channel.id,
		version: extras.version,
		name: channel.name,
		notes: channel.notes,
		enabled: channel.enabled,
		priority: channel.priority,
		hasApiKey: channel.apiKey.length > 0,
		apiKeyMasked: channel.apiKey ? SECRET_MASK : undefined,
		proxyId: channel.proxyId,
		compat: channel.compat,
		modelMap: channel.modelMap,
		cooldownMs: channel.cooldownMs,
		treat401AsCooldown: channel.treat401AsCooldown,
		pluginId: channel.pluginId,
		pluginExtra,
		checkinEnabled: channel.checkinEnabled,
		bindings: channel.bindings,
		createdAt: channel.createdAt,
		updatedAt: channel.updatedAt,
		health: extras.health,
		capabilities: extras.capabilities,
		lastCheckinAt: extras.lastCheckinAt,
		balance: extras.balance?.channelUpdatedAt === channel.updatedAt
			? extras.balance
			: undefined,
	}
}
