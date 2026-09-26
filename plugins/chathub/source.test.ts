import { assert, assertEquals } from "@std/assert"
import {
	chatHubSourceResolver,
	chatInput,
	compactToolResult,
	ensureFreshAccessToken,
	flattenConversation,
	isChatHubChannel,
	modelToolRouterPrompt,
	parseModelToolDecision,
	tokenExpiryMs,
	toneForModel,
	toolChoiceMode,
	validateToolCalls,
} from "./source.ts"
import { bindChatHubSession, chathubTenant } from "./session-store.ts"
import { getChannel, upsertChannel } from "../../src/store/channels.ts"
import { setKvForTesting } from "../../src/store/kv.ts"
import type { Channel } from "../../src/types/channel.ts"

function channel(overrides: Partial<Channel> = {}): Channel {
	return {
		id: "chathub-test",
		name: "ChatHub",
		enabled: true,
		priority: 0,
		apiKey: "",
		compat: { openai: { baseUrl: "https://substrate.office.com", level: "partial" } },
		pluginId: "chathub",
		pluginExtra: { oid: "oid", tid: "tid", accessToken: "token", models: "gpt-4o,gpt-4.1" },
		createdAt: new Date(0).toISOString(),
		updatedAt: new Date(0).toISOString(),
		...overrides,
	}
}

function jwt(claims: Record<string, unknown>): string {
	const part = (value: unknown) => {
		const bytes = new TextEncoder().encode(JSON.stringify(value))
		let binary = ""
		for (const byte of bytes) binary += String.fromCharCode(byte)
		return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
	}
	return `${part({ alg: "none" })}.${part(claims)}.sig`
}

Deno.test("ChatHub source advertises only OpenAI chat and configured models", () => {
	const ch = channel()
	assert(isChatHubChannel(ch))
	const described = chatHubSourceResolver.describe(ch)
	assertEquals(described.length, 1)
	assertEquals(described[0].models, ["gpt-4o", "gpt-4.1"])
	assertEquals(described[0].operations[0].operation, "openai.chat")
	const route = chatHubSourceResolver.resolve(ch, "openai.chat", "gpt-4o", {
		probedAt: 1,
		openai: { reachable: true, endpoints: { chat: true }, models: ["gpt-4o"] },
	})
	assertEquals(route?.source?.pluginId, "chathub")
	assertEquals(route?.target, "openai.chat")
})

Deno.test("toneForModel maps catalog names to ChatHub engines and defaults to magic", () => {
	assertEquals(toneForModel("gpt-5.6-reasoning"), "Gpt_5_6_Reasoning")
	assertEquals(toneForModel("claude-sonnet-reasoning"), "Claude_Sonnet_Reasoning")
	assertEquals(toneForModel("gpt-5.5"), "Gpt_5_5_Chat")
	assertEquals(toneForModel("unknown-model"), "magic")
	assertEquals(toneForModel(undefined), "magic")
})

Deno.test("flattenConversation renders system, tool_calls, and tool results as labelled blocks", () => {
	const flattened = flattenConversation([
		{ role: "system", content: "be brief" },
		{ role: "user", content: "list files" },
		{
			role: "assistant",
			content: null,
			tool_calls: [
				{
					id: "call_1",
					type: "function",
					function: { name: "ls", arguments: '{"path":"D:/"}' },
				},
			],
		},
		{ role: "tool", tool_call_id: "call_1", content: "file-a\nfile-b" },
	])
	assert(flattened.includes("[system]\nbe brief"))
	assert(flattened.includes("[user]\nlist files"))
	assert(flattened.includes("[assistant tool_calls]"))
	assert(flattened.includes('"name":"ls"'))
	assert(flattened.includes("[tool result id=call_1]\nfile-a\nfile-b"))
	// Content-part arrays flatten to their text pieces.
	assert(
		flattenConversation([{ role: "user", content: [{ type: "text", text: "hi" }] }]),
		"[user]\nhi",
	)
})

Deno.test("compactToolResult keeps head and tail of long tool output", () => {
	const long = "x".repeat(9000)
	const compacted = compactToolResult(long, 4000)
	assert(compacted.includes("[truncated"))
	assertEquals(compacted.length < 4400, true)
	assertEquals(compactToolResult("short", 4000), "short")
})

const weatherTools = [{
	type: "function",
	function: {
		name: "get_weather",
		description: "Get current weather for a city",
		parameters: {
			type: "object",
			properties: { city: { type: "string" } },
			required: ["city"],
			additionalProperties: false,
		},
	},
}]

Deno.test("modelToolRouterPrompt embeds definitions, mode, and the no-repeat rule", () => {
	const prompt = modelToolRouterPrompt("user asks about weather", weatherTools, "auto")
	assert(prompt.includes("CALL_TOOL: tool_name"))
	assert(prompt.includes('"get_weather"'))
	assert(prompt.includes("MODE: auto"))
	// A flattened history with tool results adds the no-repeat rule.
	const multi = modelToolRouterPrompt(
		"follow up\n[tool result id=call_1]\ndata",
		weatherTools,
		"auto",
	)
	assert(multi.includes("ALREADY-EXECUTED history"))
	assertEquals(modelToolRouterPrompt("plain", weatherTools, "auto").includes("no-repeat"), false)
	// Tool cognition: the router is told to prefer caller tools for everything
	// except plain search.
	assert(prompt.includes("TOOL-FIRST"))
	assert(prompt.toLowerCase().includes("search"))
})

