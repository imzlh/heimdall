import { assertEquals } from "@std/assert"
import { recordRequest } from "../../../src/services/logger.ts"
import { AUDIT_REQUEST_CAPABILITY_ID } from "./audit.ts"
import { registerBusinessCapability, unregisterBusinessCapability } from "./registry.ts"

Deno.test("completed requests reach the registered audit sink", async () => {
	unregisterBusinessCapability(AUDIT_REQUEST_CAPABILITY_ID)
	const records: unknown[] = []
	registerBusinessCapability({
		id: AUDIT_REQUEST_CAPABILITY_ID,
		role: "audit",
		invoke: async (input) => {
			records.push(input)
		},
	})

	try {
		recordRequest({
			ts: 123,
			method: "POST",
			path: "/v1/chat/completions",
			status: 200,
			durationMs: 25,
			model: "test-model",
		})
		await Promise.resolve()
		await Promise.resolve()

		assertEquals(records, [{
			ts: 123,
			method: "POST",
			path: "/v1/chat/completions",
			status: 200,
			durationMs: 25,
			channelId: undefined,
			channelName: undefined,
			model: "test-model",
			requestedModel: undefined,
		}])
	} finally {
		unregisterBusinessCapability(AUDIT_REQUEST_CAPABILITY_ID)
	}
})

Deno.test("audit sink failures do not escape the core request path", async () => {
	unregisterBusinessCapability(AUDIT_REQUEST_CAPABILITY_ID)
	registerBusinessCapability({
		id: AUDIT_REQUEST_CAPABILITY_ID,
		role: "audit",
		invoke: () => Promise.reject(new Error("audit unavailable")),
	})

	try {
		recordRequest({
			ts: 456,
			method: "GET",
			path: "/v1/models",
			status: 200,
			durationMs: 1,
		})
		await Promise.resolve()
		await Promise.resolve()
	} finally {
		unregisterBusinessCapability(AUDIT_REQUEST_CAPABILITY_ID)
	}
})
