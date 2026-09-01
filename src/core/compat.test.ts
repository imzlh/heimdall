import { assert, assertEquals } from "@std/assert"
import type { Channel } from "../types/channel.ts"
import type { ChannelCapabilities, ProbedProtocol } from "../types/capability.ts"
import {
	canServeModel,
	effectiveModels,
	explainRoute,
	isEnumerable,
	isProtocolReachable,
	modelOutputModalitySupport,
	modelSupportsOutputModality,
	normalizeBaseUrl,
	protocolSupportsEndpoint,
	resolveRoute,
	validateChannel,
} from "./compat.ts"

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

function caps(partial: Partial<ChannelCapabilities>): ChannelCapabilities {
	return { probedAt: 0, ...partial }
}

function probed(p: Partial<ProbedProtocol>): ProbedProtocol {
	return { reachable: true, endpoints: {}, ...p }
}

Deno.test("normalizeBaseUrl strips only a trailing /v1 and preserves custom paths", () => {
	assertEquals(normalizeBaseUrl("https://api.example.com/v1/"), "https://api.example.com")
	assertEquals(
		normalizeBaseUrl("https://gateway.example.com/providers/anthropic/v1///"),
		"https://gateway.example.com/providers/anthropic",
	)
	assertEquals(
		normalizeBaseUrl("https://gateway.example.com/providers/v1-compatible"),
		"https://gateway.example.com/providers/v1-compatible",
	)
	assertEquals(normalizeBaseUrl("https://api.example.com/v10"), "https://api.example.com/v10")
})

// --- enumeration / model serving -------------------------------------------

Deno.test("openai with /v1/models serves discovered models only", () => {
	const ch = channel({ compat: { openai: { baseUrl: "https://x" } } })
	const c = caps({
		openai: probed({ endpoints: { models: true, chat: true }, models: ["gpt-4o", "o3"] }),
	})
	assertEquals(isEnumerable(ch, "openai", c), true)
	assertEquals(canServeModel(ch, "openai", "gpt-4o", c), true)
	assertEquals(canServeModel(ch, "openai", "ghost", c), false)
})

Deno.test("openai without /v1/models is not enumerable", () => {
	const ch = channel({ compat: { openai: { baseUrl: "https://x" } } })
	const c = caps({ openai: probed({ endpoints: { chat: true } }) })
	assertEquals(isEnumerable(ch, "openai", c), false)
	assertEquals(effectiveModels(ch, "openai", c), [])
})

Deno.test("openai manual model list is enumerable (advanced override)", () => {
	const ch = channel({ compat: { openai: { baseUrl: "https://x", models: ["m1"] } } })
	assertEquals(isEnumerable(ch, "openai", undefined), true)
	assertEquals(canServeModel(ch, "openai", "m1", undefined), true)
})

Deno.test("explicit model mappings remain routable when discovery omits the target", () => {
	const ch = channel({
		compat: { openai: { baseUrl: "https://x" } },
		modelMap: { friendly: "provider-model", dangling: "missing-model" },
	})
	const c = caps({
		openai: probed({ endpoints: { chat: true, models: true }, models: ["catalogue-model"] }),
	})
	assertEquals(canServeModel(ch, "openai", "friendly", c), true)
	assertEquals(canServeModel(ch, "openai", "dangling", c), true)
	assertEquals(resolveRoute(ch, "openai.chat", "friendly", c)?.channel.id, ch.id)
	assertEquals(resolveRoute(ch, "openai.chat", "dangling", c)?.channel.id, ch.id)
	assertEquals(canServeModel(ch, "openai", "unconfigured", c), false)
})

Deno.test("anthropic partial inherits openai discovered models", () => {
	const ch = channel({
		compat: {
			anthropic: { baseUrl: "https://a", level: "partial" },
			openai: { baseUrl: "https://o" },
		},
	})
	const c = caps({ openai: probed({ endpoints: { models: true }, models: ["gpt-4o"] }) })
	assertEquals(canServeModel(ch, "anthropic", "gpt-4o", c), true)
	assertEquals(canServeModel(ch, "anthropic", "unknown", c), false)
})

