import { Hono } from "hono"
import type { Settings } from "../../store/settings.ts"
import { getSettings, updateSettings } from "../../store/settings.ts"
import { newProxyApiKey } from "../../util/id.ts"
import { getImageModelCandidates } from "../../core/models/discovery.ts"
import { normalizeModelId } from "../../core/models/normalize.ts"

/**
 * Global settings endpoints. The SMTP password is a secret: it is redacted on
 * read, and on write an omitted password is backfilled from the stored value so
 * the UI can save other email fields without ever having to re-display or
 * re-enter the password.
 *
 * All settings live in a single KV record, which Deno KV refuses to store above
 * 64 KiB. Unbounded string and array fields therefore turned an oversized
 * request into a 500 thrown from inside the store; every field is length-checked
 * here so the caller gets a 400 that names what was too long.
 */

const PASS_MASK = "••••••••"
const KEY_MASK = "••••••••"

/**
 * Per-field bounds. Generous against real values — RFC 5321 caps an address at
 * 320 characters and a DNS name at 253 — while keeping the whole record far
 * inside the store's per-value limit.
 */
const MAX_PROXY_KEY_CHARS = 4_096
const MAX_MODEL_ID_CHARS = 512
/**
 * Ceiling on the pasted search cookie.
 *
 * A real jar for the scraped backend is around a kilobyte; this is slack for an
 * unusually long one and still far inside the record limit. The jar bounds what it
 * actually sends independently, so this only has to keep the stored record sane.
 */
const MAX_SEARCH_COOKIE_CHARS = 8_192
/**
 * Ceiling on the operator's public base URL. A hostname plus scheme and an
 * optional port has no legitimate reason to be long, and this value is prefixed
 * onto every asset link handed to an upstream.
 */
const MAX_PUBLIC_BASE_URL_CHARS = 512
const MAX_EMAIL_HOST_CHARS = 253
const MAX_EMAIL_ADDRESS_CHARS = 320
const MAX_EMAIL_PASS_CHARS = 1_024
const MAX_EMAIL_RECIPIENTS = 100

/**
 * Ceiling on the whole persisted record, measured on the merged result rather
 * than the patch. Mirrors the channel record cap: JSON bytes with headroom,
 * because KV stores a V8-serialized form whose exact size is not worth
 * predicting.
 */
const MAX_SETTINGS_RECORD_BYTES = 48 * 1024

const EMAIL_STRING_LIMITS = {
	host: MAX_EMAIL_HOST_CHARS,
	user: MAX_EMAIL_ADDRESS_CHARS,
	pass: MAX_EMAIL_PASS_CHARS,
	from: MAX_EMAIL_ADDRESS_CHARS,
} as const

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Why an operator's public base URL cannot be used, or null when it can.
 *
 * Empty is always valid and means "not publicly reachable" — that is how the
 * feature is switched back off.
 *
 * The checks are about what this value becomes: a URL handed to a third-party
 * upstream, which will fetch it. So it must be absolute and http(s) — a
 * scheme-relative or path-only value would be resolved against the upstream's own
 * origin, silently pointing it at itself — and it must carry no credentials,
 * query, or fragment, because the signed asset path is appended to it and any of
 * those would end up in the middle of the resulting URL.
 *
 * Deliberately NOT checked: whether the host actually resolves to this gateway.
 * That is unknowable from the inside — a reverse proxy, a tunnel, or split-horizon
 * DNS all make the answer differ by vantage point — so it stays an operator
 * assertion, and a wrong one degrades to an upstream that cannot fetch the image
 * rather than to anything unsafe.
 */
function publicBaseUrlProblem(raw: string): string | null {
	const value = raw.trim()
	if (!value) return null
	if (value.length > MAX_PUBLIC_BASE_URL_CHARS) {
		return `publicBaseUrl must be at most ${MAX_PUBLIC_BASE_URL_CHARS} characters`
	}
	let url: URL
	try {
		url = new URL(value)
	} catch {
		return "publicBaseUrl must be an absolute URL, e.g. https://gateway.example.com"
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") {
		return "publicBaseUrl must use http or https"
	}
	if (url.username || url.password) return "publicBaseUrl must not contain credentials"
	if (url.search || url.hash) return "publicBaseUrl must not contain a query or fragment"
	return null
}

