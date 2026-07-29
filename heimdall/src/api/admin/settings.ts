import { Hono } from "jsr:@hono/hono"
import type { Settings } from "../../store/settings.ts"
import { getSettings, updateSettings } from "../../store/settings.ts"

/**
 * Global settings endpoints. The SMTP password is a secret: it is redacted on
 * read, and on write an omitted password is backfilled from the stored value so
 * the UI can save other email fields without ever having to re-display or
 * re-enter the password.
 */

const PASS_MASK = "••••••••"
const KEY_MASK = "••••••••"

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

	app.put("/", async (c) => {
		const patch = await c.req.json<Partial<Settings>>().catch(() => null)
		if (!patch) return c.json({ error: { message: "invalid JSON body", type: "invalid_request_error" } }, 400)

		const current = await getSettings()

		// Preserve the stored SMTP password when the client sends a masked/empty one.
		if (patch.email) {
			const incomingPass = patch.email.pass
			if (!incomingPass || incomingPass === PASS_MASK) {
				patch.email = { ...patch.email, pass: current.email?.pass }
			}
		}

		// Never let a masked/empty proxy key overwrite the real one.
		if (patch.proxyApiKey === undefined || patch.proxyApiKey === KEY_MASK || patch.proxyApiKey === "") {
			delete patch.proxyApiKey
		}

		const updated = await updateSettings(patch)
		return c.json({ settings: redact(updated) })
	})

	return app
}