Deno.test("anthropic with manual models serves them", () => {
	const ch = channel({
		compat: { anthropic: { baseUrl: "https://a", models: ["claude-3-7"] } },
	})
	assertEquals(canServeModel(ch, "anthropic", "claude-3-7", undefined), true)
})

// --- save-time validation (reject rules) -----------------------------------

Deno.test("REJECT: openai without /v1/models and no manual models", () => {
	const ch = channel({ compat: { openai: { baseUrl: "https://x" } } })
	const c = caps({ openai: probed({ endpoints: { chat: true } }) })
	const res = validateChannel(ch, c)
	assertEquals(res.ok, false)
	assertEquals(res.details, [{
		protocol: "openai",
		code: "not_enumerable",
		message: "OpenAI 源无 /v1/models 且未手动指定模型，无法枚举，已打回",
	}])
})

Deno.test("ACCEPT: openai with /v1/models", () => {
	const ch = channel({ compat: { openai: { baseUrl: "https://x" } } })
	const c = caps({ openai: probed({ endpoints: { models: true }, models: ["gpt-4o"] }) })
	assertEquals(validateChannel(ch, c).ok, true)
})

Deno.test("ACCEPT: edit-only openai source is a routable inference source", () => {
	const ch = channel({
		compat: { openai: { baseUrl: "https://x", models: ["image-editor"] } },
	})
	const c = caps({
		openai: probed({
			endpoints: { models: true, images: false, imageEdits: true },
			models: ["image-editor"],
		}),
	})

	assertEquals(validateChannel(ch, c).ok, true)
	assertEquals(protocolSupportsEndpoint(ch, "openai", "images", c), false)
	assertEquals(protocolSupportsEndpoint(ch, "openai", "imageEdits", c), true)
	assertEquals(resolveRoute(ch, "openai.images", "image-editor", c)?.channel.id, ch.id)
})

Deno.test("REJECT: healthy control-plane URL cannot invent a missing inference endpoint", () => {
	const ch = channel({
		compat: { openai: { baseUrl: "https://x", models: ["m1"] } },
	})
	const c = caps({
		openai: probed({
			reachable: true,
			endpoints: {
				models: false,
				chat: false,
				completions: false,
				responses: false,
				embeddings: false,
				images: false,
			},
		}),
	})
	assertEquals(validateChannel(ch, c).ok, false)
	assertEquals(resolveRoute(ch, "openai.chat", "m1", c), null)

	const explicit = channel({
		compat: { openai: { baseUrl: "https://x", models: ["m1"], onlyEndpoint: "chat" } },
	})
	assertEquals(validateChannel(explicit, c).ok, true)
	assertEquals(resolveRoute(explicit, "openai.chat", "m1", c)?.channel.id, explicit.id)
})

Deno.test("REJECT: anthropic, no manual models, no openai sibling", () => {
	const ch = channel({ compat: { anthropic: { baseUrl: "https://a" } } })
	const c = caps({ anthropic: probed({ endpoints: { messages: true } }) })
	assertEquals(validateChannel(ch, c).ok, false)
})

Deno.test("REJECT: anthropic + openai-but-not-enumerable sibling", () => {
	const ch = channel({
		compat: { anthropic: { baseUrl: "https://a" }, openai: { baseUrl: "https://o" } },
	})
	const c = caps({
		anthropic: probed({ endpoints: { messages: true } }),
		openai: probed({ endpoints: { chat: true } }), // no /v1/models => not enumerable
	})
	const res = validateChannel(ch, c)
	assertEquals(res.ok, false) // openai itself rejected AND anthropic can't inherit
})

Deno.test("ACCEPT: anthropic inheriting from full openai sibling", () => {
	const ch = channel({
		compat: { anthropic: { baseUrl: "https://a" }, openai: { baseUrl: "https://o" } },
	})
	const c = caps({
		anthropic: probed({ endpoints: { messages: true } }),
		openai: probed({ endpoints: { models: true }, models: ["gpt-4o"] }),
	})
	assertEquals(validateChannel(ch, c).ok, true)
})

