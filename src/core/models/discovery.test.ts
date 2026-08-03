import { assertEquals } from "@std/assert"
import type { Channel } from "../../types/channel.ts"
import type { ChannelCapabilities, ProbedProtocol } from "../../types/capability.ts"
import {
	buildModelCatalog,
	channelModels,
	toAnthropicModelList,
	toOpenAIModelList,
} from "./discovery.ts"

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

function probed(p: Partial<ProbedProtocol>): ProbedProtocol {
	return { reachable: true, endpoints: {}, ...p }
}

function caps(partial: Partial<ChannelCapabilities>): ChannelCapabilities {
	return { probedAt: 0, ...partial }
}

/** An OpenAI channel serving `models`, with the given endpoint/probe state. */
function openaiChannel(
	id: string,
	models: string[],
	probe: Partial<ProbedProtocol> = {},
): { channel: Channel; caps: ChannelCapabilities } {
	return {
		channel: channel({ id, compat: { openai: { baseUrl: `https://${id}.example` } } }),
		caps: caps({
			openai: probed({ endpoints: { models: true, chat: true }, models, ...probe }),
		}),
	}
}

function catalogOf(
	entries: Array<{ channel: Channel; caps: ChannelCapabilities | undefined }>,
) {
	const map = new Map<string, ChannelCapabilities>()
	for (const entry of entries) {
		if (entry.caps) map.set(entry.channel.id, entry.caps)
	}
	return buildModelCatalog(entries.map((entry) => entry.channel), map)
}

Deno.test("channelModels exposes requestable model aliases only", () => {
	const ch = channel({
		compat: { openai: { baseUrl: "https://x", models: ["provider-model"] } },
		modelMap: { friendly: "provider-model", dangling: "missing-model" },
	})

	assertEquals(channelModels(ch, undefined).sort(), ["friendly", "provider-model"])
})

// --- reachability filtering -------------------------------------------------

Deno.test("catalog omits models of a channel the probe marked unreachable", () => {
	const healthy = openaiChannel("healthy", ["good-model"])
	const broken = openaiChannel("broken", ["dead-model"], {
		reachable: false,
		error: "upstream authentication rejected",
	})

	const catalog = catalogOf([healthy, broken])
	// Routing refuses the unreachable channel, so advertising its model would
	// promise a listing entry that answers 503 on every request.
	assertEquals(catalog.public, ["good-model"])
	// The admin view is a diagnostic surface: an operator investigating a failing
	// channel still needs to see what it claims to serve.
	assertEquals(catalog.admin, ["dead-model", "good-model"])
})

Deno.test("an unprobed channel stays listed", () => {
	// No snapshot means "never probed", not "known bad". Dropping these would
	// blank the catalogue for a channel saved before any probe had run.
	const catalog = catalogOf([{
		channel: channel({ compat: { openai: { baseUrl: "https://x", models: ["m1"] } } }),
		caps: undefined,
	}])
	assertEquals(catalog.public, ["m1"])
})

Deno.test("reachability is protocol-scoped within one channel", () => {
	const ch = channel({
		compat: {
			openai: { baseUrl: "https://oa.example" },
			anthropic: { baseUrl: "https://an.example" },
		},
	})
	const entry = {
		channel: ch,
		caps: caps({
			openai: probed({ endpoints: { models: true, chat: true }, models: ["oa-model"] }),
			anthropic: probed({
				reachable: false,
				endpoints: { models: true, messages: true },
				models: ["an-model"],
			}),
		}),
	}
	// A healthy sibling must not carry a failed protocol's models into the
	// catalogue, and a failed protocol must not suppress the healthy one's.
	assertEquals(catalogOf([entry]).public, ["oa-model"])
})

Deno.test("disabled channels stay out of the public catalog but remain in admin", () => {
	const enabled = openaiChannel("on", ["live-model"])
	const disabled = openaiChannel("off", ["shelved-model"])
	disabled.channel = { ...disabled.channel, enabled: false }

	const catalog = catalogOf([enabled, disabled])
	assertEquals(catalog.public, ["live-model"])
	assertEquals(catalog.admin, ["live-model", "shelved-model"])
})

// --- the safety valve -------------------------------------------------------

