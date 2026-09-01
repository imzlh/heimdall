import { assertEquals } from "@std/assert"
import { MAX_MODEL_ID_CHARS } from "../config/constants.ts"
import { extractModel } from "./model.ts"

Deno.test("extractModel rejects oversized ids from JSON and tolerant fallback parsing", () => {
	const valid = "m".repeat(MAX_MODEL_ID_CHARS)
	const oversized = "m".repeat(MAX_MODEL_ID_CHARS + 1)
	assertEquals(extractModel(JSON.stringify({ model: `  ${valid}  ` })), valid)
	assertEquals(extractModel(JSON.stringify({ model: oversized })), undefined)
	assertEquals(extractModel(`not-json { "model": "${oversized}" }`), undefined)
})

Deno.test("extractModel never promotes a nested field from a valid JSON request", () => {
	assertEquals(extractModel(JSON.stringify({ metadata: { model: "nested-model" } })), undefined)
	assertEquals(
		extractModel(JSON.stringify({ model: 42, metadata: { model: "nested-model" } })),
		undefined,
	)
	assertEquals(
		extractModel(JSON.stringify({ prompt: 'example: "model": "text-model"' })),
		undefined,
	)

	// The deliberately tolerant recovery path still applies when the JSON itself
	// is incomplete, for callers that use this helper outside strict request
	// parsing.
	assertEquals(extractModel('not-json { "model": "fallback-model"'), "fallback-model")
})
