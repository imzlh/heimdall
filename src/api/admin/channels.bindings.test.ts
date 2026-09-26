import { assertEquals, assertStringIncludes } from "@std/assert"
import { createChannelsApp } from "./channels.ts"

function baseBody(bindings: unknown) {
	return {
		name: "binding validation",
		apiKey: "key",
		compat: { openai: { baseUrl: "https://provider.example", models: ["m"] } },
		bindings,
	}
}

Deno.test("channel API rejects malformed plugin binding collections before probing", async () => {
	const response = await createChannelsApp().request("/", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(baseBody({ middleware: { pluginId: "not-an-array" } })),
	})
	assertEquals(response.status, 400)
	assertEquals((await response.json()).error.message, "bindings.middleware must be an array")
})

Deno.test("channel API enforces the binding role declared by each collection", async () => {
	const response = await createChannelsApp().request("/", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(baseBody({
			middleware: [{ pluginId: "signed", role: "account", config: {} }],
		})),
	})
	assertEquals(response.status, 400)
	assertEquals(
		(await response.json()).error.message,
		"bindings.middleware[0].role must be middleware",
	)
})

Deno.test("channel API bounds binding configuration before touching the network", async () => {
	const response = await createChannelsApp().request("/", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(baseBody({
			middleware: [{ pluginId: "large", config: { payload: "x".repeat(9_000) } }],
		})),
	})
	assertEquals(response.status, 400)
	assertStringIncludes(
		(await response.json()).error.message,
		"bindings.middleware[0].config is too large",
	)
})