Deno.test("ACCEPT: anthropic with manual models, no openai", () => {
	const ch = channel({ compat: { anthropic: { baseUrl: "https://a", models: ["c1"] } } })
	const c = caps({ anthropic: probed({ endpoints: { messages: true } }) })
	assertEquals(validateChannel(ch, c).ok, true)
})

Deno.test("REJECT: no servable protocol", () => {
	const ch = channel({ compat: {} })
	assertEquals(validateChannel(ch, undefined).ok, false)
})

// --- routing ----------------------------------------------------------------

Deno.test("resolveRoute serves anthropic natively without conversion", () => {
	const ch = channel({ compat: { anthropic: { baseUrl: "https://a", models: ["claude-3-7"] } } })
	const route = resolveRoute(ch, "anthropic.messages", "claude-3-7", undefined)
	assertEquals(route?.upstreamProtocol, "anthropic")
	assertEquals(route?.requiresConversion, false)
})

Deno.test("resolveRoute converts anthropic inbound to openai chat upstream", () => {
	const ch = channel({ compat: { openai: { baseUrl: "https://o" } } })
	const c = caps({
		openai: probed({ endpoints: { chat: true, models: true }, models: ["gpt-4o"] }),
	})
	const route = resolveRoute(ch, "anthropic.messages", "gpt-4o", c)
	assertEquals(route?.upstreamProtocol, "openai")
	assertEquals(route?.requiresConversion, true)
})

Deno.test("resolveRoute does not route an unreachable protocol through a healthy sibling", () => {
	const ch = channel({
		compat: {
			openai: { baseUrl: "https://openai.example", models: ["shared"] },
			anthropic: { baseUrl: "https://anthropic.example", models: ["shared"] },
		},
	})
	const c = caps({
		openai: probed({ reachable: false, endpoints: { chat: true }, models: ["shared"] }),
		anthropic: probed({ endpoints: { messages: true }, models: ["shared"] }),
	})

	assertEquals(resolveRoute(ch, "openai.chat", "shared", c)?.upstreamProtocol, "anthropic")
	assertEquals(resolveRoute(ch, "openai.completions", "shared", c), null)
	assertEquals(resolveRoute(ch, "anthropic.messages", "shared", c)?.upstreamProtocol, "anthropic")
})

Deno.test("resolveRoute rejects disabled channel", () => {
	const ch = channel({
		enabled: false,
		compat: { openai: { baseUrl: "https://o", models: ["m"] } },
	})
	assertEquals(resolveRoute(ch, "openai.chat", "m", undefined), null)
})

Deno.test("explainRoute names why a refusal happened, per protocol", () => {
	// The refusal is all the client gets — nothing upstream is contacted, so there
	// is no provider error to relay in its place. Each of these sends the reader
	// somewhere different, and a single "no available upstream" sends them nowhere.
	const openaiOnly = { openai: { baseUrl: "https://o", models: ["m"] } }

	// The grok shape: reachable, serves the model, but no endpoint can carry chat.
	// Every earlier check passes and the request is still refused, which is exactly
	// the case that used to report nothing at all. The unconfigured Anthropic
	// sibling is dropped — it is the normal shape of a single-protocol channel, not
	// a finding, and a diagnostic with a line to skip in it stops being read.
	assertEquals(
		explainRoute(
			channel({ compat: openaiOnly }),
			"openai.chat",
			"m",
			caps({ openai: probed({ endpoints: { models: true, images: true } }) }),
		).rejections,
		[{ protocol: "openai", reason: "no_endpoint" }],
	)

	assertEquals(
		explainRoute(
			channel({ compat: openaiOnly }),
			"openai.chat",
			"m",
			caps({ openai: probed({ reachable: false, endpoints: { chat: true } }) }),
		).rejections,
		[{ protocol: "openai", reason: "unreachable" }],
	)

	assertEquals(
		explainRoute(
			channel({ compat: openaiOnly }),
			"openai.chat",
			"other-model",
			caps({ openai: probed({ endpoints: { chat: true } }) }),
		).rejections,
		[{ protocol: "openai", reason: "model_not_served" }],
	)

	// Kept when it is the whole story: with nothing configured for either protocol,
	// the absent configuration really is the answer.
	assertEquals(
		explainRoute(channel({ compat: {} }), "openai.chat", "m", undefined).rejections,
		[
			{ protocol: "openai", reason: "unconfigured" },
			{ protocol: "anthropic", reason: "unconfigured" },
		],
	)

	// Disabled is a property of the channel, so it is reported for both protocols
	// rather than shadowed by whatever each one would have objected to.
	assertEquals(
		explainRoute(
			channel({ enabled: false, compat: openaiOnly }),
			"openai.chat",
			"m",
			undefined,
		).rejections,
		[
			{ protocol: "openai", reason: "disabled" },
			{ protocol: "anthropic", reason: "disabled" },
		],
	)
})

