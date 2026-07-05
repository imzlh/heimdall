import { Hono } from "jsr:@hono/hono"
import { isModelListing } from "../types/protocol.ts"
import { getPublicModels, toOpenAIModelList } from "../core/models/discovery.ts"
import { parseEndpoint, parseInbound } from "../proxy/request.ts"
import { forwardInference, type ForwardHooks } from "../proxy/forward.ts"
import { recordStat } from "../store/stats.ts"
import { recordRequest } from "../services/logger.ts"
import { getSettings } from "../store/settings.ts"
import { checkRateLimit } from "../util/ratelimit.ts"
import { extractClientKey, timingSafeEqual } from "../util/auth.ts"
import { log } from "../util/log.ts"

/**
 * Public gateway routes (OpenAI- and Anthropic-shaped). This layer is thin on
 * purpose: it parses the HTTP request, applies rate limiting, serves the model
 * catalog, and otherwise hands off to `forwardInference`. All routing, health,
 * conversion, and streaming logic lives behind that call.
 *
 * Stats are recorded here (the only place that sees the final HTTP status):
 * a `requests` increment up front, `failures` when the gateway returns >=400,
 * and `successes` + token usage via the forward hook (which fires on stream
 * completion for streaming responses).
 */

/** Default per-client request ceiling per minute. 0 disables limiting. */
/** One-line proxy request log matching the original format:
 *  POST /v1/messages 200 (PROXY:openai MODEL:gpt-4o UPSTREAM:MyChannel 42ms)
 */
function proxyLog(method: string, path: string, status: number, opts: {
	protocol?: string; model?: string; upstream?: string; durationMs?: number
}): void {
	const parts: string[] = []
	if (opts.protocol) parts.push(`PROXY:${opts.protocol}`)
	if (opts.model) parts.push(`MODEL:${opts.model}`)
	if (opts.upstream) parts.push(`UPSTREAM:${opts.upstream}`)
	if (opts.durationMs !== undefined) parts.push(`${opts.durationMs}ms`)
	console.log(`${method} ${path} ${status}${parts.length ? " (" + parts.join(" ") + ")" : ""}`)
}

export const DEFAULT_RATE_LIMIT_PER_MIN = 120

export interface ProxyRoutesOptions {
	rateLimitPerMin?: number
}

function clientKey(headers: Headers): string {
	const auth = headers.get("authorization") ?? headers.get("x-api-key")
	if (auth) return `k:${auth.slice(-16)}`
	const fwd = headers.get("x-forwarded-for")
	if (fwd) return `ip:${fwd.split(",")[0].trim()}`
	return "anon"
}

export function createProxyApp(options: ProxyRoutesOptions = {}): Hono {
	const limit = options.rateLimitPerMin ?? DEFAULT_RATE_LIMIT_PER_MIN
	const app = new Hono()

	app.all("/v1/*", async (c) => {
		const started = Date.now()
		const req = c.req.raw
		const url = new URL(req.url)
		const endpoint = parseEndpoint(url.pathname)
		if (!endpoint) return c.json({ error: { message: "unknown endpoint", type: "invalid_request_error" } }, 404)

		// Gateway auth: when a proxy key is configured, every /v1 call must present
		// it (OpenAI `Authorization: Bearer` or Anthropic `x-api-key`).
		const proxyKey = (await getSettings()).proxyApiKey
		if (proxyKey) {
			const presented = extractClientKey(req.headers)
			if (!presented || !timingSafeEqual(presented, proxyKey)) {
				return c.json({ error: { message: "invalid api key", type: "auth_error" } }, 401)
			}
		}

		// Model catalog: served from the cached discovery layer, no upstream call.
		if (isModelListing(endpoint)) {
			const models = await getPublicModels()
			return c.json(toOpenAIModelList(models))
		}

		if (!checkRateLimit(clientKey(req.headers), limit)) {
			return c.json({ error: { message: "rate limit exceeded", type: "rate_limit_error" } }, 429)
		}

		const bodyBytes = req.method === "GET" || req.method === "HEAD"
			? null
			: new Uint8Array(await req.arrayBuffer())

		const inbound = parseInbound({
			method: req.method,
			path: url.pathname,
			search: url.search,
			headers: req.headers,
			bodyBytes,
		})
		if (!inbound) return c.json({ error: { message: "unsupported endpoint", type: "invalid_request_error" } }, 404)

		const model = inbound.model ?? ""
		const hooks: ForwardHooks = {
			onResult: (o) => {
				recordStat(o.requestedModel, {
					successes: 1,
					promptTokens: o.usage?.promptTokens ?? 0,
					completionTokens: o.usage?.completionTokens ?? 0,
					totalTokens: o.usage?.totalTokens ?? 0,
				}).catch((err) => log.warn("stat record (success) failed", { error: String(err) }))
				// Stream completion (or non-stream return) is the accurate point to log.
				const dur = Date.now() - started
				proxyLog(req.method, url.pathname, 200, { protocol: o.upstreamProtocol, model: o.requestedModel, upstream: o.channelName, durationMs: dur })
				recordRequest({
					ts: Date.now(),
					method: req.method,
					path: url.pathname,
					status: 200,
					durationMs: dur,
					channelId: o.channelId,
					channelName: o.channelName,
					model: o.requestedModel,
					requestedModel: model,
					stream: o.stream,
					promptTokens: o.usage?.promptTokens,
					completionTokens: o.usage?.completionTokens,
					totalTokens: o.usage?.totalTokens,
				})
			},
		}

		await recordStat(model, { requests: 1 }).catch(() => {})
		const res = await forwardInference(inbound, hooks)
		if (res.status >= 400) {
			await recordStat(model, { failures: 1 }).catch(() => {})
			proxyLog(req.method, url.pathname, res.status, { model, durationMs: Date.now() - started })
			recordRequest({
				ts: Date.now(),
				method: req.method,
				path: url.pathname,
				status: res.status,
				durationMs: Date.now() - started,
				requestedModel: model,
				model,
			})
		}
		return res
	})

	return app
}
