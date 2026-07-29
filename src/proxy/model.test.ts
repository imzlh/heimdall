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
