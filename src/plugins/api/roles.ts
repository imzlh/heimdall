/** Stable roles exposed by the in-process plugin API. */
export const PLUGIN_ROLES = [
	"protocol",
	"source",
	"middleware",
	"discovery",
	"health",
	"account",
	"operation",
	"tool",
	"ui",
	"authentication",
	"rate-limit",
	"catalog",
	"audit",
	"notification",
	"storage",
] as const

export type PluginRole = typeof PLUGIN_ROLES[number]

export function isPluginRole(value: unknown): value is PluginRole {
	return typeof value === "string" && (PLUGIN_ROLES as readonly string[]).includes(value)
}