Deno.test("explainRoute and resolveRoute cannot disagree", () => {
	// `resolveRoute` is implemented through `explainRoute`, and this pins that. A
	// diagnostic that contradicts the routing it describes is worse than none: it
	// sends the reader after a problem that is not there.
	const ch = channel({ compat: { openai: { baseUrl: "https://o", models: ["m"] } } })
	const live = caps({ openai: probed({ endpoints: { chat: true } }) })

	const ok = explainRoute(ch, "openai.chat", "m", live)
	assertEquals(ok.route?.channel.id, "c1")
	assertEquals(ok.rejections, undefined)
	assertEquals(resolveRoute(ch, "openai.chat", "m", live)?.channel.id, "c1")

	// `models: true` alone is not enough: no inference key is present, so the
	// optimistic defaults still apply and the route resolves. It takes an explicit
	// inference verdict to refuse — which is the grok shape.
	const noChat = caps({
		openai: probed({ endpoints: { models: true, chat: false, images: true } }),
	})
	const refused = explainRoute(ch, "openai.chat", "m", noChat)
	assert(refused.route === null)
	assertEquals(resolveRoute(ch, "openai.chat", "m", noChat), null)
	// A refusal always says something. Silence here is what produced the 503 with
	// nothing tried and nothing excluded.
	assertEquals(refused.rejections.length > 0, true)
})

// --- shared reachability / endpoint predicates ------------------------------

Deno.test("isProtocolReachable treats an unprobed protocol as usable", () => {
	// An absent snapshot means "never probed", not "known bad": a channel saved
	// before any probe ran would otherwise be treated as dead everywhere.
	assertEquals(isProtocolReachable("openai", undefined), true)
	assertEquals(isProtocolReachable("openai", caps({})), true)
})

Deno.test("isProtocolReachable is scoped to one protocol", () => {
	const c = caps({
		openai: probed({ reachable: false }),
		anthropic: probed({ reachable: true }),
	})
	assertEquals(isProtocolReachable("openai", c), false)
	assertEquals(isProtocolReachable("anthropic", c), true)
})

Deno.test("isProtocolReachable agrees with the route resolver", () => {
	const ch = channel({ compat: { openai: { baseUrl: "https://o", models: ["m"] } } })
	const dead = caps({ openai: probed({ reachable: false, endpoints: { chat: true } }) })
	// Discovery filters on this predicate while routing refuses the request. If
	// the two ever disagreed the catalogue would advertise a guaranteed 503.
	assertEquals(isProtocolReachable("openai", dead), false)
	assertEquals(resolveRoute(ch, "openai.chat", "m", dead), null)
})

Deno.test("protocolSupportsEndpoint reports probed image support", () => {
	const ch = channel({ compat: { openai: { baseUrl: "https://o", models: ["m"] } } })
	const imaging = caps({ openai: probed({ endpoints: { chat: true, images: true } }) })
	const textOnly = caps({ openai: probed({ endpoints: { chat: true } }) })

	assertEquals(protocolSupportsEndpoint(ch, "openai", "images", imaging), true)
	assertEquals(protocolSupportsEndpoint(ch, "openai", "images", textOnly), false)
})