function settingsInputError(value: unknown): string | null {
	if (!isRecord(value)) return "body must be a JSON object"
	if (
		value.proxyApiKey !== undefined && typeof value.proxyApiKey === "string" &&
		value.proxyApiKey.length > MAX_PROXY_KEY_CHARS
	) return `proxyApiKey must be at most ${MAX_PROXY_KEY_CHARS} characters`
	if (value.imageGenerationModel !== undefined) {
		if (typeof value.imageGenerationModel !== "string") {
			return "imageGenerationModel must be a string"
		}
		if (value.imageGenerationModel.length > MAX_MODEL_ID_CHARS) {
			return `imageGenerationModel must be at most ${MAX_MODEL_ID_CHARS} characters`
		}
	}
	if (
		value.imageGenerationEnabled !== undefined &&
		typeof value.imageGenerationEnabled !== "boolean"
	) {
		return "imageGenerationEnabled must be a boolean"
	}
	// Each of these is tri-state on the wire: absent leaves the stored value
	// alone, and for search absent also carries its own meaning — on when a key
	// is configured. Rejecting null rather than coercing it keeps a client that
	// sends one from silently getting the default it did not ask for.
	for (const key of ["webSearchEnabled", "fetchUrlEnabled", "memoryEnabled"] as const) {
		if (value[key] !== undefined && typeof value[key] !== "boolean") {
			return `${key} must be a boolean`
		}
	}
	if (value.searchCookie !== undefined) {
		if (typeof value.searchCookie !== "string") return "searchCookie must be a string"
		if (value.searchCookie.length > MAX_SEARCH_COOKIE_CHARS) {
			return `searchCookie must be at most ${MAX_SEARCH_COOKIE_CHARS} characters`
		}
	}
	if (value.publicBaseUrl !== undefined) {
		if (typeof value.publicBaseUrl !== "string") return "publicBaseUrl must be a string"
		const invalid = publicBaseUrlProblem(value.publicBaseUrl)
		if (invalid) return invalid
	}
	if (value.email !== undefined) {
		if (!isRecord(value.email)) return "email must be an object"
		if (typeof value.email.enabled !== "boolean") return "email.enabled must be a boolean"
		for (const key of ["host", "user", "pass", "from"] as const) {
			const field = value.email[key]
			if (field === undefined) continue
			if (typeof field !== "string") return `email.${key} must be a string`
			if (field.length > EMAIL_STRING_LIMITS[key]) {
				return `email.${key} must be at most ${EMAIL_STRING_LIMITS[key]} characters`
			}
		}
		if (
			value.email.port !== undefined &&
			(!Number.isInteger(value.email.port) || Number(value.email.port) < 1 ||
				Number(value.email.port) > 65_535)
		) return "email.port must be an integer between 1 and 65535"
		if (
			value.email.secure !== undefined && typeof value.email.secure !== "boolean"
		) {
			return "email.secure must be a boolean"
		}
		if (
			value.email.allowSelfSigned !== undefined &&
			typeof value.email.allowSelfSigned !== "boolean"
		) return "email.allowSelfSigned must be a boolean"
		if (value.email.to !== undefined) {
			if (
				!Array.isArray(value.email.to) ||
				value.email.to.some((entry) => typeof entry !== "string")
			) return "email.to must be an array of strings"
			if (value.email.to.length > MAX_EMAIL_RECIPIENTS) {
				return `email.to must contain at most ${MAX_EMAIL_RECIPIENTS} addresses`
			}
			if (value.email.to.some((entry: string) => entry.length > MAX_EMAIL_ADDRESS_CHARS)) {
				return `email.to addresses must be at most ${MAX_EMAIL_ADDRESS_CHARS} characters`
			}
		}
	}
	if (
		value.defaultCooldownMs !== undefined &&
		(!Number.isInteger(value.defaultCooldownMs) || Number(value.defaultCooldownMs) < 0)
	) return "defaultCooldownMs must be a non-negative integer"
	return null
}

