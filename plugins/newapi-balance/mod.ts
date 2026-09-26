import type { Plugin, PluginContext } from "../../src/plugins/base.ts"
import { PLUGIN_API_VERSION } from "../../src/plugins/api/index.ts"
import type { PluginRegistration } from "../../src/plugins/runtime/index.ts"
import { getNum, getStr, normalizeBase } from "../../src/plugins/base.ts"
import { fetchWithTimeout, readResponseBody } from "../../src/util/http.ts"
import {
	COMPACT_REQUEST_TIMEOUT_MS,
	MAX_COMPACT_RESPONSE_BYTES,
} from "../../src/config/constants.ts"

/**
 * Balance query for New API / One API style relays via `/api/user/self`.
 * Quota is reported in provider "quota" units; `quota_divisor` converts it to a
 * currency amount (default 500000 quota == $1, the New API convention).
 */
const newapiBalance: Plugin = {
	id: "newapi-balance",
	name: "New API Balance",
	description: "查询 New API / One API 中转的套餐与余额",
	version: "2.0.0",
	fields: [
		{
			key: "access_token",
			label: "Access Token",
			type: "password",
			required: true,
			hint: "用于 /api/user/self",
		},
		{
			key: "user_id",
			label: "User ID",
			type: "text",
			required: true,
			hint: "请求头 New-Api-User",
		},
		{
			key: "quota_divisor",
			label: "Quota Divisor",
			type: "number",
			placeholder: "500000",
			hint: "默认 500000",
		},
	],

	async queryBalance(ctx: PluginContext) {
		const accessToken = getStr(ctx.extra, "access_token")
		const userId = getStr(ctx.extra, "user_id")
		if (!accessToken) throw new Error("access_token not configured")
		if (!userId) throw new Error("user_id not configured")
		const divisor = getNum(ctx.extra, "quota_divisor", 500_000)
		if (divisor <= 0) throw new Error("quota_divisor must be positive")
		if (!ctx.baseUrl) throw new Error("channel has no base URL")

		const url = `${normalizeBase(ctx.baseUrl)}/api/user/self`
		ctx.log(`querying New API balance from ${url}`)
		const res = await fetchWithTimeout(
			url,
			{
				signal: ctx.signal,
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${accessToken}`,
					"New-Api-User": userId,
				},
			},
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
		const data = JSON.parse(new TextDecoder().decode(bytes)) as {
			success?: boolean
			message?: string
			data?: { group?: string; quota?: number; used_quota?: number }
		}
		if (!data.success || !data.data) throw new Error(data.message || "query failed")

		const plan = data.data.group || "默认套餐"
		const remaining = Number(data.data.quota ?? 0) / divisor
		const used = Number(data.data.used_quota ?? 0) / divisor
		if (!Number.isFinite(remaining)) throw new Error("quota is invalid")
		if (!Number.isFinite(used)) throw new Error("used_quota is invalid")
		const total = remaining + used
		return {
			remaining,
			total,
			unit: "USD",
			raw: data.data,
			summary: `${plan} · 剩余 $${remaining.toFixed(2)} / 总计 $${total.toFixed(2)}`,
		}
	},
}

export const newapiBalanceRegistration: PluginRegistration<Plugin> = {
	manifest: {
		id: newapiBalance.id,
		name: newapiBalance.name,
		description: newapiBalance.description,
		version: newapiBalance.version,
		apiVersion: PLUGIN_API_VERSION,
		roles: ["account"],
		config: { fields: newapiBalance.fields },
		trust: "in-process",
	},
	create: () => ({ ...newapiBalance, fields: [...newapiBalance.fields] }),
}
