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
		const parsed: unknown = JSON.parse(text)
		// JSON primitives and arrays are valid JSON, but they are not request
		// envelopes. Treat them as model-less instead of dereferencing `null` or
		// pretending an array is a provider request object.
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined
		// A successfully parsed request has exactly one authoritative model field:
		// the top-level one. Falling through to the tolerant regex here allowed a
		// nested metadata/tool object (or even a string value containing
		// `\"model\": ...`) to choose the upstream when the real field was absent or
		// invalid.
		return normalizeModelId((parsed as { model?: unknown }).model)
	} catch {
		// not valid JSON — fall back to a tolerant scan below
	}
	const m = /"model"\s*:\s*"([^"]+)"/.exec(text)
	return normalizeModelId(m?.[1])
}
import { normalizeModelId } from "../core/models/normalize.ts"
