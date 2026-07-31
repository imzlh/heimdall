import { getKv, KV_KEYS } from "./kv.ts"

/** Global, workspace-wide settings. Persisted as a single KV record. */
export interface Settings {
	/**
	 * Gateway credential required on inbound proxy requests. Generated on first
	 * run if absent. SECRET: redacted by the admin API on read.
	 */
	proxyApiKey?: string
	/** Default cooldown applied when a channel has no override. */
	defaultCooldownMs?: number
	/** SMTP/email notification config. */
	email?: {
		enabled: boolean
		host?: string
		port?: number
		secure?: boolean
		user?: string
		pass?: string
		from?: string
		to?: string[]
		/** Allow self-signed SMTP certificates (default: false). */
		allowSelfSigned?: boolean
	}
	/** Whether the background check-in scheduler runs. */
	checkinSchedulerEnabled?: boolean
	/** Cron-ish daily hour (0-23, local) for scheduled check-ins. */
	checkinHour?: number
	/**
	 * Public inference requests allowed per minute, per client. A client is
	 * identified by (credential, real peer IP) so a shared proxy key does not
	 * collapse every caller into one global bucket. Zero disables limiting.
	 */
	rateLimitPerMin?: number
	/** File log rotation threshold in MiB. Applied when the service starts. */
	logMaxMb?: number
}

const DEFAULTS: Settings = {
	checkinSchedulerEnabled: false,
	checkinHour: 8,
	rateLimitPerMin: 120,
	logMaxMb: 10,
	email: { enabled: false },
}

export async function getSettings(): Promise<Settings> {
	const res = await getKv().get<Settings>(KV_KEYS.settings())
	return { ...DEFAULTS, ...(res.value ?? {}) }
}

export async function updateSettings(patch: Partial<Settings>): Promise<Settings> {
	const kv = getKv()
	for (let attempt = 0; attempt < 8; attempt++) {
		const entry = await kv.get<Settings>(KV_KEYS.settings())
		const current = { ...DEFAULTS, ...(entry.value ?? {}) }
		const next = { ...current, ...patch }
		const result = await kv.atomic().check(entry).set(KV_KEYS.settings(), next).commit()
		if (result.ok) return next
	}
	throw new Error("settings update contention")
}