Deno.test("protocolSupportsEndpoint never invents support for an unprobed channel", () => {
	const ch = channel({ compat: { openai: { baseUrl: "https://o", models: ["m"] } } })
	// The optimistic default covers chat only. Guessing at image support would
	// offer a model that cannot generate an image.
	assertEquals(protocolSupportsEndpoint(ch, "openai", "chat", undefined), true)
	assertEquals(protocolSupportsEndpoint(ch, "openai", "images", undefined), false)
})

Deno.test("protocolSupportsEndpoint rejects a protocol that is not servable", () => {
	const ch = channel({ compat: { anthropic: { baseUrl: "https://a", models: ["m"] } } })
	// No OpenAI base URL: its endpoint map is irrelevant, nothing can be sent.
	assertEquals(
		protocolSupportsEndpoint(
			ch,
			"openai",
			"images",
			caps({
				openai: probed({ endpoints: { images: true } }),
			}),
		),
		false,
	)
	const disabled = channel({
		compat: { openai: { baseUrl: "https://o", level: "none", models: ["m"] } },
	})
	assertEquals(
		protocolSupportsEndpoint(
			disabled,
			"openai",
			"images",
			caps({
				openai: probed({ endpoints: { images: true } }),
			}),
		),
		false,
	)
})

Deno.test("protocolSupportsEndpoint honours a manual onlyEndpoint override", () => {
	const ch = channel({
		compat: { openai: { baseUrl: "https://o", onlyEndpoint: "chat", models: ["m"] } },
	})
	// The operator pinned traffic to chat, so probed image support is moot: an
	// image request would still be sent to the chat endpoint.
	assertEquals(
		protocolSupportsEndpoint(
			ch,
			"openai",
			"images",
			caps({
				openai: probed({ endpoints: { chat: true, images: true } }),
			}),
		),
		false,
	)
	assertEquals(protocolSupportsEndpoint(ch, "openai", "chat", undefined), true)
})

// --- per-model output modality ----------------------------------------------

Deno.test("modelOutputModalitySupport distinguishes declared, denied, and absent", () => {
	const snapshot = probed({
		models: ["u1-fast", "v4-flash", "no-data"],
		modelModalities: {
			"u1-fast": { input: ["text"], output: ["image"] },
			"v4-flash": { input: ["text"], output: ["text"] },
		},
	})

	assertEquals(modelOutputModalitySupport(snapshot, "u1-fast", "image"), "supported")
	// A published list that omits "image" is a positive statement of absence.
	assertEquals(modelOutputModalitySupport(snapshot, "v4-flash", "image"), "unsupported")
	// Listed in `models` but never described: the upstream said nothing about it.
	assertEquals(modelOutputModalitySupport(snapshot, "no-data", "image"), "unknown")
	assertEquals(modelOutputModalitySupport(snapshot, "never-heard-of", "image"), "unknown")
})

Deno.test("modelOutputModalitySupport treats a snapshot with no modality data as unknown", () => {
	// The shape every OpenAI-spec upstream produces. Reading absence as a denial
	// would empty the image picker for an upstream that generates images fine.
	assertEquals(
		modelOutputModalitySupport(probed({ models: ["gpt-image-1"] }), "gpt-image-1", "image"),
		"unknown",
	)
	assertEquals(modelOutputModalitySupport(undefined, "gpt-image-1", "image"), "unknown")
})

Deno.test("modelOutputModalitySupport compares modalities case-insensitively", () => {
	const snapshot = probed({
		models: ["shouty", "mixed"],
		modelModalities: {
			shouty: { output: ["IMAGE"] },
			mixed: { output: ["Text", " Image "] },
		},
	})
	// Vendors differ on casing and whitespace; a working model must not be
	// dropped over presentation of the same word.
	assertEquals(modelOutputModalitySupport(snapshot, "shouty", "image"), "supported")
	assertEquals(modelOutputModalitySupport(snapshot, "mixed", "IMAGE"), "supported")
})

