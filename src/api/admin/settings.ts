import { Hono } from "hono"
import type { Settings } from "../../store/settings.ts"
import { getSettings, updateSettings } from "../../store/settings.ts"
import { newProxyApiKey } from "../../util/id.ts"

/**
 * Global settings endpoints. The SMTP password is a secret: it is redacted on
 * read, and on write an omitted password is backfilled from the stored value so
 * the UI can save other email fields without ever having to re-display or
 * re-enter the password.
 */

const PASS_MASK = "••••••••"
const KEY_MASK = "••••••••"

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function settingsInputError(value: unknown): string | null {
	if (!isRecord(value)) return "body must be a JSON object"
	if (value.email !== undefined) {
		if (!isRecord(value.email)) return "email must be an object"
		if (typeof value.email.enabled !== "boolean") return "email.enabled must be a boolean"
		for (const key of ["host", "user", "pass", "from"] as const) {
			if (value.email[key] !== undefined && typeof value.email[key] !== "string") {
				return `email.${key} must be a string`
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
		if (
			value.email.to !== undefined &&
			(!Array.isArray(value.email.to) || value.email.to.some((entry) => typeof entry !== "string"))
		) return "email.to must be an array of strings"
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
	key: "checkinHour" | "rateLimitPerMin" | "logMaxMb",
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
	}
	if (settings.email) {
		out.email = { ...settings.email, pass: settings.email.pass ? PASS_MASK : undefined }
	}
	return out
}

export function createSettingsApp(): Hono {
	const app = new Hono()

	app.get("/", async (c) => {
		return c.json({ settings: redact(await getSettings()) })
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
		return c.json({ proxyApiKey, settings: redact(updated) })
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
			Object.hasOwn(patch, "proxyApiKey") && patch.proxyApiKey !== undefined &&
			typeof patch.proxyApiKey !== "string"
		) {
			return c.json({
				error: { message: "proxyApiKey must be a string", type: "invalid_request_error" },
			}, 400)
		}

		const current = await getSettings()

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
			patch.proxyApiKey === undefined || patch.proxyApiKey === KEY_MASK || patch.proxyApiKey === ""
		) {
			delete patch.proxyApiKey
		}

		const updated = await updateSettings(patch)
		return c.json({ settings: redact(updated) })
	})

	return app
}
