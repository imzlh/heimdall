import { type Context, Hono } from "hono"
import { evictOutboundProxyClients, normalizeProxyUrl } from "../../core/outbound-proxy.ts"
import { listChannels } from "../../store/channels.ts"
import {
	createProxy,
	deleteProxyIfCurrent,
	getProxyEntry,
	listProxies,
	updateProxyIfCurrent,
} from "../../store/proxies.ts"
import type { OutboundProxy, SerializedOutboundProxy } from "../../types/proxy.ts"
import { newId } from "../../util/id.ts"

const MAX_PROXY_ID_CHARS = 128
const MAX_PROXY_NAME_CHARS = 200
const MAX_PROXY_URL_CHARS = 2_048
const MAX_PROXY_USERNAME_CHARS = 1_024
const MAX_PROXY_PASSWORD_CHARS = 4_096
const MAX_PROXY_IMPORT = 256
const MAX_PROXY_RECORD_BYTES = 16 * 1024

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function serializeProxy(proxy: OutboundProxy): SerializedOutboundProxy {
	return {
		id: proxy.id,
		name: proxy.name,
		url: proxy.url,
		enabled: proxy.enabled,
		username: proxy.username,
		hasPassword: Boolean(proxy.password),
		createdAt: proxy.createdAt,
		updatedAt: proxy.updatedAt,
	}
}

function jsonByteLength(value: unknown): number {
	return new TextEncoder().encode(JSON.stringify(value) ?? "").byteLength
}

function proxyRecordError(proxy: OutboundProxy): string | null {
	const bytes = jsonByteLength(proxy)
	return bytes <= MAX_PROXY_RECORD_BYTES
		? null
		: `proxy configuration is too large (${bytes} bytes; limit ${MAX_PROXY_RECORD_BYTES})`
}

function inputFieldError(value: Record<string, unknown>, partial: boolean): string | null {
	if (!partial && typeof value.url !== "string") return "url is required"
	if (value.name !== undefined) {
		if (typeof value.name !== "string") return "name must be a string"
		if (value.name.length > MAX_PROXY_NAME_CHARS) {
			return `name must be at most ${MAX_PROXY_NAME_CHARS} characters`
		}
	}
	if (value.url !== undefined) {
		if (typeof value.url !== "string") return "url must be a string"
		if (value.url.length > MAX_PROXY_URL_CHARS) {
			return `url must be at most ${MAX_PROXY_URL_CHARS} characters`
		}
	}
	if (value.enabled !== undefined && typeof value.enabled !== "boolean") {
		return "enabled must be a boolean"
	}
	if (value.username !== undefined) {
		if (typeof value.username !== "string") return "username must be a string"
		if (value.username.length > MAX_PROXY_USERNAME_CHARS) {
			return `username must be at most ${MAX_PROXY_USERNAME_CHARS} characters`
		}
	}
	if (value.password !== undefined && value.password !== null) {
		if (typeof value.password !== "string") return "password must be a string or null"
		if (value.password.length > MAX_PROXY_PASSWORD_CHARS) {
			return `password must be at most ${MAX_PROXY_PASSWORD_CHARS} characters`
		}
	}
	return null
}

function defaultProxyName(url: string): string {
	try {
		return new URL(url).host || "Outbound proxy"
	} catch {
		return "Outbound proxy"
	}
}

function buildNewProxy(
	input: Record<string, unknown>,
	now = new Date().toISOString(),
): OutboundProxy {
	const normalized = normalizeProxyUrl(String(input.url ?? ""))
	const explicitUsername = typeof input.username === "string" ? input.username.trim() : undefined
	const explicitPassword = typeof input.password === "string" ? input.password : undefined
	const username = explicitUsername !== undefined
		? explicitUsername || undefined
		: normalized.username
	const password = explicitPassword !== undefined
		? explicitPassword || undefined
		: normalized.password
	const name = typeof input.name === "string" && input.name.trim()
		? input.name.trim()
		: defaultProxyName(normalized.url)
	return {
		id: newId("px"),
		name,
		url: normalized.url,
		enabled: input.enabled === undefined ? true : input.enabled === true,
		...(username ? { username } : {}),
		...(password ? { password } : {}),
		createdAt: now,
		updatedAt: now,
	}
}

async function persistNewProxy(proxy: OutboundProxy): Promise<OutboundProxy> {
	let candidate = proxy
	for (let attempt = 0; attempt < 8; attempt++) {
		if (await createProxy(candidate)) return candidate
		candidate = { ...candidate, id: newId("px") }
	}
	throw new Error("could not allocate a unique proxy id")
}

function invalid(c: Context, message: string) {
	return c.json({ error: { message, type: "invalid_request_error" } }, 400)
}

function idError(id: string): string | null {
	return id.length > MAX_PROXY_ID_CHARS
		? `proxy id must be at most ${MAX_PROXY_ID_CHARS} characters`
		: null
}

function duplicateKey(proxy: Pick<OutboundProxy, "url" | "username">): string {
	return `${proxy.url}\0${proxy.username ?? ""}`
}