Deno.test("filtering that would empty a non-empty catalog serves the unfiltered list", () => {
	const broken = openaiChannel("broken", ["only-model"], {
		reachable: false,
		error: "upstream inference endpoints are unavailable",
	})

	// Every enabled channel failing its probe is indistinguishable from a probe
	// misfire or a transient outage. A blank picker makes the product look
	// broken, so this degrades to the stale entry instead.
	assertEquals(catalogOf([broken]).public, ["only-model"])
})

Deno.test("the fallback does not engage for a legitimately empty catalog", () => {
	// Nothing configured, and a channel that enumerates nothing: an empty
	// catalogue is the honest answer and must not be papered over.
	assertEquals(catalogOf([]).public, [])
	const bare = {
		channel: channel({ id: "bare", compat: { openai: { baseUrl: "https://bare.example" } } }),
		caps: caps({ openai: probed({ endpoints: { chat: true } }) }),
	}
	assertEquals(catalogOf([bare]).public, [])
	assertEquals(catalogOf([bare]).admin, [])
})

Deno.test("the fallback keeps healthy channels authoritative when one fails", () => {
	const healthy = openaiChannel("healthy", ["good-model"])
	const broken = openaiChannel("broken", ["dead-model"], { reachable: false })

	// The valve is only for a wholly empty result. With any reachable model the
	// filter stands, so a single failing channel cannot resurrect its models.
	assertEquals(catalogOf([healthy, broken]).public, ["good-model"])
})

// --- image capability -------------------------------------------------------

Deno.test("the image list contains only models of channels advertising images", () => {
	const imaging = openaiChannel("imaging", ["dall-e-3"], {
		endpoints: { models: true, chat: true, images: true },
	})
	const textOnly = openaiChannel("text", ["gpt-4o"])

	const catalog = catalogOf([imaging, textOnly])
	assertEquals(catalog.public, ["dall-e-3", "gpt-4o"])
	// Selecting a text-only model as the image model is only refused after a
	// full round trip, so it must never reach the picker.
	assertEquals(catalog.images, ["dall-e-3"])
})

Deno.test("the image list is empty rather than falling back to chat models", () => {
	const catalog = catalogOf([openaiChannel("text", ["gpt-4o", "o3"])])
	assertEquals(catalog.public, ["gpt-4o", "o3"])
	assertEquals(catalog.images, [])
})

Deno.test("an unreachable channel contributes no image models", () => {
	const broken = openaiChannel("broken", ["dall-e-3"], {
		reachable: false,
		endpoints: { models: true, chat: true, images: true },
	})
	const healthy = openaiChannel("healthy", ["gpt-4o"])

	// The image list is filtered for reachability exactly as the chat list is.
	assertEquals(catalogOf([broken, healthy]).images, [])
})

Deno.test("image capability is never inferred for an unprobed channel", () => {
	// Nothing has confirmed an images endpoint here, and guessing one would put
	// the user back into discovering the mistake through a failed request.
	const catalog = catalogOf([{
		channel: channel({ compat: { openai: { baseUrl: "https://x", models: ["m1"] } } }),
		caps: undefined,
	}])
	assertEquals(catalog.public, ["m1"])
	assertEquals(catalog.images, [])
})

Deno.test("the image list never contradicts the served catalog", () => {
	const broken = openaiChannel("broken", ["dall-e-3"], {
		reachable: false,
		endpoints: { models: true, chat: true, images: true },
	})
	const catalog = catalogOf([broken])
	// The fallback restored this model to `public`, but nothing has confirmed a
	// reachable images endpoint, so it must not become selectable as one.
	assertEquals(catalog.public, ["dall-e-3"])
	assertEquals(catalog.images, [])
	for (const model of catalog.images) {
		assertEquals(catalog.public.includes(model), true)
	}
})

Deno.test("aliases of an image-capable channel are offered as image models", () => {
	const ch = channel({
		id: "imaging",
		compat: { openai: { baseUrl: "https://imaging.example" } },
		modelMap: { "my-image-model": "dall-e-3" },
	})
	const catalog = catalogOf([{
		channel: ch,
		caps: caps({
			openai: probed({
				endpoints: { models: true, chat: true, images: true },
				models: ["dall-e-3"],
			}),
		}),
	}])
	// The alias is what a client sends, so the picker must offer it.
	assertEquals(catalog.images, ["dall-e-3", "my-image-model"])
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
