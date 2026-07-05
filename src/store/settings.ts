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
	}
	/** Whether the background check-in scheduler runs. */
	checkinSchedulerEnabled?: boolean
	/** Cron-ish daily hour (0-23, local) for scheduled check-ins. */
	checkinHour?: number
}

const DEFAULTS: Settings = {
	checkinSchedulerEnabled: false,
	checkinHour: 8,
	email: { enabled: false },
}

export async function getSettings(): Promise<Settings> {
	const res = await getKv().get<Settings>(KV_KEYS.settings())
	return { ...DEFAULTS, ...(res.value ?? {}) }
}

export async function updateSettings(patch: Partial<Settings>): Promise<Settings> {
	const current = await getSettings()
	const next = { ...current, ...patch }
	await getKv().set(KV_KEYS.settings(), next)
	return next
}
