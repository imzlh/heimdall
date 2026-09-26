import { assertEquals, assertThrows } from "@std/assert"
import {
	getBusinessCapability,
	invokeBusinessCapability,
	listBusinessCapabilities,
	registerBusinessCapability,
	unregisterBusinessCapability,
} from "./registry.ts"

Deno.test("business registry exposes a registered capability by id and role", () => {
	const id = `tool.test-${crypto.randomUUID()}`
	registerBusinessCapability({
		id,
		role: "tool",
		invoke: async (input) => input,
	})
	assertEquals(getBusinessCapability(id)?.id, id)
	assertEquals(listBusinessCapabilities("tool").some((item) => item.id === id), true)
})

Deno.test("business registry rejects duplicate capability ids", () => {
	const id = `audit.test-${crypto.randomUUID()}`
	const capability = {
		id,
		role: "audit" as const,
		invoke: async () => undefined,
	}
	registerBusinessCapability(capability)
	assertThrows(
		() => registerBusinessCapability(capability),
		TypeError,
		"duplicate business capability id",
	)
})

Deno.test("business registry aggregates capability presentation validation errors", () => {
	assertThrows(
		() =>
			registerBusinessCapability({
				id: `operation.invalid-${crypto.randomUUID()}`,
				role: "operation",
				title: " ",
				channelAction: {
					icon: "Invalid Icon",
					danger: "yes" as unknown as boolean,
				},
				invoke: async () => undefined,
			}),
		TypeError,
		"capability title must be a non-empty string; channel action title is required; channel action icon is invalid; channel action danger flag must be a boolean",
	)
})

Deno.test("business registry unregisters a capability for plugin unload", () => {
	const id = `operation.unload-${crypto.randomUUID()}`
	registerBusinessCapability({
		id,
		role: "operation",
		invoke: async () => undefined,
	})
	assertEquals(unregisterBusinessCapability(id), true)
	assertEquals(getBusinessCapability(id), undefined)
	assertEquals(unregisterBusinessCapability(id), false)
})

Deno.test("business capability invocation uses the registered active-path implementation", async () => {
	const id = `operation.active-${crypto.randomUUID()}`
	registerBusinessCapability({
		id,
		role: "operation",
		invoke: (input: { value: string }) => Promise.resolve(`plugin:${input.value}`),
	})
	const result = await invokeBusinessCapability(
		id,
		{ value: "ok" },
		{ deadline: Date.now() + 1_000 },
		(input) => `fallback:${input.value}`,
	)
	assertEquals(result, "plugin:ok")
})

Deno.test("business capability invocation preserves the legacy fallback", async () => {
	const result = await invokeBusinessCapability(
		`operation.missing-${crypto.randomUUID()}`,
		{ value: "ok" },
		{ deadline: Date.now() + 1_000 },
		(input) => `fallback:${input.value}`,
	)
	assertEquals(result, "fallback:ok")
})