/**
 * Explicit write whitelist. `updateSettings` merges its patch straight into the
 * stored KV record (`{...current, ...patch}`), so casting the request body to
 * `Partial<Settings>` let any unknown key be persisted forever — unbounded
 * attacker-chosen keys growing a single KV value, and future real setting names
 * silently pre-seeded with junk. Unknown keys are dropped rather than rejected so
 * an older/newer UI build can keep saving the fields it does know about.
 */
const SETTINGS_KEYS = [
	"proxyApiKey",
	"defaultCooldownMs",
	"imageGenerationModel",
	"imageGenerationEnabled",
	"webSearchEnabled",
	"searchCookie",
	"fetchUrlEnabled",
	"memoryEnabled",
	"publicBaseUrl",
	"chatRetentionDays",
	"email",
	"checkinSchedulerEnabled",
	"checkinHour",
	"rateLimitPerMin",
	"logMaxMb",
] as const satisfies ReadonlyArray<keyof Settings>

type EmailSettings = NonNullable<Settings["email"]>

const EMAIL_KEYS = [
	"enabled",
	"host",
	"port",
	"secure",
	"user",
	"pass",
	"from",
	"to",
	"allowSelfSigned",
] as const satisfies ReadonlyArray<keyof EmailSettings>

function pickEmail(value: Record<string, unknown>): EmailSettings {
	const out: Record<string, unknown> = {}
	for (const key of EMAIL_KEYS) {
		if (Object.hasOwn(value, key)) out[key] = value[key]
	}
	return out as EmailSettings
}

/** Copy only known settings keys out of an already-validated request body. */
function pickSettings(raw: Record<string, unknown>): Partial<Settings> {
	const patch: Record<string, unknown> = {}
	for (const key of SETTINGS_KEYS) {
		if (!Object.hasOwn(raw, key)) continue
		const value = raw[key]
		patch[key] = key === "email" && isRecord(value) ? pickEmail(value) : value
	}
	return patch as Partial<Settings>
}

function invalidInteger(
	patch: Partial<Settings>,
	key: "checkinHour" | "rateLimitPerMin" | "logMaxMb" | "chatRetentionDays",
	min: number,
	max: number,
): string | null {
	const value = patch[key]
	if (value === undefined) return null
	return Number.isInteger(value) && value >= min && value <= max
		? null
		: `${key} must be an integer between ${min} and ${max}`
}

function redact(settings: Settings): Settings {
	const out: Settings = {
		...settings,
		proxyApiKey: settings.proxyApiKey ? KEY_MASK : undefined,
		// A session credential, so it is never returned. Only its presence is, which
		// is all the console needs to show "configured" and offer a clear button.
		searchCookie: settings.searchCookie ? KEY_MASK : undefined,
	}
	if (settings.email) {
		out.email = { ...settings.email, pass: settings.email.pass ? PASS_MASK : undefined }
	}
	return out
}

/**
 * Settings as the console needs to render them. Search is intentionally
 * tri-state in storage: absent follows the presence of TAVILY_API_KEY. Expose
 * the effective value and whether it is automatic without exposing the key.
 *
 * `searchCookieConfigured` exists for the same reason in miniature: the cookie is
 * masked on read, and a mask is indistinguishable from a real value to a client
 * deciding whether to offer "clear". A boolean says exactly what the console needs
 * and carries none of the credential.
 */
function present(settings: Settings): Settings & {
	webSearchEffective: boolean
	webSearchAutomatic: boolean
	searchCookieConfigured: boolean
} {
	let hasSearchKey = false
	try {
		hasSearchKey = Boolean(Deno.env.get("TAVILY_API_KEY")?.trim())
	} catch {
		// A restricted embedding may deny environment reads. That is equivalent to
		// no configured key for the console's effective-state indicator.
	}
	return {
		...redact(settings),
		webSearchEffective: settings.webSearchEnabled ?? hasSearchKey,
		webSearchAutomatic: settings.webSearchEnabled === undefined,
		searchCookieConfigured: Boolean(settings.searchCookie?.trim()),
	}
}

