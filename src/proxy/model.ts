/**
 * Extract the requested model id from a request body.
 *
 * FIX: the legacy implementation only decoded the first 512 bytes and regex-
 * scanned for "model", which silently missed the field whenever a large value
 * (e.g. a long system prompt or base64 image) preceded it in the JSON. We now
 * parse the full body and fall back to a regex only for non-JSON or truncated
 * bodies.
 */
export function extractModel(body: Uint8Array | string | null | undefined): string | undefined {
	if (!body) return undefined
	const text = typeof body === "string" ? body : new TextDecoder().decode(body)
	if (text.trim() === "") return undefined
	try {
		const obj = JSON.parse(text) as { model?: unknown }
		const model = normalizeModelId(obj.model)
		if (model) return model
	} catch {
		// not valid JSON — fall back to a tolerant scan below
	}
	const m = /"model"\s*:\s*"([^"]+)"/.exec(text)
	return normalizeModelId(m?.[1])
}
import { normalizeModelId } from "../core/models/normalize.ts"
