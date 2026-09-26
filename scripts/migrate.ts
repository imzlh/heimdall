/**
 * One-shot migration: legacy Heimdall KV  ->  new schema.
 *
 * Run:
 *   deno run --unstable-kv -A scripts/migrate.ts --from ./old/heimdall.db [--to ./data/heimdall.db] [--dry]
 *
 * What it maps (source key-space matches the reference impl in `heimdall/`):
 *   - channels:  `["channels", id]` legacy `ChannelType` (+ baseUrl/
 *                baseUrlClaude/manualModels) -> per-protocol `compat`.
 *   - settings:  `["settings"]` flat `smtp*` + `checkinCron`
 *                -> nested `email` + `checkinHour`.
 *   - stats:     `["stats","daily",date]` and `["stats","model_daily",date,
 *                model]` counters -> new dated counters (same key-space).
 *   - health:    `["health", id]` `ChannelHealth` (`status`/`cooldownUntil`/
 *                `consecutiveFailures`/timestamps) -> new health.
 *   - check-in:  `["checkin", id]` `{ lastCheckinAt }` -> check-in bookkeeping.
 *
 * It only READS the legacy DB and WRITES the new DB; the source is untouched.
 * Re-running is safe (idempotent upserts), though it overwrites new-side
 * records for the same ids/dates.
 */

import type { Channel, ChannelCompat, ProtocolCompat } from "../src/types/channel.ts"
import type { ChannelHealth, HealthStatus, StatsCounters } from "../src/types/stats.ts"
import { closeKv, initKv, KV_KEYS } from "../src/store/kv.ts"
import { setHealth, upsertChannel } from "../src/store/channels.ts"
import { type Settings, updateSettings } from "../src/store/settings.ts"
import { loadEnv } from "../src/config/env.ts"
import { resolve } from "node:path"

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

// Legacy health, stored under ["health", id] (see heimdall/src/store/channels.ts).
interface LegacyHealth {
	channelId: string
	status?: string
	cooldownUntil?: number
	consecutiveFailures?: number
	lastSuccessAt?: number
	lastFailureAt?: number
	lastProbeAt?: number
	lastError?: string
}

// Legacy check-in bookkeeping, stored under ["checkin", id] (see scheduler.ts).
interface LegacyCheckin {
	lastCheckinAt?: number
}

/**
 * Legacy stat bucket, stored under ["stats","daily",date] and
 * ["stats","model_daily",date,model] (see heimdall/src/store/stats.ts). These
 * are already `StatsCounters`-shaped. Older `requestCount`/`inputTokens` field
 * names are tolerated as a fallback for pre-refactor databases.
 */
interface LegacyDailyStats {
	requests?: number
	successes?: number
	failures?: number
	promptTokens?: number
	completionTokens?: number
	totalTokens?: number
	// Pre-refactor fallbacks.
	date?: string
	requestCount?: number
	hits?: number
	inputTokens?: number
	outputTokens?: number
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
	const pluginId = legacy.pluginId ? PLUGIN_ID_MAP[legacy.pluginId] ?? legacy.pluginId : undefined
	return {
		id: legacy.id,
		name: legacy.name,
		notes: legacy.notes,
		enabled: legacy.enabled ?? true,
		priority: legacy.priority ?? 0,
		apiKey: legacy.apiKey ?? "",
		compat: mapCompat(legacy),
		modelMap: legacy.modelMap,
		cooldownMs: legacy.cooldownMs ??
			(legacy.cooldownMinutes != null
				? Math.round(legacy.cooldownMinutes * 60_000)
				: undefined),
		treat401AsCooldown: legacy.treat401AsCooldown,
		pluginId,
		pluginExtra: legacy.pluginExtra,
		bindings: pluginId
			? {
				account: [{ pluginId, role: "account", config: legacy.pluginExtra ?? {} }],
			}
			: undefined,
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
			to: legacy.smtpTo ? legacy.smtpTo.split(",").map((s) => s.trim()).filter(Boolean) : [],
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
	const requests = s.requests ?? s.requestCount ?? s.hits ?? 0
	const promptTokens = s.promptTokens ?? s.inputTokens ?? 0
	const completionTokens = s.completionTokens ?? s.outputTokens ?? 0
	// Newer heimdall already splits success/failure; only synthesize when the
	// source predates that split (successes/failures absent).
	const hasSplit = s.successes != null || s.failures != null
	const successes = hasSplit ? s.successes ?? 0 : requests
	const failures = hasSplit ? s.failures ?? 0 : 0
	return {
		requests,
		successes,
		failures,
		promptTokens,
		completionTokens,
		totalTokens: s.totalTokens ?? promptTokens + completionTokens,
	}
}

/** Map a legacy health record to the new `ChannelHealth`, preserving fields. */
export function mapHealth(h: LegacyHealth): ChannelHealth {
	return {
		channelId: h.channelId,
		status: mapHealthStatus(h.status),
		consecutiveFailures: h.consecutiveFailures ?? 0,
		cooldownUntil: h.cooldownUntil || undefined,
		lastSuccessAt: h.lastSuccessAt,
		lastFailureAt: h.lastFailureAt,
		lastProbeAt: h.lastProbeAt,
		lastError: h.lastError,
	}
}

// ── Runner ──────────────────────────────────────────────────────────────────

export interface Args {
	from: string
	to?: string
	dry: boolean
}

export function parseArgs(argv: string[]): Args {
	let from = ""
	let to: string | undefined
	let dry = false
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i]
		if (a === "--from") from = argv[++i] ?? ""
		else if (a === "--to") to = argv[++i]
		else if (a === "--dry") dry = true
	}
	return { from, to, dry }
}

