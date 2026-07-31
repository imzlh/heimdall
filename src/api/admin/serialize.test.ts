import { assert, assertEquals } from "@std/assert"
import type { Channel } from "../../types/channel.ts"
import {
	maskUrlCredentials,
	redactPluginExtra,
	SECRET_MASK,
	serializeChannel,
} from "./serialize.ts"

function channelWith(overrides: Partial<Channel>): Channel {
	return {
		id: "c1",
		name: "channel",
		enabled: true,
		priority: 1,
		apiKey: "",
		compat: { openai: { baseUrl: "https://example.com", models: ["m"] } },
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		...overrides,
	}
}

Deno.test("serializeChannel never exposes reusable credentials", () => {
	const channel: Channel = {
		id: "c1",
		name: "secret channel",
		notes: "operator note",
		enabled: true,
		priority: 1,
		apiKey: "sk-live-secret",
		compat: { openai: { baseUrl: "https://example.com", models: ["m"] } },
		pluginId: "generic-checkin",
		pluginExtra: {
			cookie: "session=secret",
			checkin_url: "https://example.com/checkin",
		},
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	}
	const serialized = serializeChannel(channel)
	assertEquals(serialized.hasApiKey, true)
	assertEquals(serialized.apiKeyMasked, SECRET_MASK)
	assertEquals(serialized.notes, "operator note")
	assertEquals(serialized.pluginExtra?.cookie, SECRET_MASK)
	assertEquals(serialized.pluginExtra?.checkin_url, "https://example.com/checkin")
	assertEquals(JSON.stringify(serialized).includes("sk-live-secret"), false)
	assertEquals(JSON.stringify(serialized).includes("session=secret"), false)
})

Deno.test("serializeChannel masks every pluginExtra value of an unknown plugin", () => {
	// A plugin that was uninstalled or renamed leaves no field schema behind, so
	// key-name heuristics are the only thing standing between a stored secret and
	// the response. Fail closed: mask everything populated.
	const serialized = serializeChannel(channelWith({
		pluginId: "plugin-that-no-longer-exists",
		pluginExtra: {
			// None of these key names match the secret-name regex.
			bearer_value: "Bearer sk-live-abcdef",
			authorization: "Basic dXNlcjpwYXNz",
			credential_blob: "cred-plaintext",
			session_state: "sess-plaintext",
			refresh: "refresh-plaintext",
			some_opaque_field: "opaque-plaintext",
			numeric_field: 12_345,
			boolean_field: true,
			empty_field: "",
			null_field: null,
		},
	}))

	const extra = serialized.pluginExtra!
	for (
		const key of [
			"bearer_value",
			"authorization",
			"credential_blob",
			"session_state",
			"refresh",
			"some_opaque_field",
			"numeric_field",
			"boolean_field",
		]
	) {
		assertEquals(extra[key], SECRET_MASK, key)
	}
	// Empty/absent values carry nothing to leak and stay distinguishable from a
	// populated-but-masked field.
	assertEquals(extra.empty_field, "")
	assertEquals(extra.null_field, null)

	const body = JSON.stringify(serialized)
	for (
		const plaintext of [
			"Bearer sk-live-abcdef",
			"dXNlcjpwYXNz",
			"cred-plaintext",
			"sess-plaintext",
			"refresh-plaintext",
			"opaque-plaintext",
			"12345",
		]
	) {
		assertEquals(body.includes(plaintext), false, plaintext)
	}
})

Deno.test("serializeChannel masks credentials embedded in plugin URL fields", () => {
	const serialized = serializeChannel(channelWith({
		pluginId: "generic-checkin",
		pluginExtra: {
			// `text`-typed fields, so nothing masked them before.
			checkin_url: "https://checkin.example/daily?token=super-secret&page=2",
			balance_url: "https://user:pa55word@balance.example/account",
			success_keyword: "success",
			balance_path: "data.balance",
		},
	}))
	const extra = serialized.pluginExtra!

	// origin + path survive so the admin can still recognize the target.
	const checkin = String(extra.checkin_url)
	assert(checkin.startsWith("https://checkin.example/daily"), checkin)
	assertEquals(checkin.includes("super-secret"), false)
	assertEquals(checkin.includes(SECRET_MASK), true)
	// Non-secret query values stay readable.
	assertEquals(checkin.includes("page=2"), true)

	const balance = String(extra.balance_url)
	assert(balance.includes("balance.example/account"), balance)
	assertEquals(balance.includes("pa55word"), false)

	// Ordinary text fields are untouched.
	assertEquals(extra.success_keyword, "success")
	assertEquals(extra.balance_path, "data.balance")
	assertEquals(JSON.stringify(serialized).includes("super-secret"), false)
})

Deno.test("maskUrlCredentials keeps origin and path while dropping secret parts", () => {
	assertEquals(
		maskUrlCredentials("https://h.example/p?access_token=a&api-key=b&keep=c"),
		`https://h.example/p?access_token=${SECRET_MASK}&api-key=${SECRET_MASK}&keep=c`,
	)
	assertEquals(
		maskUrlCredentials("https://user:pw@h.example/p"),
		`https://${SECRET_MASK}@h.example/p`,
	)
	// Fragments can carry implicit-flow tokens and are not needed to identify a target.
	assertEquals(maskUrlCredentials("https://h.example/p#access_token=xyz"), "https://h.example/p")
	// Nothing sensitive: returned verbatim, so URL normalization cannot rewrite
	// stored config (no trailing slash appears).
	assertEquals(maskUrlCredentials("https://h.example"), "https://h.example")
	assertEquals(maskUrlCredentials("https://h.example/daily"), "https://h.example/daily")
	// Non-URL and non-http(s) values are left to the caller's own policy.
	assertEquals(maskUrlCredentials("data.balance"), null)
	assertEquals(maskUrlCredentials("ftp://h.example/x?token=t"), null)
})

Deno.test("redactPluginExtra masks known password fields and secret-shaped keys", () => {
	const fields = [
		{ key: "cookie", label: "Cookie", type: "password" as const },
		{ key: "checkin_url", label: "URL", type: "text" as const },
		{ key: "auth_mode", label: "Auth mode", type: "select" as const },
		{ key: "header_name", label: "Header", type: "text" as const },
		{ key: "success_keyword", label: "Keyword", type: "text" as const },
	]
	const out = redactPluginExtra({
		cookie: "session=x",
		checkin_url: "https://h.example/daily",
		auth_mode: "bearer",
		header_name: "X-Custom",
		success_keyword: "ok",
		sessionToken: "camel-secret",
	}, fields)

	assertEquals(out.cookie, SECRET_MASK)
	// Legitimate, non-secret config stays visible: masking these would break the
	// admin form (select options, header names, keyword matching).
	assertEquals(out.auth_mode, "bearer")
	assertEquals(out.header_name, "X-Custom")
	assertEquals(out.success_keyword, "ok")
	assertEquals(out.checkin_url, "https://h.example/daily")
	// camelCase secret keys are normalized before matching.
	assertEquals(out.sessionToken, SECRET_MASK)
})