Deno.test("toolChoiceMode normalizes string and object forms", () => {
	assertEquals(toolChoiceMode(null), "auto")
	assertEquals(toolChoiceMode(undefined), "auto")
	assertEquals(toolChoiceMode("required"), "required")
	assertEquals(toolChoiceMode("none"), "none")
	assertEquals(
		toolChoiceMode({ type: "function", function: { name: "get_weather" } }),
		"get_weather",
	)
})

Deno.test("parseModelToolDecision reads CALL_TOOL, NO_TOOL_NEEDED, and JSON envelopes", () => {
	const decision = parseModelToolDecision(
		'CALL_TOOL: get_weather({"city":"Seattle"})',
		weatherTools,
		"auto",
	)
	assertEquals(decision.parsed, true)
	assertEquals(decision.calls.length, 1)
	assertEquals(decision.calls[0].name, "get_weather")
	assert(decision.calls[0].arguments.includes("Seattle"))

	const noTool = parseModelToolDecision("NO_TOOL_NEEDED", weatherTools, "auto")
	assertEquals(noTool.parsed, true)
	assertEquals(noTool.calls.length, 0)

	const envelope = parseModelToolDecision(
		'```json\n{"calls":[{"name":"get_weather","arguments":{"city":"Oslo"}}]}\n```',
		weatherTools,
		"auto",
	)
	assertEquals(envelope.parsed, true)
	assertEquals(envelope.calls[0].name, "get_weather")

	// Undeclared names and schema-invalid arguments fail to parse as a
	// decision: the caller's repair round turns them into a usable answer,
	// and validateToolCalls still guards the final boundary.
	const unknown = parseModelToolDecision(
		'CALL_TOOL: unknown_tool({"x":1})',
		weatherTools,
		"auto",
	)
	assertEquals(unknown.parsed, false)
	assertEquals(unknown.calls.length, 0)

	const invalid = parseModelToolDecision(
		'CALL_TOOL: get_weather({"wrong":1})',
		weatherTools,
		"auto",
	)
	assertEquals(invalid.parsed, false)
	assertEquals(invalid.calls.length, 0)

	// Garbage is reported as unparsed so the caller runs a repair round.
	assertEquals(
		parseModelToolDecision("The weather is nice today.", weatherTools, "auto").parsed,
		false,
	)
})

Deno.test("validateToolCalls enforces declared names, tool_choice, and schema", () => {
	const tools = [{
		type: "function",
		function: {
			name: "get_weather",
			parameters: {
				type: "object",
				properties: { city: { type: "string" } },
				required: ["city"],
				additionalProperties: false,
			},
		},
	}]
	const valid = [{
		id: "call_x",
		type: "function",
		name: "get_weather",
		arguments: JSON.stringify({ city: "Oslo" }),
	}]
	assertEquals(validateToolCalls(valid, tools, null).length, 1)
	// Missing required argument.
	assertEquals(
		validateToolCalls([{ ...valid[0], arguments: "{}" }], tools, null).length,
		0,
	)
	// Undeclared tool never escapes to the client.
	assertEquals(
		validateToolCalls([{ ...valid[0], name: "unknown_tool" }], tools, null).length,
		0,
	)
	// tool_choice: named function excludes the others; "none" excludes everything.
	assertEquals(
		validateToolCalls(valid, tools, { type: "function", function: { name: "other" } }).length,
		0,
	)
	assertEquals(validateToolCalls(valid, tools, "none").length, 0)
	// Invalid arguments JSON object.
	assertEquals(
		validateToolCalls([{ ...valid[0], arguments: '"str"' }], tools, null).length,
		0,
	)
})

Deno.test("ChatHub source does not claim unrelated endpoints", () => {
	const ch = channel()
	assertEquals(chatHubSourceResolver.resolve(ch, "openai.responses", "gpt-4o"), null)
	assertEquals(chatHubSourceResolver.describe({ ...ch, pluginId: undefined }), [])
})

Deno.test("ChatHub token expiry prefers the recorded expiresAt and falls back to JWT exp", () => {
	const future = new Date(Date.now() + 3600_000).toISOString()
	const exp = Math.floor(Date.now() / 1000) + 3600
	assertEquals(tokenExpiryMs({ expiresAt: future }, "token"), Date.parse(future))
	assertEquals(tokenExpiryMs({}, jwt({ exp })), exp * 1000)
	// JWT exp wins when the recorded value is unusable.
	assertEquals(tokenExpiryMs({ expiresAt: "not-a-date" }, jwt({ exp })), exp * 1000)
	assertEquals(tokenExpiryMs({}, "not-a-jwt"), null)
})

