import { assertEquals } from "jsr:@std/assert"
import {
	mapChannel,
	mapCompat,
	mapCounters,
	mapHealthStatus,
	mapSettings,
	parseCronHour,
	type LegacyChannel,
} from "./migrate.ts"

function legacy(partial: Partial<LegacyChannel>): LegacyChannel {
	return {
		id: "c1",
		name: "Test",
		type: "openai",
		baseUrl: "https://api.openai.com/v1",
		apiKey: "sk-x",
		priority: 50,
		enabled: true,
		createdAt: 1_700_000_000_000,
		updatedAt: 1_700_000_000_000,
		...partial,
	}
}

Deno.test("mapCompat: openai -> openai only", () => {
	const c = mapCompat(legacy({ type: "openai" }))
	assertEquals(c.openai?.baseUrl, "https://api.openai.com/v1")
	assertEquals(c.anthropic, undefined)
})

Deno.test("mapCompat: claude -> anthropic only", () => {
	const c = mapCompat(legacy({ type: "claude", baseUrl: "https://api.anthropic.com" }))
	assertEquals(c.anthropic?.baseUrl, "https://api.anthropic.com")
	assertEquals(c.openai, undefined)
})

Deno.test("mapCompat: claude-compatible -> both protocols on same base", () => {
	const c = mapCompat(legacy({ type: "claude-compatible", baseUrl: "https://x.ai" }))
	assertEquals(c.openai?.baseUrl, "https://x.ai")
	assertEquals(c.anthropic?.baseUrl, "https://x.ai")
})

Deno.test("mapCompat: openai+claude -> split base urls", () => {
	const c = mapCompat(
		legacy({ type: "openai+claude", baseUrl: "https://oai.example", baseUrlClaude: "https://claude.example" }),
	)
	assertEquals(c.openai?.baseUrl, "https://oai.example")
	assertEquals(c.anthropic?.baseUrl, "https://claude.example")
})

Deno.test("mapCompat: manualModels become per-protocol override", () => {
	const c = mapCompat(legacy({ type: "claude-compatible", manualModels: ["m1", "m2"] }))
	assertEquals(c.openai?.models, ["m1", "m2"])
	assertEquals(c.anthropic?.models, ["m1", "m2"])
})

Deno.test("mapChannel: plugin id + cooldownMinutes + timestamps", () => {
	const ch = mapChannel(
		legacy({ pluginId: "newapi_balance", cooldownMinutes: 5, checkinEnabled: true }),
	)
	assertEquals(ch.pluginId, "newapi-balance")
	assertEquals(ch.cooldownMs, 300_000)
	assertEquals(ch.checkinEnabled, true)
	assertEquals(ch.createdAt, new Date(1_700_000_000_000).toISOString())
})

Deno.test("mapChannel: explicit cooldownMs wins over minutes", () => {
	const ch = mapChannel(legacy({ cooldownMs: 1234, cooldownMinutes: 99 }))
	assertEquals(ch.cooldownMs, 1234)
})

Deno.test("parseCronHour", () => {
	assertEquals(parseCronHour("0 8 * * *"), 8)
	assertEquals(parseCronHour("30 23 * * *"), 23)
	assertEquals(parseCronHour("bad"), 8)
	assertEquals(parseCronHour(undefined), 8)
	assertEquals(parseCronHour("0 99 * * *"), 8)
})

Deno.test("mapSettings: smtp -> nested email", () => {
	const s = mapSettings({
		proxyApiKey: "sk-1",
		smtpHost: "smtp.example",
		smtpPort: 465,
		smtpUser: "u@example",
		smtpPass: "p",
		smtpTo: "a@x.com, b@x.com",
		checkinCron: "0 9 * * *",
	})
	assertEquals(s.proxyApiKey, "sk-1")
	assertEquals(s.email?.enabled, true)
	assertEquals(s.email?.host, "smtp.example")
	assertEquals(s.email?.port, 465)
	assertEquals(s.email?.to, ["a@x.com", "b@x.com"])
	assertEquals(s.checkinSchedulerEnabled, true)
	assertEquals(s.checkinHour, 9)
})

Deno.test("mapSettings: no smtp -> email disabled", () => {
	const s = mapSettings({ proxyApiKey: "sk-1" })
	assertEquals(s.email?.enabled, false)
	assertEquals(s.checkinSchedulerEnabled, false)
})

Deno.test("mapHealthStatus", () => {
	assertEquals(mapHealthStatus("cooldown"), "cooldown")
	assertEquals(mapHealthStatus("dead"), "dead")
	assertEquals(mapHealthStatus("available"), "available")
	assertEquals(mapHealthStatus(undefined), "available")
	assertEquals(mapHealthStatus("weird"), "available")
})

Deno.test("mapCounters: requests counted as successes, total derived", () => {
	const c = mapCounters({ date: "2026-06-12", requestCount: 10, inputTokens: 100, outputTokens: 50 })
	assertEquals(c.requests, 10)
	assertEquals(c.successes, 10)
	assertEquals(c.failures, 0)
	assertEquals(c.promptTokens, 100)
	assertEquals(c.completionTokens, 50)
	assertEquals(c.totalTokens, 150)
})

Deno.test("mapCounters: legacy 'hits' fallback", () => {
	const c = mapCounters({ date: "2026-06-12", hits: 7 })
	assertEquals(c.requests, 7)
	assertEquals(c.successes, 7)
})
