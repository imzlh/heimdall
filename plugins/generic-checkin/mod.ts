import type { Plugin, PluginContext } from "../../src/plugins/base.ts"
import { PLUGIN_API_VERSION } from "../../src/plugins/api/index.ts"
import type { PluginRegistration } from "../../src/plugins/runtime/index.ts"
import { getStr, resolveSameOriginUrl } from "../../src/plugins/base.ts"
import { fetchWithTimeout, readResponseBody } from "../../src/util/http.ts"
import {
	COMPACT_REQUEST_TIMEOUT_MS,
	MAX_COMPACT_RESPONSE_BYTES,
} from "../../src/config/constants.ts"

function resolvePath(obj: unknown, path: string): unknown {
	if (!path) return obj
	let cur = obj
	for (const key of path.split(".")) {
		if (cur === null || cur === undefined || typeof cur !== "object") return undefined
		cur = (cur as Record<string, unknown>)[key]
	}
	return cur
}

/**
 * Generic cookie-based HTTP check-in + optional balance scrape. Success is
 * decided by a keyword appearing in the response body; balance is pulled from a
 * JSON path. Useful for the many relay panels that expose a simple daily
 * check-in endpoint.
 *
 * The cookie credential is bound to the channel base origin: both `checkin_url`
 * and `balance_url` are resolved against the base URL and must stay same-origin,
 * matching `custom-health-probe`/`custom-model-discovery`. Combined with the
 * `redirect: "error"` default of `fetchWithTimeout`, the cookie can never be
 * forwarded to an arbitrary cross-origin site.
 */
const genericCheckin: Plugin = {
	id: "generic-checkin",
	name: "Generic HTTP Checkin",
	description: "通过 HTTP 请求执行签到，支持 cookie 认证与关键词检测",
	version: "2.0.0",
	fields: [
		{
			key: "checkin_url",
			label: "签到 URL",
			type: "text",
			required: true,
			hint: "POST/GET 地址；必须与渠道 base URL 同源",
		},
		{
			key: "checkin_method",
			label: "HTTP Method",
			type: "select",
			options: [{ value: "POST", label: "POST" }, { value: "GET", label: "GET" }],
			placeholder: "POST",
		},
		{ key: "cookie", label: "Cookie", type: "password", required: true },
		{
			key: "success_keyword",
			label: "成功关键词",
			type: "text",
			placeholder: "success",
			hint: "响应包含即视为成功",
		},
		{
			key: "balance_url",
			label: "余额 URL（可选）",
			type: "text",
			hint: "留空则不查询；填写时必须与渠道 base URL 同源",
		},
		{ key: "balance_path", label: "余额 JSON 路径", type: "text", hint: "如 data.balance" },
	],

	async doCheckin(ctx: PluginContext) {
		const rawUrl = getStr(ctx.extra, "checkin_url")
		if (!rawUrl) throw new Error("checkin_url not configured")
		const url = resolveSameOriginUrl(rawUrl, ctx.baseUrl, "checkin_url")
		const method = getStr(ctx.extra, "checkin_method", "POST").toUpperCase()
		const cookie = getStr(ctx.extra, "cookie")
		const keyword = getStr(ctx.extra, "success_keyword", "success")
		ctx.log(`checkin via ${method} ${url.origin}`)
		const res = await fetchWithTimeout(
			url.href,
			{
				method,
				headers: { Cookie: cookie, "Content-Type": "application/json" },
				redirect: "error",
				signal: ctx.signal,
			},
			COMPACT_REQUEST_TIMEOUT_MS,
			{ client: ctx.httpClient },
		)
		const bytes = await readResponseBody(
			res,
			MAX_COMPACT_RESPONSE_BYTES,
			COMPACT_REQUEST_TIMEOUT_MS,
			ctx.signal,
		)
		const body = new TextDecoder().decode(bytes)
		const success = res.ok && body.includes(keyword)
		return {
			success,
			message: success
				? body.slice(0, 120)
				: `失败${res.ok ? "" : ` (HTTP ${res.status})`}: ${body.slice(0, 120)}`,
		}
	},

	async queryBalance(ctx: PluginContext) {
		const rawUrl = getStr(ctx.extra, "balance_url")
		if (!rawUrl) return { unit: "requests", summary: "未配置" }
		const url = resolveSameOriginUrl(rawUrl, ctx.baseUrl, "balance_url")
		const cookie = getStr(ctx.extra, "cookie")
		const path = getStr(ctx.extra, "balance_path")
		ctx.log(`querying balance from ${url.origin}`)
		const res = await fetchWithTimeout(
			url.href,
			{ headers: { Cookie: cookie }, redirect: "error", signal: ctx.signal },
			COMPACT_REQUEST_TIMEOUT_MS,
			{ client: ctx.httpClient },
		)
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const bytes = await readResponseBody(
			res,
			MAX_COMPACT_RESPONSE_BYTES,
			COMPACT_REQUEST_TIMEOUT_MS,
			ctx.signal,
		)
		const data = JSON.parse(new TextDecoder().decode(bytes))
		const val = resolvePath(data, path)
		const remaining = parseFloat(String(val ?? 0))
		return {
			remaining: Number.isNaN(remaining) ? undefined : remaining,
			unit: "requests",
			raw: data,
			summary: String(val ?? "?"),
		}
	},
}

export const genericCheckinRegistration: PluginRegistration<Plugin> = {
	manifest: {
		id: genericCheckin.id,
		name: genericCheckin.name,
		description: genericCheckin.description,
		version: genericCheckin.version,
		apiVersion: PLUGIN_API_VERSION,
		roles: ["account"],
		config: { fields: genericCheckin.fields },
		trust: "in-process",
	},
	create: () => ({ ...genericCheckin, fields: [...genericCheckin.fields] }),
}
