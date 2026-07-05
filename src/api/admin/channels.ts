import { Hono } from "jsr:@hono/hono"
import type { Channel, ChannelCompat } from "../../types/channel.ts"
import { newId } from "../../util/id.ts"
import {
	deleteChannel,
	getChannel,
	getHealth,
	listChannels,
	listHealth,
} from "../../store/channels.ts"
import { getCapabilities, listCapabilities } from "../../store/capabilities.ts"
import { ChannelValidationError, saveChannelWithProbe } from "../../core/probe/save.ts"
import { probeOne } from "../../router/probe.ts"
import { serializeChannel } from "./serialize.ts"
import { log } from "../../util/log.ts"

/**
 * Channel CRUD. Writes go through `saveChannelWithProbe`, so every create/update
 * is probed and validated before it is persisted; a rejected channel (打回)
 * returns HTTP 400 with the exact reasons and never enters the store. Reads are
 * always redacted via `serializeChannel`.
 */

interface ChannelInput {
	name?: string
	enabled?: boolean
	priority?: number
	apiKey?: string
	compat?: ChannelCompat
	modelMap?: Record<string, string>
	cooldownMs?: number
	treat401AsCooldown?: boolean
	pluginId?: string
	pluginExtra?: Record<string, unknown>
	checkinEnabled?: boolean
}

/** Merge user input over an existing channel (or defaults for a new one). */
function buildChannel(input: ChannelInput, existing: Channel | null): Channel {
	const now = new Date().toISOString()
	return {
		id: existing?.id ?? newId(),
		name: input.name ?? existing?.name ?? "",
		enabled: input.enabled ?? existing?.enabled ?? true,
		priority: input.priority ?? existing?.priority ?? 0,
		// Keep the stored key when the client omits it (it only ever sees a mask).
		apiKey: input.apiKey && input.apiKey.length > 0 ? input.apiKey : existing?.apiKey ?? "",
		compat: input.compat ?? existing?.compat ?? {},
		modelMap: input.modelMap ?? existing?.modelMap,
		cooldownMs: input.cooldownMs ?? existing?.cooldownMs,
		treat401AsCooldown: input.treat401AsCooldown ?? existing?.treat401AsCooldown,
		pluginId: input.pluginId ?? existing?.pluginId,
		// Same redaction concern as apiKey: omitted plugin config keeps the stored one.
		pluginExtra: input.pluginExtra ?? existing?.pluginExtra,
		checkinEnabled: input.checkinEnabled ?? existing?.checkinEnabled,
		createdAt: existing?.createdAt ?? now,
		updatedAt: now,
	}
}

function validationError(c: Parameters<Parameters<Hono["post"]>[1]>[0], err: unknown) {
	if (err instanceof ChannelValidationError) {
		return c.json({ error: { message: err.message, type: "validation_error", reasons: err.errors } }, 400)
	}
	throw err
}

export function createChannelsApp(): Hono {
	const app = new Hono()

	app.get("/", async (c) => {
		const [channels, healthMap, capsMap] = await Promise.all([
			listChannels(),
			listHealth(),
			listCapabilities(),
		])
		return c.json({
			channels: channels.map((ch) =>
				serializeChannel(ch, { health: healthMap.get(ch.id), capabilities: capsMap.get(ch.id) })
			),
		})
	})

	app.get("/:id", async (c) => {
		const id = c.req.param("id")
		const channel = await getChannel(id)
		if (!channel) return c.json({ error: { message: "channel not found", type: "not_found" } }, 404)
		const [health, capabilities] = await Promise.all([getHealth(id), getCapabilities(id)])
		return c.json({ channel: serializeChannel(channel, { health: health ?? undefined, capabilities: capabilities ?? undefined }) })
	})

	app.post("/", async (c) => {
		const input = await c.req.json<ChannelInput>().catch(() => null)
		if (!input || !input.name) {
			return c.json({ error: { message: "'name' is required", type: "invalid_request_error" } }, 400)
		}
		const channel = buildChannel(input, null)
		try {
			const { channel: saved, capabilities } = await saveChannelWithProbe(channel)
			return c.json({ channel: serializeChannel(saved, { capabilities }) }, 201)
		} catch (err) {
			return validationError(c, err)
		}
	})

	app.put("/:id", async (c) => {
		const id = c.req.param("id")
		const existing = await getChannel(id)
		if (!existing) return c.json({ error: { message: "channel not found", type: "not_found" } }, 404)
		const input = await c.req.json<ChannelInput>().catch(() => null)
		if (!input) return c.json({ error: { message: "invalid JSON body", type: "invalid_request_error" } }, 400)
		const channel = buildChannel(input, existing)
		try {
			const { channel: saved, capabilities } = await saveChannelWithProbe(channel)
			return c.json({ channel: serializeChannel(saved, { capabilities }) })
		} catch (err) {
			return validationError(c, err)
		}
	})

	app.delete("/:id", async (c) => {
		const id = c.req.param("id")
		const existing = await getChannel(id)
		if (!existing) return c.json({ error: { message: "channel not found", type: "not_found" } }, 404)
		await deleteChannel(id)
		log.info("channel deleted", { channelId: id })
		return c.json({ ok: true })
	})

	// Manual re-probe (recovery / capability refresh) without changing config.
	app.post("/:id/probe", async (c) => {
		const id = c.req.param("id")
		const channel = await getChannel(id)
		if (!channel) return c.json({ error: { message: "channel not found", type: "not_found" } }, 404)
		const health = await probeOne(channel)
		const capabilities = await getCapabilities(id)
		return c.json({ channel: serializeChannel(channel, { health, capabilities: capabilities ?? undefined }) })
	})
	return app
}
