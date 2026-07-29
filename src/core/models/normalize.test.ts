import { assertEquals, assertThrows } from "@std/assert"
import { MAX_MODEL_ID_CHARS } from "../../config/constants.ts"
import { normalizeModelId, normalizeModelIds } from "./normalize.ts"

Deno.test("model ids are trimmed, length-bounded, deduplicated, and count-bounded", () => {
	assertEquals(normalizeModelId("  gpt-test  "), "gpt-test")
	assertEquals(normalizeModelId("x".repeat(MAX_MODEL_ID_CHARS)), "x".repeat(MAX_MODEL_ID_CHARS))
	assertEquals(normalizeModelId("x".repeat(MAX_MODEL_ID_CHARS + 1)), undefined)
	assertEquals(normalizeModelIds([" a ", "a", "x".repeat(MAX_MODEL_ID_CHARS + 1), "b"], 2), [
		"a",
		"b",
	])
	assertEquals(normalizeModelIds(["a"], 0), [])
	assertThrows(() => normalizeModelIds([], -1), RangeError)
})
