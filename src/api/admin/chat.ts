/**
 * Admin chat proxy — no proxy key needed, uses admin auth.
 *
 * GET  /admin/chat/models       → merged model list from discovery cache
 * POST /admin/chat/completions  → proxy to forwardInference (streaming OK)
 */

import { Hono } from "jsr:@hono/hono"
import { getPublicModels, toOpenAIModelList } from "../../core/models/discovery.ts"
import { parseEndpoint, parseInbound } from "../../proxy/request.ts"
import { forwardInference } from "../../proxy/forward.ts"
import { recordStat } from "../../store/stats.ts"
import { recordRequest } from "../../services/logger.ts"

export function createChatApp(): Hono {
	const app = new Hono()

	// ── Model list ──────────────────────────────────────────────────────────
	app.get("/models", async (c) => {
		try {
			const models = await getPublicModels()
			return c.json(toOpenAIModelList(models))
		} catch {
			return c.json({ object: "list", data: [] })
		}
	})

	// ── Chat completions proxy ───────────────────────────────────────────────
	app.post("/completions", async (c) => {
		const started = Date.now()
		const req = c.req.raw
		const bodyBytes = new Uint8Array(await req.arrayBuffer())

		// Treat as an OpenAI /v1/chat/completions call
		const inbound = parseInbound({
			method: "POST",
			path: "/v1/chat/completions",
			search: "",
			headers: req.headers,
			bodyBytes,
		})
		if (!inbound) {
			return c.json({ error: { message: "invalid request", type: "invalid_request_error" } }, 400)
		}

		const outcome = await forwardInference(inbound, {
			onResult(info) {
				const dur = Date.now() - started
				if (info.channel) {
					recordRequest({
						ts: started,
						method: "POST",
						path: "/admin/chat/completions",
						status: info.status,
						durationMs: dur,
						channelId: info.channel.id,
						channelName: info.channel.name,
						model: info.model,
						promptTokens: info.usage?.promptTokens,
						completionTokens: info.usage?.completionTokens,
						totalTokens: info.usage?.totalTokens,
					})
					if (info.usage) {
						void recordStat(info.channel.id, info.model ?? "unknown", info.usage)
					}
				}
			},
		})

		return new Response(outcome.body, {
			status: outcome.status,
			headers: outcome.headers,
		})
	})

	return app
}
