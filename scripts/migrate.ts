/**
 * One-shot migration: legacy Heimdall KV  ->  new schema.
 *
 * Run:
 *   deno run --unstable-kv -A scripts/migrate.ts --from ./old/heimdall.db [--to ./data/heimdall.db] [--dry]
 *
 * What it maps:
 *   - channels:  legacy `ChannelType` (+ baseUrl/baseUrlClaude/manualModels)
 *                -> per-protocol `compat` declarations.
 *   - settings:  flat `smtp*` + `checkinCron` -> nested `email` + `checkinHour`.
 *   - stats:     legacy daily / model-daily buckets -> new dated counters.
 *   - state:     `lastCheckinAt` -> check-in bookkeeping; `status` -> health.
 *
 * It only READS the legacy DB and WRITES the new DB; the source is untouched.
 * Re-running is safe (idempotent upserts), though it overwrites new-side
 * records for the same ids/dates.
 */

import type { Channel, ChannelCompat, ProtocolCompat } from "../src/types/channel.ts"
import type { ChannelHealth, HealthStatus, StatsCounters } from "../src/types/stats.ts"
import { initKv, getKv, KV_KEYS } from "../src/store/kv.ts"
import { upsertChannel, setHealth } from "../src/store/channels.ts"
import { updateSettings, type Settings } from "../src/store/settings.ts"
import { loadEnv } from "../src/config/env.ts"

// ── Legacy shapes (read-only) ───────────────────────────────────────────────

type LegacyChannelType =
	| "openai"
	| "claude"
	| "claude-compatible"
	| "openai+claude"
	| "openai+claude-compatible"

export interface LegacyChannel {
	id: string
	name: string
	notes?: string
	type: LegacyChannelType
	baseUrl: string
	baseUrlClaude?: string
	apiKey: string
	modelMap?: Record<string, string>
	manualModels?: string[]
	supportedModels?: string[]
	treat401AsCooldown?: boolean
	cooldownMs?: number
	cooldownMinutes?: number
	priority: number
	enabled: boolean
	pluginId?: string
	pluginExtra?: Record<string, string>
	checkinEnabled?: boolean
	createdAt: number
	updatedAt: number
}

interface LegacyState {
	channelId: string
	status?: string
	cooldownUntil?: number
	lastCheckinAt?: number
}

interface LegacyDailyStats {
	date: string
	requestCount?: number
	hits?: number
	inputTokens?: number
	outputTokens?: number
	totalTokens?: number
	model?: string
}

interface LegacySettings {
	proxyApiKey?: string
	smtpHost?: string
	smtpPort?: number
	smtpUser?: string
	smtpPass?: string
	smtpTo?: string
	checkinCron?: string
}

// ── Mapping helpers ─────────────────────────────────────────────────────────

const PLUGIN_ID_MAP: Record<string, string> = {
	openai_official: "openai-balance",
	newapi_balance: "newapi-balance",
	generic_checkin: "generic-checkin",
}

export function mapCompat(legacy: LegacyChannel): ChannelCompat {
	const base = legacy.baseUrl
	const claudeBase = legacy.baseUrlClaude || base
	const compat: ChannelCompat = {}
	switch (legacy.type) {
		case "openai":
			compat.openai = { baseUrl: base }
			break
		case "claude":
			compat.anthropic = { baseUrl: base }
			break
		case "claude-compatible":
			// A single OpenAI-format endpoint that also speaks the Claude protocol.
			compat.openai = { baseUrl: base }
			compat.anthropic = { baseUrl: base }
			break
		case "openai+claude":
		case "openai+claude-compatible":
			compat.openai = { baseUrl: base }
			compat.anthropic = { baseUrl: claudeBase }
			break
	}
	// Legacy manual/whitelist models become an advanced per-protocol override.
	const models = (legacy.manualModels ?? legacy.supportedModels)?.filter(Boolean)
	if (models && models.length > 0) {
		for (const proto of [compat.openai, compat.anthropic] as (ProtocolCompat | undefined)[]) {
			if (proto) proto.models = [...models]
		}
	}
	return compat
}

function toISO(ms: number | undefined): string {
	const n = typeof ms === "number" && Number.isFinite(ms) ? ms : Date.now()
	return new Date(n).toISOString()
}

export function mapChannel(legacy: LegacyChannel): Channel {
	return {
		id: legacy.id,
		name: legacy.name,
		enabled: legacy.enabled ?? true,
		priority: legacy.priority ?? 0,
		apiKey: legacy.apiKey ?? "",
		compat: mapCompat(legacy),
		modelMap: legacy.modelMap,
		cooldownMs: legacy.cooldownMs ??
			(legacy.cooldownMinutes != null ? Math.round(legacy.cooldownMinutes * 60_000) : undefined),
		treat401AsCooldown: legacy.treat401AsCooldown,
		pluginId: legacy.pluginId ? PLUGIN_ID_MAP[legacy.pluginId] ?? legacy.pluginId : undefined,
		pluginExtra: legacy.pluginExtra,
		checkinEnabled: legacy.checkinEnabled ?? false,
		createdAt: toISO(legacy.createdAt),
		updatedAt: toISO(legacy.updatedAt),
	}
}

export function parseCronHour(cron: string | undefined): number {
	if (!cron) return 8
	const fields = cron.trim().split(/\s+/)
	const hour = Number(fields[1])
	return Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : 8
}

