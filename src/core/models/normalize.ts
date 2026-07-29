import { MAX_MODEL_ID_CHARS, MAX_MODELS_PER_CHANNEL } from "../../config/constants.ts"

/** Normalize one model id without truncating it into a potentially different id. */
export function normalizeModelId(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined
	const model = value.trim()
	return model.length > 0 && model.length <= MAX_MODEL_ID_CHARS ? model : undefined
}

/** Deduplicate and bound an untrusted/manual model list. */
export function normalizeModelIds(
	values: Iterable<unknown>,
	limit = MAX_MODELS_PER_CHANNEL,
): string[] {
	if (!Number.isSafeInteger(limit) || limit < 0) {
		throw new RangeError("model limit must be non-negative")
	}
	if (limit === 0) return []
	const models = new Set<string>()
	for (const value of values) {
		const model = normalizeModelId(value)
		if (!model) continue
		models.add(model)
		if (models.size >= limit) break
	}
	return [...models]
}
