/** Stable id generation. */

export function newId(prefix = "ch"): string {
	const raw = crypto.randomUUID().replace(/-/g, "").slice(0, 12)
	return `${prefix}_${raw}`
}
