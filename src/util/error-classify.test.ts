import { assertEquals } from "@std/assert"
import { isRateLimitErrorMessage, isTransientErrorMessage } from "./error-classify.ts"

Deno.test("transient upstream availability errors are resumable", () => {
	assertEquals(
		isTransientErrorMessage("upstream stream error: Upstream service temporarily unavailable"),
		true,
	)
	assertEquals(isTransientErrorMessage("upstream returned HTTP 503"), true)
	assertEquals(isTransientErrorMessage("invalid upstream stream event"), false)
})

Deno.test("rate-limit classification remains separate", () => {
	assertEquals(isRateLimitErrorMessage("upstream stream error: quota exhausted"), true)
	assertEquals(isTransientErrorMessage("upstream stream error: quota exhausted"), false)
})
