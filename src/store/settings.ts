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
	/**
	 * Pins the model that executes `generate_image`. Absent or empty means the
	 * gateway picks the best reachable image model itself, preferring one served
	 * by the channel already answering the conversation.
	 *
	 * A pin is a preference, not a precondition: if the named model stops being
	 * reachable the gateway falls back to automatic selection rather than
	 * dropping the tool, because a gateway whose whole purpose is failover must
	 * not lose a capability just because one operator-named origin went away.
	 * Chat requests never select this model directly.
	 */
	imageGenerationModel?: string
	/**
	 * Whether a conversational model may generate images at all. Defaults to
	 * true, so image generation works as soon as any image endpoint is reachable.
	 *
	 * This is the deliberate off switch. It exists separately from
	 * `imageGenerationModel` because clearing a pin means "choose for me", which
	 * left no way to say "do not generate images even though you could" — and an
	 * operator who does not want chat spending image quota needs to be able to
	 * say exactly that.
	 */
	imageGenerationEnabled?: boolean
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
	imageGenerationEnabled: true,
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