export function createSettingsApp(): Hono {
	const app = new Hono()

	app.get("/", async (c) => {
		return c.json({ settings: present(await getSettings()) })
	})

	/**
	 * Reveal the proxy key in full, on explicit request.
	 *
	 * `GET /settings` masks it, which is right for a page that renders on every
	 * visit. But the startup banner tells the operator to copy the key from the
	 * UI, and before this route the only endpoint that returned a real key was
	 * `POST /proxy-key/regenerate` — so the sole way to read the first-run key
	 * was to destroy it and take the replacement, invalidating every client
	 * already configured with it.
	 *
	 * Kept as a separate route rather than unmasking `GET /settings` so
	 * revealing stays a deliberate act: it is a distinct audit-log line, and the
	 * key does not ride along in every settings poll.
	 */
	app.get("/proxy-key", async (c) => {
		const { proxyApiKey } = await getSettings()
		if (!proxyApiKey) {
			return c.json(
				{ error: { message: "no proxy key is configured", type: "invalid_request_error" } },
				404,
			)
		}
		return c.json({ proxyApiKey })
	})

	app.post("/proxy-key/regenerate", async (c) => {
		const proxyApiKey = newProxyApiKey()
		const updated = await updateSettings({ proxyApiKey })
		return c.json({ proxyApiKey, settings: present(updated) })
	})

	/**
	 * Seed the scraped search backend's cookie.
	 *
	 * A route of its own rather than a field on `PUT /settings`, because this is an
	 * action taken once with a value pasted out of a browser, not a preference
	 * anyone edits in place. Two things follow from that: the write is a distinct
	 * audit-log line, and the value never has to be rendered into a form — the
	 * console shows only whether one is configured, and `GET /settings` masks it.
	 *
	 * The response deliberately does not echo the cookie back. Nothing needs it, and
	 * a credential that is never returned cannot be read out of a settings poll.
	 */
	app.post("/search-cookie", async (c) => {
		const raw = await c.req.json<unknown>().catch(() => null)
		if (!isRecord(raw) || typeof raw.cookie !== "string") {
			return c.json({
				error: { message: "cookie must be a string", type: "invalid_request_error" },
			}, 400)
		}
		const cookie = raw.cookie.trim()
		if (!cookie) {
			return c.json({
				error: {
					message: "cookie must not be empty; use DELETE to clear it",
					type: "invalid_request_error",
				},
			}, 400)
		}
		if (cookie.length > MAX_SEARCH_COOKIE_CHARS) {
			return c.json({
				error: {
					message: `cookie must be at most ${MAX_SEARCH_COOKIE_CHARS} characters`,
					type: "invalid_request_error",
				},
			}, 400)
		}
		const updated = await updateSettings({ searchCookie: cookie })
		return c.json({ settings: present(updated) })
	})

	/** Clear the seeded cookie. Idempotent: clearing an unset value is a success. */
	app.delete("/search-cookie", async (c) => {
		const updated = await updateSettings({ searchCookie: "" })
		return c.json({ settings: present(updated) })
	})

	app.put("/", async (c) => {
		const raw = await c.req.json<unknown>().catch(() => null)
		const inputError = settingsInputError(raw)
		if (inputError) {
			return c.json({ error: { message: inputError, type: "invalid_request_error" } }, 400)
		}
		// Unknown keys are dropped here, before anything reaches the store.
		const patch = pickSettings(raw as Record<string, unknown>)
		for (
			const error of [
				invalidInteger(patch, "checkinHour", 0, 23),
				invalidInteger(patch, "rateLimitPerMin", 0, 10_000),
				invalidInteger(patch, "logMaxMb", 1, 500),
				// 0 is how retention is switched off, so the floor is 0 rather than 1. The
				// ceiling is a decade: past that the setting is indistinguishable from
				// never, and a stray large number should not read as deliberate policy.
				invalidInteger(patch, "chatRetentionDays", 0, 3_650),
			]
		) {
			if (error) {
				return c.json({ error: { message: error, type: "invalid_request_error" } }, 400)
			}
		}
		if (
			patch.checkinSchedulerEnabled !== undefined &&
			typeof patch.checkinSchedulerEnabled !== "boolean"
		) {
			return c.json({
				error: {
					message: "checkinSchedulerEnabled must be a boolean",
					type: "invalid_request_error",
				},
			}, 400)
		}
		if (
			patch.imageGenerationEnabled !== undefined &&
			typeof patch.imageGenerationEnabled !== "boolean"
		) {
			return c.json({
				error: {
					message: "imageGenerationEnabled must be a boolean",
					type: "invalid_request_error",
				},
			}, 400)
		}
		for (const key of ["webSearchEnabled", "fetchUrlEnabled", "memoryEnabled"] as const) {
			if (patch[key] !== undefined && typeof patch[key] !== "boolean") {
				return c.json({
					error: { message: `${key} must be a boolean`, type: "invalid_request_error" },
				}, 400)
			}
		}
		if (
			Object.hasOwn(patch, "proxyApiKey") && patch.proxyApiKey !== undefined &&
			typeof patch.proxyApiKey !== "string"
		) {
			return c.json({
				error: { message: "proxyApiKey must be a string", type: "invalid_request_error" },
			}, 400)
		}

		const current = await getSettings()

		if (patch.imageGenerationModel !== undefined) {
			const selected = normalizeModelId(patch.imageGenerationModel)
			if (!selected) {
				// Clearing the field hands the choice back to the gateway. Use
				// `imageGenerationEnabled: false` to switch generation off instead.
				patch.imageGenerationModel = ""
			} else {
				// Only a pin the operator is actually changing is validated. Rejecting an
				// unchanged one locked the whole settings page whenever the pinned
				// channel went down: the console resends every field on every save, so
				// editing the log size failed with an error about image generation, and
				// the documented remedy — switching generation off — failed the same way
				// because that request carries the pin too. The runtime already falls
				// back to automatic selection when a pin stops being served, so a stale
				// pin costs nothing until someone edits it.
				const current = await getSettings()
				const changed = normalizeModelId(current.imageGenerationModel) !== selected
				if (changed) {
					const candidates = await getImageModelCandidates()
					if (!candidates.includes(selected)) {
						return c.json({
							error: {
								message: candidates.length === 0
									? "no reachable endpoint can generate images"
									: `imageGenerationModel is not served by a reachable image-generation endpoint (available: ${
										candidates.join(", ")
									})`,
								type: "invalid_request_error",
							},
						}, 400)
					}
				}
				patch.imageGenerationModel = selected
			}
		}

		// Disabling mail clears its stored credentials. Otherwise preserve the SMTP
		// password when the client sends the redacted mask or leaves it empty.
		if (patch.email) {
			if (!patch.email.enabled) {
				patch.email = { enabled: false }
			} else {
				const incomingPass = patch.email.pass
				if (!incomingPass || incomingPass === PASS_MASK) {
					patch.email = { ...patch.email, pass: current.email?.pass }
				}
			}
		}

		// Never let a masked/empty proxy key overwrite the real one.
		if (
			patch.proxyApiKey === undefined || patch.proxyApiKey === KEY_MASK ||
			patch.proxyApiKey === ""
		) {
			delete patch.proxyApiKey
		}

		// Same rule for the search cookie, for the same reason: the console resends
		// every field it knows about on every save, so a masked value arriving back
		// must mean "unchanged" rather than "clear it". Clearing is a deliberate act
		// with its own route.
		if (
			patch.searchCookie === undefined || patch.searchCookie === KEY_MASK ||
			patch.searchCookie.trim() === ""
		) {
			delete patch.searchCookie
		}

		// Measured on the merged record, after the backfills above: what matters is
		// the size of what would actually be written, not of the patch.
		const merged = { ...current, ...patch }
		const bytes = new TextEncoder().encode(JSON.stringify(merged) ?? "").byteLength
		if (bytes > MAX_SETTINGS_RECORD_BYTES) {
			return c.json({
				error: {
					message:
						`settings are too large (${bytes} bytes; limit ${MAX_SETTINGS_RECORD_BYTES})`,
					type: "invalid_request_error",
				},
			}, 400)
		}

		const updated = await updateSettings(patch)
		return c.json({ settings: present(updated) })
	})

	return app
}
