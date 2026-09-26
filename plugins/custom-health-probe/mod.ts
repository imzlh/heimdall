import type { Plugin, PluginContext, ProbeResult } from "../../src/plugins/base.ts"
import { PLUGIN_API_VERSION } from "../../src/plugins/api/index.ts"
import type { PluginRegistration } from "../../src/plugins/runtime/index.ts"
import { getStr } from "../../src/plugins/base.ts"
import {
	MAX_PLUGIN_HEALTH_RESPONSE_BYTES,
	PLUGIN_HEALTH_PROBE_TIMEOUT_MS,
} from "../../src/config/constants.ts"
import { drain, fetchWithTimeout, readResponseBody } from "../../src/util/http.ts"

/**
 * Health checks for relays whose inference endpoints reject the deliberately
 * empty requests used by the generic capability probe. The URL is constrained
 * to the channel base origin so a successful check cannot accidentally bless a
 * different service. Credentials are never sent across an origin boundary.
 */
function resolveHealthUrl(raw: string, baseUrl: string | undefined): URL {
	if (!baseUrl) throw new Error("channel has no base URL for health probe")
	let base: URL
	let url: URL
	try {
		base = new URL(baseUrl)
		url = new URL(raw, base)
	} catch {
		throw new Error("health_url is invalid")
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		throw new Error("health_url must use http or https")
	}
	if (url.username || url.password || url.hash) {
		throw new Error("health_url must not contain credentials or a fragment")
	}
	if (url.origin !== base.origin) {
		throw new Error("health_url must use the channel base URL origin")
	}
	return url
}

function authHeaders(ctx: PluginContext): Headers {
	const headers = new Headers({ accept: "application/json, text/plain;q=0.9, */*;q=0.1" })
	switch (getStr(ctx.extra, "auth_mode", "bearer")) {
		case "none":
			return headers
		case "bearer":
			headers.set("authorization", `Bearer ${ctx.apiKey}`)
			return headers
		case "x-api-key":
			headers.set("x-api-key", ctx.apiKey)
			return headers
		case "custom": {
			const name = getStr(ctx.extra, "header_name")
			const value = getStr(ctx.extra, "header_value")
			if (!name || !value) {
				throw new Error("custom auth requires header_name and header_value")
			}
			try {
				headers.set(name, value)
			} catch {
				throw new Error("custom auth header_name is invalid")
			}
			return headers
		}
		default:
			throw new Error("unsupported health auth_mode")
	}
}

function expectedStatus(extra: Record<string, unknown>): number | undefined {
	const raw = extra.expected_status
	if (raw === undefined || raw === null || String(raw).trim() === "") return undefined
	const status = Number(raw)
	if (!Number.isSafeInteger(status) || status < 100 || status > 599) {
		throw new Error("expected_status must be an integer from 100 to 599")
	}
	return status
}

const customHealthProbe: Plugin = {
	id: "custom-health-probe",
	name: "Custom HTTP Health Probe",
	description: "用同源 HTTP 健康接口适配拒绝空请求或非标准探测行为的上游",
	version: "1.0.0",
	fields: [
		{
			key: "health_url",
			label: "Health URL",
			type: "text",
			required: true,
			placeholder: "https://provider.example/healthz",
			hint: "必须与渠道 base URL 同源；也可填写同源绝对 URL",
		},
		{
			key: "health_method",
			label: "HTTP Method",
			type: "select",
			options: [{ value: "GET", label: "GET" }, { value: "HEAD", label: "HEAD" }],
		},
		{
			key: "auth_mode",
			label: "Authentication",
			type: "select",
			options: [
				{ value: "bearer", label: "Channel key as Bearer" },
				{ value: "x-api-key", label: "Channel key as x-api-key" },
				{ value: "custom", label: "Custom header" },
				{ value: "none", label: "No authentication" },
			],
		},
		{ key: "header_name", label: "Custom Header Name", type: "text" },
		{ key: "header_value", label: "Custom Header Value", type: "password" },
		{
			key: "expected_status",
			label: "Expected Status (optional)",
			type: "number",
			placeholder: "200",
			hint: "留空接受任意 2xx；填写后只接受该状态码",
		},
		{
			key: "response_keyword",
			label: "Response Keyword (optional)",
			type: "text",
			hint: "仅 GET 读取最多 64 KiB 响应并检查关键词；不记录响应正文",
		},
	],

	async healthProbe(ctx: PluginContext): Promise<ProbeResult> {
		const rawUrl = getStr(ctx.extra, "health_url")
		if (!rawUrl) throw new Error("health_url not configured")
		const url = resolveHealthUrl(rawUrl, ctx.baseUrl)
		const method = getStr(ctx.extra, "health_method", "GET").toUpperCase()
		if (method !== "GET" && method !== "HEAD") throw new Error("unsupported health_method")
		const status = expectedStatus(ctx.extra)
		const keyword = getStr(ctx.extra, "response_keyword")
		if (keyword && method === "HEAD") {
			throw new Error("response_keyword requires GET")
		}

		ctx.log(`health probe ${method} ${url.origin}`)
		const started = performance.now()
		const response = await fetchWithTimeout(
			url.href,
			{
				method,
				headers: authHeaders(ctx),
				redirect: "error",
				signal: ctx.signal,
			},
			PLUGIN_HEALTH_PROBE_TIMEOUT_MS,
			{ client: ctx.httpClient },
		)
		const latencyMs = Math.max(0, Math.round(performance.now() - started))
		const statusOk = status === undefined
			? response.status >= 200 && response.status < 300
			: response.status === status
		if (!statusOk) {
			await drain(response)
			return {
				healthy: false,
				latencyMs,
				message: `health endpoint returned HTTP ${response.status}`,
			}
		}

		if (!keyword) {
			await drain(response)
			return { healthy: true, latencyMs }
		}
		const body = await readResponseBody(
			response,
			MAX_PLUGIN_HEALTH_RESPONSE_BYTES,
			PLUGIN_HEALTH_PROBE_TIMEOUT_MS,
			ctx.signal,
		)
		const text = new TextDecoder().decode(body)
		return text.includes(keyword) ? { healthy: true, latencyMs } : {
			healthy: false,
			latencyMs,
			message: "health response did not contain the expected keyword",
		}
	},
}

export const customHealthProbeRegistration: PluginRegistration<Plugin> = {
	manifest: {
		id: customHealthProbe.id,
		name: customHealthProbe.name,
		description: customHealthProbe.description,
		version: customHealthProbe.version,
		apiVersion: PLUGIN_API_VERSION,
		roles: ["health"],
		config: { fields: customHealthProbe.fields },
		trust: "in-process",
	},
	create: () => ({ ...customHealthProbe, fields: [...customHealthProbe.fields] }),
}
