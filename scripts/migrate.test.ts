import { assertEquals } from "@std/assert"
import {
	type LegacyChannel,
	mapChannel,
	mapCompat,
	mapCounters,
	mapHealth,
	mapHealthStatus,
	mapSettings,
	migrate,
	parseArgs,
	parseCronHour,
} from "./migrate.ts"
import { assertRejects } from "@std/assert"
import { closeKv, initKv, KV_KEYS } from "../src/store/kv.ts"
import type { ChannelHealth, StatsCounters } from "../src/types/stats.ts"
import type { Settings } from "../src/store/settings.ts"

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
		legacy({
			type: "openai+claude",
			baseUrl: "https://oai.example",
			baseUrlClaude: "https://claude.example",
		}),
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
		legacy({
			notes: "migrated note",
			pluginId: "newapi_balance",
			cooldownMinutes: 5,
			checkinEnabled: true,
		}),
	)
	assertEquals(ch.notes, "migrated note")
	assertEquals(ch.pluginId, "newapi-balance")
	assertEquals(ch.bindings?.account, [{
		pluginId: "newapi-balance",
		role: "account",
		config: {},
	}])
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
	const c = mapCounters({
		date: "2026-06-12",
		requestCount: 10,
		inputTokens: 100,
		outputTokens: 50,
	})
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

Deno.test("mapCounters: preserves real StatsCounters split (successes/failures)", () => {
	const c = mapCounters({
		requests: 12,
		successes: 9,
		failures: 3,
		promptTokens: 200,
		completionTokens: 80,
		totalTokens: 280,
	})
	assertEquals(c.requests, 12)
	assertEquals(c.successes, 9)
	assertEquals(c.failures, 3)
	assertEquals(c.promptTokens, 200)
	assertEquals(c.completionTokens, 80)
	assertEquals(c.totalTokens, 280)
})

Deno.test("mapHealth: carries status, cooldown, failures and timestamps", () => {
	const h = mapHealth({
		channelId: "c1",
		status: "cooldown",
		cooldownUntil: 1_700_000_500_000,
		consecutiveFailures: 4,
		lastFailureAt: 1_700_000_400_000,
		lastError: "boom",
	})
	assertEquals(h.channelId, "c1")
	assertEquals(h.status, "cooldown")
	assertEquals(h.cooldownUntil, 1_700_000_500_000)
	assertEquals(h.consecutiveFailures, 4)
	assertEquals(h.lastFailureAt, 1_700_000_400_000)
	assertEquals(h.lastError, "boom")
})

Deno.test("migration requires an explicit source and rejects an in-place target", async () => {
	assertEquals(parseArgs([]).from, "")
	await assertRejects(
		() => migrate({ from: "/tmp/same.db", to: "/tmp/same.db", dry: false }),
		Error,
		"source and target",
	)
})

Deno.test({
	name: "migration dry-run does not create its target database",
	permissions: { env: true, read: true, write: true, ffi: true },
	fn: async () => {
		const dir = await Deno.makeTempDir()
		const from = `${dir}/legacy.db`
		const to = `${dir}/must-not-exist.db`
		const legacyKv = await Deno.openKv(from)
		legacyKv.close()
		try {
			await migrate({ from, to, dry: true })
			await assertRejects(() => Deno.stat(to), Deno.errors.NotFound)
		} finally {
			await Deno.remove(dir, { recursive: true })
		}
	},
})

Deno.test({
	name: "migration reads the real legacy prefixes and writes the new schema",
	permissions: { env: true, read: true, write: true, ffi: true },
	fn: async () => {
		const dir = await Deno.makeTempDir()
		const from = `${dir}/legacy.db`
		const to = `${dir}/new.db`

		// Seed a legacy DB using the SAME key-space as heimdall/src/store/*.
		const legacyKv = await Deno.openKv(from)
		await legacyKv.set(KV_KEYS.channel("c1"), {
			id: "c1",
			name: "Legacy One",
			type: "openai",
			baseUrl: "https://api.openai.com/v1",
			apiKey: "sk-legacy",
			priority: 50,
			enabled: true,
			createdAt: 1_700_000_000_000,
			updatedAt: 1_700_000_000_000,
		})
		// Health lives under ["health", id] as a full ChannelHealth.
		await legacyKv.set(KV_KEYS.health("c1"), {
			channelId: "c1",
			status: "cooldown",
			cooldownUntil: 1_700_000_900_000,
			consecutiveFailures: 3,
			lastError: "429 upstream",
		})
		// A protocol-scoped sub-row must be ignored by the migration.
		await legacyKv.set(KV_KEYS.protocolHealth("c1", "openai"), {
			channelId: "c1",
			status: "dead",
			consecutiveFailures: 99,
		})
		// Check-in bookkeeping lives under ["checkin", id].
		await legacyKv.set(KV_KEYS.checkin("c1"), { lastCheckinAt: 1_700_000_800_000 })
		// Stats live under ["stats","daily",date] and ["stats","model_daily",date,model].
		await legacyKv.set(
			KV_KEYS.dailyStats("2026-06-12"),
			{
				requests: 10,
				successes: 8,
				failures: 2,
				promptTokens: 100,
				completionTokens: 40,
				totalTokens: 140,
			} satisfies StatsCounters,
		)
		await legacyKv.set(
			KV_KEYS.modelDailyStats("2026-06-12", "gpt-4o"),
			{
				requests: 4,
				successes: 4,
				failures: 0,
				promptTokens: 60,
				completionTokens: 20,
				totalTokens: 80,
			} satisfies StatsCounters,
		)
		await legacyKv.set(KV_KEYS.settings(), {
			proxyApiKey: "sk-proxy",
			smtpHost: "smtp.example",
			smtpPort: 465,
			smtpUser: "u@example",
			smtpTo: "a@x.com, b@x.com",
			checkinCron: "0 9 * * *",
		})
		legacyKv.close()

		try {
			await migrate({ from, to, dry: false })

			// Re-open the migrated target through the shared singleton and assert
			// the NEW schema keys were populated from the legacy prefixes.
			const kv = await initKv(to)

			const health = (await kv.get<ChannelHealth>(KV_KEYS.health("c1"))).value
			assertEquals(health?.status, "cooldown")
			assertEquals(health?.cooldownUntil, 1_700_000_900_000)
			assertEquals(health?.consecutiveFailures, 3)
			assertEquals(health?.lastError, "429 upstream")

			const checkin = (await kv.get<{ lastCheckinAt: number }>(KV_KEYS.checkin("c1"))).value
			assertEquals(checkin?.lastCheckinAt, 1_700_000_800_000)

			const daily = (await kv.get<StatsCounters>(KV_KEYS.dailyStats("2026-06-12"))).value
			assertEquals(daily?.requests, 10)
			assertEquals(daily?.successes, 8)
			assertEquals(daily?.failures, 2)
			assertEquals(daily?.totalTokens, 140)

			const model = (await kv.get<StatsCounters>(
				KV_KEYS.modelDailyStats("2026-06-12", "gpt-4o"),
			)).value
			assertEquals(model?.requests, 4)
			assertEquals(model?.promptTokens, 60)

			const settings = (await kv.get<Settings>(KV_KEYS.settings())).value
			assertEquals(settings?.email?.enabled, true)
			assertEquals(settings?.email?.host, "smtp.example")
			assertEquals(settings?.checkinHour, 9)
		} finally {
			closeKv()
			await Deno.remove(dir, { recursive: true })
		}
	},
})