Deno.test({
	name: "ChatHub data plane keeps fresh tokens untouched",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		let fetchCalls = 0
		globalThis.fetch = (() => {
			fetchCalls++
			return Promise.reject(new Error("must not refresh a fresh token"))
		}) as typeof fetch
		const future = new Date(Date.now() + 3600_000).toISOString()
		const values = { oid: "oid", tid: "tid", accessToken: "fresh-token", refreshToken: "rt" }
		try {
			assertEquals(
				await ensureFreshAccessToken(channel(), { ...values, expiresAt: future }),
				"fresh-token",
			)
			// Without a recorded expiry the JWT exp claim decides.
			assertEquals(
				await ensureFreshAccessToken(channel(), { ...values }),
				"fresh-token",
			)
			// No refresh token: nothing to renew, even when expired.
			assertEquals(
				await ensureFreshAccessToken(channel(), {
					oid: "oid",
					tid: "tid",
					accessToken: "expired",
					expiresAt: new Date(Date.now() - 1000).toISOString(),
				}),
				"expired",
			)
			assertEquals(fetchCalls, 0)
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test({
	name: "ChatHub data plane refreshes an expired token once and persists it back",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const originalFetch = globalThis.fetch
		const newExp = Math.floor(Date.now() / 1000) + 3600
		const newToken = jwt({ oid: "oid", tid: "tid", exp: newExp })
		let fetchCalls = 0
		globalThis.fetch = (() => {
			fetchCalls++
			return Promise.resolve(Response.json({
				access_token: newToken,
				refresh_token: "rotated-rt",
				expires_in: 3600,
			}))
		}) as typeof fetch
		const expired = new Date(Date.now() - 1000).toISOString()
		const values = {
			oid: "oid",
			tid: "tid",
			accessToken: "old-token",
			refreshToken: "stored-rt",
			expiresAt: expired,
		}
		try {
			await upsertChannel(
				channel({ id: "chathub-refresh", pluginExtra: { ...values, models: "m" } }),
			)

			const refreshed = channel({
				id: "chathub-refresh",
				pluginExtra: { ...values, models: "m" },
			})
			assertEquals(await ensureFreshAccessToken(refreshed, values), newToken)
			assertEquals(fetchCalls, 1)

			const stored = await getChannel("chathub-refresh")
			assertEquals(stored?.pluginExtra?.accessToken, newToken)
			assertEquals(stored?.pluginExtra?.refreshToken, "rotated-rt")
			assert(String(stored?.pluginExtra?.expiresAt ?? "") !== expired)

			// A repeat request carrying the same (still stale) snapshot must hit
			// the in-memory cache instead of running the refresh grant again.
			assertEquals(await ensureFreshAccessToken(refreshed, values), newToken)
			assertEquals(fetchCalls, 1)
		} finally {
			globalThis.fetch = originalFetch
			kv.close()
		}
	},
})

Deno.test({
	name: "ChatHub data plane falls back to the current token when refresh fails",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		globalThis.fetch = (() =>
			Promise.resolve(
				Response.json({ error: "invalid_grant", error_description: "expired" }),
			)) as typeof fetch
		const values = {
			oid: "oid",
			tid: "tid",
			accessToken: "old-token",
			refreshToken: "dead-rt",
			expiresAt: new Date(Date.now() - 1000).toISOString(),
		}
		try {
			assertEquals(
				await ensureFreshAccessToken(channel({ id: "chathub-fallback" }), values),
				"old-token",
			)
		} finally {
			globalThis.fetch = originalFetch
		}
	},
})

Deno.test("on a reused conversation the tool router still sees the full transcript", async () => {
	const kv = await Deno.openKv(":memory:")
	setKvForTesting(kv)
	try {
		const ch = channel()
		const route = chatHubSourceResolver.resolve(ch, "openai.chat", "gpt-4o", {
			probedAt: 1,
			openai: { reachable: true, endpoints: { chat: true }, models: ["gpt-4o"] },
		})!
		const headers = new Headers({ authorization: "Bearer secret-key" })
		const tenant = await chathubTenant(headers)
		// A prior turn already bound a sticky conversation covering the first two
		// messages (user + assistant reply).
		await bindChatHubSession({
			linkId: "conv-x",
			conversationId: "cloud-1",
			sessionId: "sess-1",
			chatSessionId: "chat-1",
			channelId: ch.id,
			tenant,
			historyLen: 2,
		})
		const messages = [
			{ role: "user", content: "remember the code is APRICOT" },
			{ role: "assistant", content: "Noted." },
			{ role: "user", content: "now store it with a tool" },
		]
		const body = {
			messages,
			conversation_id: "conv-x",
			tools: [{
				type: "function",
				function: { name: "save_note", parameters: { type: "object" } },
			}],
		}
		const { request, routerText, sticky } = await chatInput(ch, route, body, "gpt-4o", headers)
		assert(sticky.reused)
		// The answer turn forwards only the tail — the newest user message.
		assert(request.text.includes("now store it with a tool"))
		assertEquals(request.text.includes("APRICOT"), false)
		// The stateless router must still see the earlier turns so a context-dependent
		// follow-up routes to the tool instead of losing it (and then denying tools).
		assert(routerText.includes("APRICOT"))
		assert(routerText.includes("now store it with a tool"))
	} finally {
		kv.close()
	}
})
