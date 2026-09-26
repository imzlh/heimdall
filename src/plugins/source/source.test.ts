import { assert, assertEquals } from "@std/assert"
import { createDirectFixtureSource, replayableByteRequest } from "./index.ts"

Deno.test("ReplayableRequest returns an independent byte body for every attempt", async () => {
	const request = replayableByteRequest({
		method: "POST",
		url: new URL("https://provider.example/v1/chat/completions"),
		body: new Uint8Array([1, 2, 3]),
	})
	const first = await request.bodyFactory()
	const second = await request.bodyFactory()
	assert(first instanceof Uint8Array)
	assert(second instanceof Uint8Array)
	assert(first !== second)
	first[0] = 9
	assertEquals(second, new Uint8Array([1, 2, 3]))
})

Deno.test("direct fixture source returns data without performing an HTTP request", async () => {
	const originalFetch = globalThis.fetch
	let fetches = 0
	globalThis.fetch = (() => {
		fetches++
		throw new Error("network access is forbidden")
	}) as typeof fetch
	try {
		const source = createDirectFixtureSource({
			response: { choices: [{ message: { role: "assistant", content: "fixture" } }] },
		})
		const outcome = await source.execute({
			inbound: {
				endpoint: "openai.chat",
				method: "POST",
				search: "",
				headers: new Headers(),
				bodyBytes: null,
				model: "fixture-model",
				stream: false,
			},
			route: undefined as never,
		})
		assertEquals(outcome.kind, "success")
		if (outcome.kind === "success") {
			assertEquals(await outcome.response.json(), {
				choices: [{ message: { role: "assistant", content: "fixture" } }],
			})
		}
		assertEquals(fetches, 0)
	} finally {
		globalThis.fetch = originalFetch
	}
})
