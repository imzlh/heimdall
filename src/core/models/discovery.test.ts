import { assertEquals } from "@std/assert"
import type { Channel } from "../../types/channel.ts"
import type { ChannelCapabilities, ProbedProtocol } from "../../types/capability.ts"
import {
	buildModelCatalog,
	channelModels,
	orderImageEditModelsForChat,
	orderImageModelsForChat,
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

Deno.test("image models prefer a channel that also serves the chat model", () => {
	// Two channels each expose image generation. Alphabetically the other one's
	// generator sorts first, which is exactly how an arbitrary pick lands on a
	// channel the conversation is not using. Modalities are declared so each model
	// is one thing only, keeping the ordering assertion about ordering.
	const catalog = catalogOf([
		openaiChannel("alpha", ["aaa-painter"], {
			endpoints: { models: true, images: true },
			modelModalities: { "aaa-painter": { output: ["image"] } },
		}),
		openaiChannel("beta", ["chatty", "zzz-painter"], {
			endpoints: { models: true, chat: true, images: true },
			modelModalities: {
				chatty: { output: ["text"] },
				"zzz-painter": { output: ["image"] },
			},
		}),
	])
	assertEquals(catalog.images, ["aaa-painter", "zzz-painter"])
	assertEquals(catalog.chat, ["chatty"])
	// Asking on behalf of beta's chat model puts beta's generator first: the
	// origin and credential holding the conversation are already known to answer.
	assertEquals(orderImageModelsForChat(catalog, "chatty"), ["zzz-painter", "aaa-painter"])
	// Ordering, never filtering — a channel with no generator of its own must
	// still be able to illustrate an answer with another channel's.
	assertEquals(orderImageModelsForChat(catalog, "nonexistent"), ["aaa-painter", "zzz-painter"])
})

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

Deno.test("a channel reachable on images alone contributes no chat models", () => {
	// The other half of the grok failure. That relay probed as `models: true,
	// images: true, imageEdits: true, chat: false` — reachable, so every model it
	// listed entered the chat picker, while `resolveRoute` found no conversational
	// target and refused each request before contacting anything. The reader saw
	// `grok-4.5` offered, chose it, and got `no available upstream` in a
	// millisecond with nothing tried and nothing excluded.
	//
	// Reachability is the wrong question for a chat listing: it is satisfied by any
	// live inference endpoint. Routability is the right one, and it is asked through
	// the same `chooseTarget` the router uses so the two cannot drift apart again.
	const imagesOnly = openaiChannel("painter", ["grok-4.5", "grok-imagine-image"], {
		endpoints: { models: true, chat: false, images: true, imageEdits: true },
	})
	const talker = openaiChannel("talker", ["chatty"])

	const catalog = catalogOf([imagesOnly, talker])
	assertEquals(catalog.chat, ["chatty"])
	// Still live and still listed: dropping it from `public` would hide a channel
	// that serves requests.
	assertEquals(catalog.public, ["chatty", "grok-4.5", "grok-imagine-image"])
	// Both ids are image *candidates* — the endpoint is live and the probe published
	// no modality data to narrow by. Neither is promoted to the confirmed list,
	// because promotion without modality data rests on the same id hints that miss
	// `imagine`. So the hint gap costs a generator its listing, which is a missing
	// entry the operator can see, rather than a chat model that 503s on use.
	assertEquals(catalog.imageCandidates, ["grok-4.5", "grok-imagine-image"])
	assertEquals(catalog.images, [])
})

Deno.test("a channel serving only /responses still contributes chat models", () => {
	// The converse, and why the test above cannot be written as `requireEndpoint:
	// "chat"`. There is no `/chat/completions` here, but `chooseTarget` routes a
	// chat request through `/responses`, so the model is genuinely conversational
	// and withholding it would hide a channel that works.
	const catalog = catalogOf([
		openaiChannel("resp", ["responder"], {
			endpoints: { models: true, chat: false, responses: true },
		}),
	])
	assertEquals(catalog.chat, ["responder"])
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

Deno.test("the safety valve rescues the chat picker, not only the public list", () => {
	// The fixture matters here. `reachable` is DERIVED from the endpoint bits by the
	// real prober, so a failed sweep leaves every endpoint false — an unreachable
	// channel that still reports `chat: true` is a shape no probe can emit, and a
	// test using one would pass while the product stayed broken.
	const broken = openaiChannel("broken", ["only-model"], {
		reachable: false,
		endpoints: { models: true },
		error: "upstream inference endpoints are unavailable",
	})

	const catalog = catalogOf([broken])
	// Routability is answered from the same snapshot reachability is, so requiring
	// it unconditionally re-created the double filter the valve exists to prevent:
	// `public` was rescued while `chat` stayed empty, leaving the picker blank
	// beside a populated /v1/models.
	assertEquals(catalog.public, ["only-model"])
	assertEquals(catalog.chat, ["only-model"])
	// The ordering map is completed too, or image-model selection would silently
	// lose its preference for a channel already serving the conversation.
	assertEquals(catalog.channelsByModel.get("only-model"), ["broken"])
})

Deno.test("an images-only channel contributes no chat models while one can route", () => {
	// The case `requireChat` was added for, and the reason it cannot simply be
	// dropped: this channel is reachable — its image endpoints answered — so
	// reachability alone admits every model it lists into the chat picker, and the
	// router then refuses each one before contacting anything.
	const imagesOnly = openaiChannel("images-only", ["grok-4.5"], {
		reachable: true,
		endpoints: { models: true, images: true, imageEdits: true },
	})
	const chatty = openaiChannel("chatty", ["gpt-4o"])

	const catalog = catalogOf([imagesOnly, chatty])
	// A channel that can route exists, so the valve stays shut and the filter holds.
	assertEquals(catalog.chat, ["gpt-4o"])
	// Still advertised on /v1/models: an image model is a real thing to offer, and
	// the admin surface needs to show what the channel claims.
	assertEquals(catalog.public.includes("grok-4.5"), true)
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

// --- per-model modality -----------------------------------------------------

/**
 * The live SenseNova shape: one channel advertising `images` for the whole
 * upstream, whose listing describes only one model as producing images.
 */
function sensenovaChannel(): { channel: Channel; caps: ChannelCapabilities } {
	return openaiChannel(
		"sensenova",
		["sensenova-u1-fast", "deepseek-v4-flash", "sensenova-6.7-flash-lite"],
		{
			endpoints: { models: true, chat: true, images: true },
			modelModalities: {
				"sensenova-u1-fast": { input: ["text"], output: ["image"] },
				"deepseek-v4-flash": { input: ["text"], output: ["text"] },
				"sensenova-6.7-flash-lite": { input: ["text", "image"], output: ["text"] },
			},
		},
	)
}

Deno.test("declared image output puts a model in the image list", () => {
	const catalog = catalogOf([sensenovaChannel()])
	assertEquals(catalog.images, ["sensenova-u1-fast"])
	// SenseNova exposes generation but not `images/edits`; image input on another
	// chat model is not evidence that the generator can edit.
	assertEquals(catalog.imageEdits, [])
})

Deno.test("edit models have their own same-origin ordering", () => {
	const catalog = catalogOf([
		openaiChannel("alpha", ["aaa-editor"], {
			endpoints: { models: true, images: true, imageEdits: true },
			modelModalities: { "aaa-editor": { output: ["image"] } },
		}),
		openaiChannel("beta", ["chatty", "zzz-editor"], {
			endpoints: { models: true, chat: true, images: true, imageEdits: true },
			modelModalities: {
				chatty: { output: ["text"] },
				"zzz-editor": { output: ["image"] },
			},
		}),
	])
	assertEquals(catalog.imageEdits, ["aaa-editor", "zzz-editor"])
	assertEquals(orderImageEditModelsForChat(catalog, "chatty"), ["zzz-editor", "aaa-editor"])
})

Deno.test("a text model on an edit-capable channel is not offered as the editor", () => {
	// The endpoint bit belongs to the channel, not the model. On a relay that
	// publishes no modality data every listed model would otherwise qualify, and
	// the editor is chosen as the first entry — so an alphabetically earlier chat
	// model would spend the run's single paid edit on something that cannot edit.
	const editor = channel({
		id: "mixed-editor",
		compat: {
			openai: {
				baseUrl: "https://edit.example",
				models: ["aaa-chat-model", "gpt-image-2", "zzz-text"],
			},
		},
	})
	const catalog = buildModelCatalog(
		[editor],
		new Map([[
			editor.id,
			caps({
				openai: probed({
					endpoints: { models: true, images: false, imageEdits: true },
					models: ["aaa-chat-model", "gpt-image-2", "zzz-text"],
				}),
			}),
		]]),
	)

	assertEquals(catalog.imageEdits, ["gpt-image-2"])
	assertEquals(catalog.imageEditsByChannel.get(editor.id), ["gpt-image-2"])
})

Deno.test("an edit-only channel contributes editors without becoming a generator", () => {
	const editor = channel({
		id: "edit-only",
		compat: { openai: { baseUrl: "https://edit.example", models: ["image-editor"] } },
	})
	const catalog = buildModelCatalog(
		[editor],
		new Map([[
			editor.id,
			caps({
				openai: probed({
					endpoints: { models: true, images: false, imageEdits: true },
					models: ["image-editor"],
				}),
			}),
		]]),
	)

	assertEquals(catalog.images, [])
	assertEquals(catalog.imageCandidates, [])
	assertEquals(catalog.imageEdits, ["image-editor"])
	assertEquals(catalog.imageEditsByChannel.get(editor.id), ["image-editor"])
})

Deno.test("declared text-only output excludes a model the channel advertises images for", () => {
	const catalog = catalogOf([sensenovaChannel()])
	// The channel-level bit says the upstream can generate images, and it can —
	// with one of its four models. The other three answer an image request with a
	// rejection, so offering them spends a round trip to learn nothing.
	assertEquals(catalog.images.includes("deepseek-v4-flash"), false)
	// Accepting IMAGE INPUT is not producing image output; a vision model must
	// not be mistaken for a generator.
	assertEquals(catalog.images.includes("sensenova-6.7-flash-lite"), false)
})

Deno.test("absent modality data admits known generator ids but not chat models", () => {
	// OpenAI-compatible listings commonly omit modalities entirely. In that
	// shape a confirmed images endpoint is not evidence that every listed model
	// can draw: the mixed channel must retain the familiar generators without
	// turning its chat model into one.
	const catalog = catalogOf([openaiChannel("plain", [
		"dall-e-3",
		"gpt-image-1",
		"gpt-5.6-sol",
	], {
		endpoints: { models: true, chat: true, images: true },
	})])
	assertEquals(catalog.images, ["dall-e-3", "gpt-image-1"])
	assertEquals(catalog.imageCandidates, ["dall-e-3", "gpt-5.6-sol", "gpt-image-1"])
	assertEquals(catalog.chat, ["gpt-5.6-sol"])
})

Deno.test("an explicit text modality outranks a generator-looking model id for chat", () => {
	const catalog = catalogOf([openaiChannel("named-oddly", ["flux-chat"], {
		endpoints: { models: true, chat: true, images: true },
		modelModalities: { "flux-chat": { output: ["text"] } },
	})])
	assertEquals(catalog.chat, ["flux-chat"])
	assertEquals(catalog.images, [])
	assertEquals(catalog.imageCandidates, [])
})

Deno.test("modality data narrows the image list without overriding a missing endpoint", () => {
	// The upstream calls this model an image generator, but no images endpoint was
	// ever confirmed on the channel, so there is nowhere to send the request.
	const catalog = catalogOf([openaiChannel("no-endpoint", ["claims-images"], {
		endpoints: { models: true, chat: true },
		modelModalities: { "claims-images": { output: ["image"] } },
	})])
	assertEquals(catalog.public, ["claims-images"])
	assertEquals(catalog.images, [])
})

Deno.test("partial modality data keeps unknown custom ids explicit-pin only", () => {
	// A listing that describes some entries and not others is the realistic
	// middle case: the described text-only model is rejected outright, while the
	// silent custom id remains routable only when an operator pins it.
	const catalog = catalogOf([openaiChannel("mixed", ["described-text", "silent"], {
		endpoints: { models: true, chat: true, images: true },
		modelModalities: { "described-text": { output: ["text"] } },
	})])
	assertEquals(catalog.images, [])
	assertEquals(catalog.imageCandidates, ["silent"])
})

Deno.test("the chat catalog is unchanged by the presence of modality data", () => {
	const withModalities = catalogOf([sensenovaChannel()])
	const stripped = sensenovaChannel()
	delete stripped.caps.openai?.modelModalities
	const withoutModalities = catalogOf([stripped])

	// Chattability is decided by the endpoint map, not by modality. An image-only
	// model staying in the chat list is deliberate: dropping models on modality
	// evidence alone would shrink what the gateway serves on the strength of a
	// vendor field it cannot verify.
	assertEquals(withModalities.public, withoutModalities.public)
	assertEquals(withModalities.admin, withoutModalities.admin)
	assertEquals(withModalities.public, [
		"deepseek-v4-flash",
		"sensenova-6.7-flash-lite",
		"sensenova-u1-fast",
	])
})

Deno.test("case and junk in modality values cannot throw or drop a capable model", () => {
	const catalog = catalogOf([openaiChannel("messy", ["shouty", "junk", "empty"], {
		endpoints: { models: true, chat: true, images: true },
		modelModalities: {
			shouty: { output: [" IMAGE "] },
			junk: { output: [null, 7, {}] as unknown as string[] },
			empty: { output: [] },
		},
	})])
	// Casing is presentation, so the capable model is kept. Junk and empty
	// declarations said nothing usable and are not safe automatic choices.
	assertEquals(catalog.images, ["shouty"])
	assertEquals(catalog.imageCandidates, ["empty", "junk", "shouty"])
})

Deno.test("modality data on an unreachable channel still yields no image models", () => {
	const catalog = catalogOf([openaiChannel("broken", ["gen"], {
		reachable: false,
		endpoints: { models: true, chat: true, images: true },
		modelModalities: { gen: { output: ["image"] } },
	})])
	// A model declared image-capable on a channel routing refuses is still
	// unusable; modality data cannot promote an unreachable channel.
	assertEquals(catalog.images, [])
})

Deno.test("an alias inherits the modality verdict of the model it maps to", () => {
	const ch = channel({
		id: "sensenova",
		compat: { openai: { baseUrl: "https://sensenova.example" } },
		modelMap: { "my-generator": "sensenova-u1-fast", "my-chatter": "deepseek-v4-flash" },
	})
	const catalog = catalogOf([{
		channel: ch,
		caps: caps({
			openai: probed({
				endpoints: { models: true, chat: true, images: true },
				models: ["sensenova-u1-fast", "deepseek-v4-flash"],
				modelModalities: {
					"sensenova-u1-fast": { output: ["image"] },
					"deepseek-v4-flash": { output: ["text"] },
				},
			}),
		}),
	}])
	// An alias is only a name for an upstream model, so it must inherit that
	// model's verdict rather than bypassing the filter.
	assertEquals(catalog.images, ["my-generator", "sensenova-u1-fast"])
})

Deno.test("channelModels leaves the model list alone when no modality is required", () => {
	const { channel: ch, caps: c } = sensenovaChannel()
	// The default filter is the admin/unrestricted view; a modality filter must
	// be asked for explicitly and never apply by default.
	assertEquals(channelModels(ch, c).sort(), [
		"deepseek-v4-flash",
		"sensenova-6.7-flash-lite",
		"sensenova-u1-fast",
	])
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
