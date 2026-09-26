import type { Plugin, PluginContext } from "../../src/plugins/base.ts"
import { PLUGIN_API_VERSION } from "../../src/plugins/api/index.ts"
import type { PluginRegistration } from "../../src/plugins/runtime/index.ts"
import { normalizeBase } from "../../src/plugins/base.ts"
import { fetchWithTimeout, readResponseBody } from "../../src/util/http.ts"
import {
	COMPACT_REQUEST_TIMEOUT_MS,
	MAX_COMPACT_RESPONSE_BYTES,
} from "../../src/config/constants.ts"

/**
 * Balance query for OpenAI-compatible upstreams that expose the legacy
 * `/dashboard/billing/credit_grants` endpoint (OpenAI official and many
 * one-api/new-api style relays). Uses the channel's own API key — no extra
 * config required.
 */
const openaiBalance: Plugin = {
	id: "openai-balance",
	name: "OpenAI Balance",
	description: "查询 OpenAI 兼容上游的余额（credit grants）",
	version: "2.0.0",
	fields: [],

	async queryBalance(ctx: PluginContext) {
		if (!ctx.baseUrl) throw new Error("channel has no OpenAI base URL")
		const url = `${normalizeBase(ctx.baseUrl)}/dashboard/billing/credit_grants`
		ctx.log(`querying balance from ${url}`)
		const res = await fetchWithTimeout(
			url,
			{ headers: { Authorization: `Bearer ${ctx.apiKey}` }, signal: ctx.signal },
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
			total_available?: number
			total_granted?: number
		}
		const remaining = Number(data.total_available ?? 0)
		if (!Number.isFinite(remaining)) throw new Error("total_available is invalid")
		const total = data.total_granted !== undefined ? Number(data.total_granted) : undefined
		if (total !== undefined && !Number.isFinite(total)) {
			throw new Error("total_granted is invalid")
		}
		return {
			remaining,
			total,
			unit: "USD",
			raw: data,
			summary: `$${remaining.toFixed(2)}${
				total !== undefined ? ` / $${total.toFixed(2)}` : ""
			}`,
		}
	},
}

export const openaiBalanceRegistration: PluginRegistration<Plugin> = {
	manifest: {
		id: openaiBalance.id,
		name: openaiBalance.name,
		description: openaiBalance.description,
		version: openaiBalance.version,
		apiVersion: PLUGIN_API_VERSION,
		roles: ["account"],
		config: { fields: openaiBalance.fields },
		trust: "in-process",
	},
	create: () => ({ ...openaiBalance, fields: [...openaiBalance.fields] }),
}