async function listValues<T>(kv: Deno.Kv, prefix: Deno.KvKey): Promise<T[]> {
	const out: T[] = []
	for await (const entry of kv.list<T>({ prefix })) out.push(entry.value)
	return out
}

export async function migrate(args: Args): Promise<void> {
	const toPath = args.to ?? loadEnv().kvPath
	if (!args.dry && resolve(args.from) === resolve(toPath)) {
		throw new Error("migration source and target must be different files")
	}
	const legacy = await Deno.openKv(args.from)
	let kv: Deno.Kv | null = null
	try {
		// A dry run must not create or mutate the destination database.
		kv = args.dry ? null : await initKv(toPath)

		const counts = {
			channels: 0,
			health: 0,
			checkins: 0,
			dailyStats: 0,
			modelStats: 0,
			settings: 0,
		}

		// Channels: ["channels", id].
		const channels = await listValues<LegacyChannel>(legacy, KV_KEYS.channelPrefix())
		for (const legacyCh of channels) {
			if (!legacyCh?.id) continue
			const mapped = mapChannel(legacyCh)
			console.log(
				`channel ${mapped.id} (${mapped.name}): ${legacyCh.type} -> ${
					Object.keys(mapped.compat).join("+") || "none"
				}`,
			)
			if (!args.dry) await upsertChannel(mapped)
			counts.channels++
		}

		// Health: ["health", id]. Legacy stored the full ChannelHealth here, so
		// status/cooldownUntil/consecutiveFailures/timestamps carry over intact.
		for await (const entry of legacy.list<LegacyHealth>({ prefix: KV_KEYS.healthPrefix() })) {
			// Skip any protocol-scoped sub-rows (["health", id, protocol]).
			if (entry.key.length !== 2) continue
			const channelId = String(entry.key[1] ?? entry.value.channelId ?? "")
			if (!channelId) continue
			if (!args.dry) await setHealth(mapHealth({ ...entry.value, channelId }))
			counts.health++
		}

		// Check-in bookkeeping: ["checkin", id] -> { lastCheckinAt }.
		for await (const entry of legacy.list<LegacyCheckin>({ prefix: KV_KEYS.checkinPrefix() })) {
			const channelId = String(entry.key[1] ?? "")
			const lastCheckinAt = entry.value?.lastCheckinAt
			if (!channelId || !lastCheckinAt || lastCheckinAt <= 0) continue
			if (!args.dry) await kv!.set(KV_KEYS.checkin(channelId), { lastCheckinAt })
			counts.checkins++
		}

		// Daily stats: ["stats", "daily", date].
		for await (
			const entry of legacy.list<LegacyDailyStats>({ prefix: KV_KEYS.dailyStatsPrefix() })
		) {
			const date = String(entry.key[2] ?? entry.value.date ?? "")
			if (!date) continue
			if (!args.dry) await kv!.set(KV_KEYS.dailyStats(date), mapCounters(entry.value))
			counts.dailyStats++
		}

		// Per-model daily stats: ["stats", "model_daily", date, model].
		for await (
			const entry of legacy.list<LegacyDailyStats>({ prefix: ["stats", "model_daily"] })
		) {
			const date = String(entry.key[2] ?? entry.value.date ?? "")
			const model = String(entry.key[3] ?? entry.value.model ?? "unknown")
			if (!date || !model) continue
			if (!args.dry) {
				await kv!.set(KV_KEYS.modelDailyStats(date, model), mapCounters(entry.value))
			}
			counts.modelStats++
		}

		// Settings.
		const legacySettings = (await legacy.get<LegacySettings>(["settings"])).value
		if (legacySettings) {
			const mapped = mapSettings(legacySettings)
			console.log(
				`settings: email=${
					mapped.email?.enabled ? "on" : "off"
				}, checkinHour=${mapped.checkinHour}`,
			)
			if (!args.dry) await updateSettings(mapped)
			counts.settings = 1
		}

		console.log(
			`\n${args.dry ? "[dry-run] would migrate" : "migrated"}: ` +
				`${counts.channels} channels, ${counts.health} health, ${counts.checkins} check-ins, ` +
				`${counts.dailyStats} daily + ${counts.modelStats} model-daily stat buckets, ` +
				`${counts.settings} settings record.`,
		)
		console.log(`source: ${args.from}  ->  target: ${toPath}`)
	} finally {
		legacy.close()
		if (kv) closeKv()
	}
}

if (import.meta.main) {
	const args = parseArgs(Deno.args)
	if (!args.from) {
		console.error("missing required --from <legacy-kv-path>")
		Deno.exit(1)
	}
	try {
		await Deno.stat(args.from)
	} catch {
		console.error(`legacy KV not found at "${args.from}" (pass --from <path>)`)
		Deno.exit(1)
	}
	await migrate(args)
}
