import { assertEquals } from "@std/assert"
import type { Channel } from "../types/channel.ts"
import type { ChannelCapabilities, ProbedProtocol } from "../types/capability.ts"
import {
	canServeModel,
	effectiveModels,
	isEnumerable,
	normalizeBaseUrl,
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

Deno.test("modelMap aliases participate in model serving and route resolution", () => {
	const ch = channel({
		compat: { openai: { baseUrl: "https://x", models: ["provider-model"] } },
		modelMap: { friendly: "provider-model", dangling: "missing-model" },
	})
	assertEquals(canServeModel(ch, "openai", "friendly", undefined), true)
	assertEquals(canServeModel(ch, "openai", "dangling", undefined), false)
	assertEquals(resolveRoute(ch, "openai.chat", "friendly", undefined)?.channel.id, ch.id)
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
})

Deno.test("ACCEPT: openai with /v1/models", () => {
	const ch = channel({ compat: { openai: { baseUrl: "https://x" } } })
	const c = caps({ openai: probed({ endpoints: { models: true }, models: ["gpt-4o"] }) })
	assertEquals(validateChannel(ch, c).ok, true)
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
