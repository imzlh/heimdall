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
	/**
	 * Whether a conversational model may search the web.
	 *
	 * Absent means "on if a search key is configured". Set true to run on the
	 * scraped fallback alone, which is best-effort: a datacentre address is
	 * frequently served a challenge page rather than results, so a keyless
	 * deployment mostly gets "no results" and a reader sees a model that appears
	 * not to have looked. Set false to withhold search even where a key exists.
	 */
	webSearchEnabled?: boolean
	/**
	 * Starting cookie for the scraped search backend, as an operator pasted it.
	 *
	 * SECRET: a session credential, so the admin API masks it on read exactly like
	 * `proxyApiKey` and there is no route that returns it. It is set through its own
	 * endpoint rather than as an ordinary form field, because it is seed entropy
	 * rather than a value anyone edits in place.
	 *
	 * What it buys is narrow and worth stating so nobody expects more: a
	 * cookie-less request to the search host is occasionally answered by a page that
	 * ignores the query outright, and carrying cookies removes that floor. It does
	 * NOT improve ranking — see the measurements in
	 * `src/chat/tools/search-provider.ts`, which record that the host's habit of
	 * honouring only a query's first term is identical with no cookie, with a real
	 * browser's cookies, and with forged ones. Unused by the paid API backend.
	 */
	searchCookie?: string
	/**
	 * Whether a conversational model may read a web page. Defaults to true.
	 *
	 * Only ever fetches an address that already reached the conversation, from a
	 * user's own message or a search result, so the tool is inert until one does.
	 */
	fetchUrlEnabled?: boolean
	/**
	 * Whether a conversational model may keep durable notes. Defaults to false.
	 *
	 * Off by default because notes are global and permanent, and because they are
	 * the one place a single prompt injection becomes a lasting one: a page the
	 * model reads can suggest something worth remembering, and every later
	 * conversation then carries it. The notes are framed as data rather than
	 * instructions wherever they are injected, but an operator should choose to
	 * accept that exposure rather than inherit it.
	 */
	memoryEnabled?: boolean
	/**
	 * Absolute base URL at which this gateway is reachable from the public internet,
	 * e.g. `https://gw.example.com`. Empty means "not publicly reachable".
	 *
	 * Purely an operator assertion, and unverifiable by design: the gateway cannot
	 * know from the inside whether a name resolves to it from outside, or whether a
	 * reverse proxy terminates in front of it. Nothing routes traffic here — it only
	 * ever becomes a URL handed to an upstream that fetches it.
	 *
	 * What it buys is bandwidth. An inlined image is base64 in every request body
	 * and is re-sent on every round, so a 4 MB photograph costs 5.3 MB of upload
	 * each time the conversation continues. Given a public base URL, the gateway can
	 * hand out a link instead and the bytes leave once.
	 *
	 * NOT a secret, and deliberately not masked: it is the same hostname anyone
	 * talking to this gateway already knows. Assets referenced through it carry
	 * their own expiring signature, so publishing the base URL grants nothing on
	 * its own.
	 */
	publicBaseUrl?: string
	/**
	 * Days after which an untouched conversation is deleted, with its messages,
	 * run history, and any assets nothing else references.
	 *
	 * Absent or 0 means never, which is the default and the only safe one: chat
	 * history is what the operator authored, so an upgrade must not start deleting
	 * it on the strength of a number nobody chose. Every other retention window in
	 * this gateway governs derived data — statistics, run events, orphan files —
	 * and can afford a default precisely because none of it is the product.
	 *
	 * Worth setting nonetheless. Nothing else reclaims conversations, so an
	 * unattended instance grows until the stored-asset ceiling is reached; and
	 * because Deno KV shares the volume, a full disk stops proxy routing entirely.
	 * Aged by last activity, so a thread still in use never expires.
	 */
	chatRetentionDays?: number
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
	fetchUrlEnabled: true,
	memoryEnabled: false,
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