export function createProxyPoolApp(): Hono {
	const app = new Hono()

	app.get("/", async (c) => {
		return c.json({ proxies: (await listProxies()).map(serializeProxy) })
	})

	app.post("/", async (c) => {
		const raw = await c.req.json<unknown>().catch(() => null)
		if (!isRecord(raw)) return invalid(c, "body must be a JSON object")

		if (Object.hasOwn(raw, "urls")) {
			if (!Array.isArray(raw.urls) || raw.urls.some((url) => typeof url !== "string")) {
				return invalid(c, "urls must be an array of strings")
			}
			if (raw.urls.length > MAX_PROXY_IMPORT) {
				return invalid(c, `urls must contain at most ${MAX_PROXY_IMPORT} entries`)
			}
			let candidates: OutboundProxy[]
			try {
				candidates = raw.urls.map((url, index) => {
					if (url.length > MAX_PROXY_URL_CHARS) {
						throw new Error(
							`urls[${index}] must be at most ${MAX_PROXY_URL_CHARS} characters`,
						)
					}
					try {
						return buildNewProxy({ url })
					} catch (err) {
						throw new Error(
							`urls[${index}]: ${err instanceof Error ? err.message : String(err)}`,
						)
					}
				})
			} catch (err) {
				return invalid(c, err instanceof Error ? err.message : String(err))
			}

			const existing = await listProxies()
			const seen = new Set(existing.map(duplicateKey))
			let imported = 0
			let skipped = 0
			for (const candidate of candidates) {
				const key = duplicateKey(candidate)
				if (seen.has(key)) {
					skipped++
					continue
				}
				const recordError = proxyRecordError(candidate)
				if (recordError) return invalid(c, recordError)
				await persistNewProxy(candidate)
				seen.add(key)
				imported++
			}
			return c.json({
				proxies: (await listProxies()).map(serializeProxy),
				imported,
				skipped,
			}, 201)
		}

		const fieldError = inputFieldError(raw, false)
		if (fieldError) return invalid(c, fieldError)
		let proxy: OutboundProxy
		try {
			proxy = buildNewProxy(raw)
		} catch (err) {
			return invalid(c, err instanceof Error ? err.message : String(err))
		}
		const recordError = proxyRecordError(proxy)
		if (recordError) return invalid(c, recordError)
		proxy = await persistNewProxy(proxy)
		return c.json({ proxy: serializeProxy(proxy) }, 201)
	})

	app.put("/:id", async (c) => {
		const id = c.req.param("id")
		const invalidId = idError(id)
		if (invalidId) return invalid(c, invalidId)
		const entry = await getProxyEntry(id)
		if (!entry.value || !entry.versionstamp) {
			return c.json({ error: { message: "proxy not found", type: "not_found" } }, 404)
		}
		const raw = await c.req.json<unknown>().catch(() => null)
		if (!isRecord(raw)) return invalid(c, "body must be a JSON object")
		const fieldError = inputFieldError(raw, true)
		if (fieldError) return invalid(c, fieldError)

		const current = entry.value
		let normalized: ReturnType<typeof normalizeProxyUrl> | undefined
		if (raw.url !== undefined) {
			try {
				normalized = normalizeProxyUrl(raw.url as string)
			} catch (err) {
				return invalid(c, err instanceof Error ? err.message : String(err))
			}
		}
		const targetChanged = normalized !== undefined && normalized.url !== current.url
		const suppliedUsername = Object.hasOwn(raw, "username") ||
			normalized?.username !== undefined
		const suppliedPassword = (Object.hasOwn(raw, "password") && raw.password !== "") ||
			normalized?.password !== undefined
		if (targetChanged && current.username && !suppliedUsername) {
			return invalid(c, "username must be provided again when the proxy URL changes")
		}
		if (targetChanged && current.password && !suppliedPassword) {
			return invalid(c, "password must be provided again when the proxy URL changes")
		}

		const username = Object.hasOwn(raw, "username")
			? String(raw.username ?? "").trim() || undefined
			: normalized?.username ?? current.username
		const password = raw.password === null
			? undefined
			: typeof raw.password === "string" && raw.password !== ""
			? raw.password
			: normalized?.password ?? current.password
		const next: OutboundProxy = {
			...current,
			name: typeof raw.name === "string"
				? raw.name.trim() || defaultProxyName(
					normalized?.url ?? current.url,
				)
				: current.name,
			url: normalized?.url ?? current.url,
			enabled: typeof raw.enabled === "boolean" ? raw.enabled : current.enabled,
			username,
			password,
			updatedAt: new Date().toISOString(),
		}
		const recordError = proxyRecordError(next)
		if (recordError) return invalid(c, recordError)
		if (!await updateProxyIfCurrent(next, entry.versionstamp)) {
			return c.json({
				error: {
					message: "proxy changed while it was being updated",
					type: "conflict_error",
				},
			}, 409)
		}
		evictOutboundProxyClients(id)
		return c.json({ proxy: serializeProxy(next) })
	})

	app.delete("/:id", async (c) => {
		const id = c.req.param("id")
		const invalidId = idError(id)
		if (invalidId) return invalid(c, invalidId)
		const entry = await getProxyEntry(id)
		if (!entry.value || !entry.versionstamp) {
			return c.json({ error: { message: "proxy not found", type: "not_found" } }, 404)
		}
		const users = (await listChannels()).filter((channel) => channel.proxyId === id)
		if (users.length > 0) {
			return c.json({
				error: {
					message: `proxy is still bound to channel${users.length === 1 ? "" : "s"}: ${
						users.map((channel) => channel.name).join(", ")
					}`,
					type: "conflict_error",
					channelIds: users.map((channel) => channel.id),
				},
			}, 409)
		}
		if (!await deleteProxyIfCurrent(id, entry.versionstamp)) {
			return c.json({
				error: {
					message: "proxy changed while it was being deleted",
					type: "conflict_error",
				},
			}, 409)
		}
		evictOutboundProxyClients(id)
		return c.json({ deleted: true })
	})

	return app
}
