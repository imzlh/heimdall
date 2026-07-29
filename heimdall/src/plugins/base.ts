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
	return String(v).trim()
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
 * Validate `extra` against a plugin's field defs. Returns a list of human
 * messages (empty == valid) so the admin API can surface them as a 400.
 */
export function validateExtra(fields: FieldDef[], extra: Record<string, unknown>): string[] {
	const errors: string[] = []
	for (const f of fields) {
		if (!f.required) continue
		const v = extra[f.key]
		if (v === undefined || v === null || String(v).trim() === "") {
			errors.push(`${f.label} (${f.key}) is required`)
		}
	}
	return errors
}