export function mapSettings(legacy: LegacySettings): Partial<Settings> {
	const hasEmail = Boolean(legacy.smtpHost)
	const email: Settings["email"] = hasEmail
		? {
			enabled: true,
			host: legacy.smtpHost,
			port: legacy.smtpPort ?? 587,
			secure: false,
			user: legacy.smtpUser,
			pass: legacy.smtpPass,
			from: legacy.smtpUser,
			to: legacy.smtpTo
				? legacy.smtpTo.split(",").map((s) => s.trim()).filter(Boolean)
				: [],
		}
		: { enabled: false }
	return {
		proxyApiKey: legacy.proxyApiKey,
		email,
		checkinSchedulerEnabled: Boolean(legacy.checkinCron),
		checkinHour: parseCronHour(legacy.checkinCron),
	}
}

export function mapHealthStatus(status: string | undefined): HealthStatus {
	switch (status) {
		case "cooldown":
		case "uncertain":
		case "dead":
			return status
		default:
			return "available"
	}
}

export function mapCounters(s: LegacyDailyStats): StatsCounters {
	const requests = s.requestCount ?? s.hits ?? 0
	const promptTokens = s.inputTokens ?? 0
	const completionTokens = s.outputTokens ?? 0
	return {
		requests,
		// Legacy didn't split success/failure; treat recorded requests as successes.
		successes: requests,
		failures: 0,
		promptTokens,
		completionTokens,
		totalTokens: s.totalTokens ?? promptTokens + completionTokens,
	}
}

// ── Runner ──────────────────────────────────────────────────────────────────

interface Args {
	from: string
	to?: string
	dry: boolean
}

function parseArgs(argv: string[]): Args {
	let from = ""
	let to: string | undefined
	let dry = false
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i]
		if (a === "--from") from = argv[++i] ?? ""
		else if (a === "--to") to = argv[++i]
		else if (a === "--dry") dry = true
	}
	if (!from) {
		const dir = Deno.env.get("DATA_DIR")?.trim() || "./data"
		from = `${dir}/heimdall.db`
	}
	return { from, to, dry }
}

async function listValues<T>(kv: Deno.Kv, prefix: Deno.KvKey): Promise<T[]> {
	const out: T[] = []
	for await (const entry of kv.list<T>({ prefix })) out.push(entry.value)
	return out
}

async function migrate(args: Args): Promise<void> {
	const legacy = await Deno.openKv(args.from)
	const toPath = args.to ?? loadEnv().kvPath
	await initKv(toPath)
	const kv = getKv()

	const counts = { channels: 0, states: 0, dailyStats: 0, modelStats: 0, settings: 0 }

	// Channels.
	const channels = await listValues<LegacyChannel>(legacy, ["channels"])
	for (const legacyCh of channels) {
		if (!legacyCh?.id) continue
		const mapped = mapChannel(legacyCh)
		console.log(`channel ${mapped.id} (${mapped.name}): ${legacyCh.type} -> ${Object.keys(mapped.compat).join("+") || "none"}`)
		if (!args.dry) await upsertChannel(mapped)
		counts.channels++
	}

	// Per-channel state -> health + check-in bookkeeping.
	const states = await listValues<LegacyState>(legacy, ["state"])
	for (const st of states) {
		if (!st?.channelId) continue
		if (!args.dry) {
			const health: ChannelHealth = {
				channelId: st.channelId,
				status: mapHealthStatus(st.status),
				consecutiveFailures: 0,
				cooldownUntil: st.cooldownUntil || undefined,
			}
			await setHealth(health)
			if (st.lastCheckinAt && st.lastCheckinAt > 0) {
				await kv.set(KV_KEYS.checkin(st.channelId), { lastCheckinAt: st.lastCheckinAt })
			}
		}
		counts.states++
	}

	// Daily stats.
	for await (const entry of legacy.list<LegacyDailyStats>({ prefix: ["daily_stats"] })) {
		const date = String(entry.key[1] ?? entry.value.date)
		if (!date) continue
		if (!args.dry) await kv.set(KV_KEYS.dailyStats(date), mapCounters(entry.value))
		counts.dailyStats++
	}

	// Per-model daily stats.
	for await (const entry of legacy.list<LegacyDailyStats>({ prefix: ["model_daily_stats"] })) {
		const date = String(entry.key[1] ?? entry.value.date)
		const model = String(entry.key[2] ?? entry.value.model ?? "unknown")
		if (!date || !model) continue
		if (!args.dry) await kv.set(KV_KEYS.modelDailyStats(date, model), mapCounters(entry.value))
		counts.modelStats++
	}

	// Settings.
	const legacySettings = (await legacy.get<LegacySettings>(["settings"])).value
	if (legacySettings) {
		const mapped = mapSettings(legacySettings)
		console.log(`settings: email=${mapped.email?.enabled ? "on" : "off"}, checkinHour=${mapped.checkinHour}`)
		if (!args.dry) await updateSettings(mapped)
		counts.settings = 1
	}

	legacy.close()
	console.log(
		`\n${args.dry ? "[dry-run] would migrate" : "migrated"}: ` +
			`${counts.channels} channels, ${counts.states} states, ` +
			`${counts.dailyStats} daily + ${counts.modelStats} model-daily stat buckets, ` +
			`${counts.settings} settings record.`,
	)
	console.log(`source: ${args.from}  ->  target: ${toPath}`)
}

if (import.meta.main) {
	const args = parseArgs(Deno.args)
	try {
		await Deno.stat(args.from)
	} catch {
		console.error(`legacy KV not found at "${args.from}" (pass --from <path>)`)
		Deno.exit(1)
	}
	await migrate(args)
}
