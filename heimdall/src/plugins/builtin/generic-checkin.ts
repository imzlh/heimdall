import type { Plugin, PluginContext } from "../base.ts"
import { getStr } from "../base.ts"
import { fetchWithTimeout } from "../../util/http.ts"
import { COMPACT_REQUEST_TIMEOUT_MS } from "../../config/constants.ts"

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
 */
export const genericCheckin: Plugin = {
	id: "generic-checkin",
	name: "Generic HTTP Checkin",
	description: "通过 HTTP 请求执行签到，支持 cookie 认证与关键词检测",
	version: "2.0.0",
	fields: [
		{ key: "checkin_url", label: "签到 URL", type: "text", required: true, hint: "POST/GET 地址" },
		{ key: "checkin_method", label: "HTTP Method", type: "select", options: [{ value: "POST", label: "POST" }, { value: "GET", label: "GET" }], placeholder: "POST" },
		{ key: "cookie", label: "Cookie", type: "password", required: true },
		{ key: "success_keyword", label: "成功关键词", type: "text", placeholder: "success", hint: "响应包含即视为成功" },
		{ key: "balance_url", label: "余额 URL（可选）", type: "text", hint: "留空则不查询" },
		{ key: "balance_path", label: "余额 JSON 路径", type: "text", hint: "如 data.balance" },
	],

	async doCheckin(ctx: PluginContext) {
		const url = getStr(ctx.extra, "checkin_url")
		if (!url) throw new Error("checkin_url not configured")
		const method = getStr(ctx.extra, "checkin_method", "POST").toUpperCase()
		const cookie = getStr(ctx.extra, "cookie")
		const keyword = getStr(ctx.extra, "success_keyword", "success")
		ctx.log(`checkin via ${method} ${url}`)
		const res = await fetchWithTimeout(
			url,
			{ method, headers: { Cookie: cookie, "Content-Type": "application/json" } },
			COMPACT_REQUEST_TIMEOUT_MS,
		)
		const body = await res.text()
		const success = body.includes(keyword)
		return {
			success,
			message: success ? body.slice(0, 120) : `失败: ${body.slice(0, 120)}`,
		}
	},

	async queryBalance(ctx: PluginContext) {
		const url = getStr(ctx.extra, "balance_url")
		if (!url) return { unit: "requests", summary: "未配置" }
		const cookie = getStr(ctx.extra, "cookie")
		const path = getStr(ctx.extra, "balance_path")
		ctx.log(`querying balance from ${url}`)
		const res = await fetchWithTimeout(url, { headers: { Cookie: cookie } }, COMPACT_REQUEST_TIMEOUT_MS)
		if (!res.ok) throw new Error(`HTTP ${res.status}`)
		const data = await res.json()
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
