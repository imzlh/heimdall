/** Stable id generation. */

export function newId(prefix = "ch"): string {
	const raw = crypto.randomUUID().replace(/-/g, "").slice(0, 12)
	return `${prefix}_${raw}`
}

/** Generate a high-entropy credential for clients calling the public gateway. */
export function newProxyApiKey(): string {
	return `sk-${crypto.randomUUID().replace(/-/g, "")}${crypto.randomUUID().replace(/-/g, "")}`
}
