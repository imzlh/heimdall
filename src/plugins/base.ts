import type { FieldDef } from "../types/plugin.ts"

/**
 * Shared plugin helpers. Re-exports the plugin types so individual plugins can
 * import everything from one place, and provides small accessors for reading
 * validated `extra` config without scattering `String(x ?? "")` everywhere.
 */

export type {
	BalanceInfo,
	CheckinResult,
	FieldDef,
	Plugin,
	PluginContext,
	ProbeResult,
} from "../types/plugin.ts"

/** Read a string field from `extra`, trimmed, with an optional default. */
export function getStr(extra: Record<string, unknown>, key: string, fallback = ""): string {
	const v = extra[key]
	if (v === undefined || v === null) return fallback
	return String(v).trim() || fallback
}

/** Read a numeric field from `extra`, with a default when missing/invalid. */
export function getNum(extra: Record<string, unknown>, key: string, fallback: number): number {
	const raw = getStr(extra, key)
	if (!raw) return fallback
	const n = Number(raw)
	return Number.isFinite(n) ? n : fallback
}

/** Strip trailing slashes (and a trailing `/v1`) from a base URL. */
export function normalizeBase(url: string): string {
	return url.replace(/\/+$/, "").replace(/\/v1$/, "")
}

/**
 * Resolve a plugin-configured URL against the channel base URL and enforce that
 * it stays on the same origin. Credential-bearing plugin requests (cookie,
 * token, API key, custom header) must never cross an origin boundary, mirroring
 * `custom-health-probe` and `custom-model-discovery`. Relative URLs resolve
 * against the base; embedded credentials, fragments, and non-http(s) schemes
 * are rejected. `label` names the offending field in error messages.
 */
export function resolveSameOriginUrl(
	raw: string,
	baseUrl: string | undefined,
	label: string,
): URL {
	if (!baseUrl) throw new Error(`channel has no base URL for ${label}`)
	let base: URL
	let url: URL
	try {
		base = new URL(baseUrl)
		url = new URL(raw, base)
	} catch {
		throw new Error(`${label} is invalid`)
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new Error(`${label} must use http or https`)
	}
	if (url.username || url.password || url.hash) {
		throw new Error(`${label} must not contain credentials or a fragment`)
	}
	if (url.origin !== base.origin) {
		throw new Error(`${label} must use the channel base URL origin`)
	}
	return url
}

/**
 * Validate `extra` against a plugin's field defs. Returns a list of human
 * messages (empty == valid) so the admin API can surface them as a 400.
 */
export function validateExtra(fields: FieldDef[], extra: Record<string, unknown>): string[] {
	const errors: string[] = []
	for (const f of fields) {
		const v = extra[f.key]
		const missing = v === undefined || v === null || String(v).trim() === ""
		if (f.required && missing) {
			errors.push(`${f.label} (${f.key}) is required`)
			continue
		}
		if (missing) continue
		if ((f.type === "text" || f.type === "password") && typeof v !== "string") {
			errors.push(`${f.label} (${f.key}) must be a string`)
		} else if (f.type === "number" && (typeof v !== "number" || !Number.isFinite(v))) {
			errors.push(`${f.label} (${f.key}) must be a number`)
		} else if (f.type === "boolean" && typeof v !== "boolean") {
			errors.push(`${f.label} (${f.key}) must be a boolean`)
		} else if (f.type === "select" && !f.options?.some((option) => option.value === v)) {
			errors.push(`${f.label} (${f.key}) has an invalid option`)
		}
	}
	return errors
}
