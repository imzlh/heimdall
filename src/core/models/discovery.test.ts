import { assertEquals } from "@std/assert"
import type { Channel } from "../../types/channel.ts"
import { channelModels, toAnthropicModelList, toOpenAIModelList } from "./discovery.ts"

function channel(partial: Partial<Channel>): Channel {
	return {
		id: "c1",
		name: "test",
		enabled: true,
		priority: 0,
		apiKey: "sk-test",
		compat: {},
		createdAt: "",
		updatedAt: "",
		...partial,
	}
}

Deno.test("channelModels exposes requestable model aliases only", () => {
	const ch = channel({
		compat: { openai: { baseUrl: "https://x", models: ["provider-model"] } },
		modelMap: { friendly: "provider-model", dangling: "missing-model" },
	})

	assertEquals(channelModels(ch, undefined).sort(), ["friendly", "provider-model"])
})

Deno.test("toOpenAIModelList emits the OpenAI catalog shape", () => {
	assertEquals(toOpenAIModelList(["a", "b"]), {
		object: "list",
		data: [
			{ id: "a", object: "model", created: 0, owned_by: "heimdall" },
			{ id: "b", object: "model", created: 0, owned_by: "heimdall" },
		],
	})
})

Deno.test("toOpenAIModelList keeps an empty catalog well-formed", () => {
	// An empty catalog is a valid state (no enabled channel serves anything), so
	// the listing must still parse as a listing rather than omitting `data`.
	assertEquals(toOpenAIModelList([]), { object: "list", data: [] })
})

Deno.test("toAnthropicModelList emits the Anthropic catalog shape", () => {
	assertEquals(toAnthropicModelList(["claude-3-5-sonnet", "claude-3-opus"]), {
		data: [
			{
				id: "claude-3-5-sonnet",
				type: "model",
				display_name: "claude-3-5-sonnet",
				created_at: "1970-01-01T00:00:00Z",
			},
			{
				id: "claude-3-opus",
				type: "model",
				display_name: "claude-3-opus",
				created_at: "1970-01-01T00:00:00Z",
			},
		],
		has_more: false,
		first_id: "claude-3-5-sonnet",
		last_id: "claude-3-opus",
	})
})

Deno.test("toAnthropicModelList keeps an empty catalog well-formed", () => {
	// Null cursors rather than "" — an empty string round-trips as a real cursor
	// and would make a paginating client ask for a page that cannot exist.
	assertEquals(toAnthropicModelList([]), {
		data: [],
		has_more: false,
		first_id: null,
		last_id: null,
	})
})

Deno.test("toAnthropicModelList cursors bracket the returned page", () => {
	for (const models of [["only"], ["a", "b"], ["a", "b", "c"]]) {
		const listing = toAnthropicModelList(models)
		assertEquals(listing.data.map((entry) => entry.id), models)
		// The reported range must describe exactly what was returned, otherwise a
		// client resuming from `last_id` skips or repeats entries.
		assertEquals(listing.first_id, models[0])
		assertEquals(listing.last_id, models[models.length - 1])
		// Nothing is sliced off, so claiming another page exists would loop a
		// paginating client over the same body.
		assertEquals(listing.has_more, false)
	}
})

Deno.test("toAnthropicModelList preserves catalog order and duplicates nothing", () => {
	const models = ["z-model", "a-model"]
	assertEquals(toAnthropicModelList(models).data.map((entry) => entry.id), models)
})