Deno.test("modelOutputModalitySupport tolerates junk modality values without throwing", () => {
	const snapshot = probed({
		models: ["junk", "partial", "empty", "wrong-type"],
		modelModalities: {
			// A record can arrive from an older build, a hand-edited store, or an
			// upstream that changed its schema, so no value here can be trusted.
			junk: { output: [null, 42, {}, []] as unknown as string[] },
			partial: { output: [null, "image"] as unknown as string[] },
			empty: { output: [] },
			"wrong-type": { output: "image" as unknown as string[] },
		},
	})
	// Nothing usable was said, so nothing is denied.
	assertEquals(modelOutputModalitySupport(snapshot, "junk", "image"), "unknown")
	assertEquals(modelOutputModalitySupport(snapshot, "empty", "image"), "unknown")
	assertEquals(modelOutputModalitySupport(snapshot, "wrong-type", "image"), "unknown")
	// One good value among junk is still a real declaration.
	assertEquals(modelOutputModalitySupport(snapshot, "partial", "image"), "supported")
})

Deno.test("modelSupportsOutputModality only excludes an explicit denial", () => {
	const ch = channel({ compat: { openai: { baseUrl: "https://o" } } })
	const c = caps({
		openai: probed({
			endpoints: { models: true, chat: true, images: true },
			models: ["u1-fast", "v4-flash", "quiet"],
			modelModalities: {
				"u1-fast": { output: ["image"] },
				"v4-flash": { output: ["text"] },
			},
		}),
	})

	assertEquals(modelSupportsOutputModality(ch, "openai", "u1-fast", "image", c), true)
	assertEquals(modelSupportsOutputModality(ch, "openai", "v4-flash", "image", c), false)
	// Undescribed models defer to channel capability rather than being dropped.
	assertEquals(modelSupportsOutputModality(ch, "openai", "quiet", "image", c), true)
	assertEquals(modelSupportsOutputModality(ch, "openai", "u1-fast", "image", undefined), true)
})

Deno.test("modality data inherited by anthropic comes from the snapshot it serves", () => {
	const ch = channel({
		compat: {
			openai: { baseUrl: "https://o" },
			anthropic: { baseUrl: "https://a" },
		},
	})
	const c = caps({
		openai: probed({
			endpoints: { models: true, chat: true },
			models: ["u1-fast", "v4-flash"],
			modelModalities: {
				"u1-fast": { output: ["image"] },
				"v4-flash": { output: ["text"] },
			},
		}),
		anthropic: probed({ endpoints: { messages: true } }),
	})

	// Anthropic serves OpenAI's list here, so the ids and the modalities that
	// describe them have to be read from the same snapshot.
	assertEquals(effectiveModels(ch, "anthropic", c), ["u1-fast", "v4-flash"])
	assertEquals(modelSupportsOutputModality(ch, "anthropic", "v4-flash", "image", c), false)
	assertEquals(modelSupportsOutputModality(ch, "anthropic", "u1-fast", "image", c), true)
})

Deno.test("modality data never changes which models a channel serves", () => {
	const ch = channel({ compat: { openai: { baseUrl: "https://o" } } })
	const c = caps({
		openai: probed({
			endpoints: { models: true, chat: true, images: true },
			models: ["u1-fast", "v4-flash"],
			modelModalities: {
				"u1-fast": { output: ["image"] },
				"v4-flash": { output: ["text"] },
			},
		}),
	})
	// An image-only model is still enumerated and still routable: chattability is
	// decided by the endpoint map, and narrowing it here on modality alone would
	// silently shrink what routing accepts.
	assertEquals(effectiveModels(ch, "openai", c), ["u1-fast", "v4-flash"])
	assertEquals(canServeModel(ch, "openai", "u1-fast", c), true)
	assertEquals(resolveRoute(ch, "openai.chat", "u1-fast", c)?.upstreamProtocol, "openai")
})
