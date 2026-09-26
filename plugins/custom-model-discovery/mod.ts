import type { Plugin, PluginContext } from "../../src/plugins/base.ts"
import { PLUGIN_API_VERSION } from "../../src/plugins/api/index.ts"
import type { PluginRegistration } from "../../src/plugins/runtime/index.ts"
import { getStr } from "../../src/plugins/base.ts"
import { MAX_COMPACT_RESPONSE_BYTES, PROBE_TIMEOUT_MS } from "../../src/config/constants.ts"
import { fetchWithTimeout, readResponseBody } from "../../src/util/http.ts"
import { normalizeModelId } from "../../src/core/models/normalize.ts"

const MAX_DISCOVERED_MODELS = 2_000

function resolvePath(value: unknown, path: string): unknown {
	if (!path) return value
	let current = value
	for (const segment of path.split(".").filter(Boolean)) {
		if (current === null || typeof current !== "object") return undefined
		current = (current as Record<string, unknown>)[segment]
	}
	return current
}

function modelList(payload: unknown, listPath: string, idPath: string): string[] {
	const candidate = listPath
		? resolvePath(payload, listPath)
		: resolvePath(payload, "data") ?? resolvePath(payload, "models") ?? payload
	if (!Array.isArray(candidate)) {
		throw new Error(`model list path '${listPath || "data/models/root"}' is not an array`)
	}

	const models = new Set<string>()
	for (const item of candidate) {
		const raw = typeof item === "string" ? item : resolvePath(item, idPath || "id")
		const model = normalizeModelId(raw)
		if (!model) continue
		models.add(model)
		if (models.size >= MAX_DISCOVERED_MODELS) break
	}
	if (models.size === 0) throw new Error("model catalog returned no usable model ids")
	return [...models]
}

function authHeaders(ctx: PluginContext): Headers {
	const headers = new Headers({ accept: "application/json" })
	const mode = getStr(ctx.extra, "auth_mode", "bearer")
	switch (mode) {
		case "none":
			break
		case "bearer":
			headers.set("authorization", `Bearer ${ctx.apiKey}`)
			break
		case "x-api-key":
			headers.set("x-api-key", ctx.apiKey)
			break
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
			break
		}
		default:
			throw new Error(`unsupported auth_mode: ${mode}`)
	}
	return headers
}

/**
 * Model discovery for providers whose catalog is not OpenAI-shaped. The hook
 * runs only during channel capability probing; its result is persisted with
 * the capability snapshot and therefore never adds latency to `/v1/models`.
 */
const customModelDiscovery: Plugin = {
	id: "custom-model-discovery",
	name: "Custom Model Discovery",
	description: "从自定义 JSON 接口发现模型，适配非标准目录结构和认证头",
	version: "1.0.0",
	fields: [
		{
			key: "models_url",
			label: "Models URL",
			type: "text",
			required: true,
			placeholder: "https://provider.example/catalog",
		},
		{
			key: "models_path",
			label: "Models Array Path",
			type: "text",
			placeholder: "data",
			hint: "点号路径；留空会依次尝试 data、models 和根数组",
		},
		{
			key: "model_id_path",
			label: "Model ID Path",
			type: "text",
			placeholder: "id",
			hint: "数组元素为对象时，模型 ID 的点号路径",
		},
		{
			key: "auth_mode",
			label: "Authentication",
			type: "select",
			options: [
				{ value: "bearer", label: "Channel key as Bearer" },
				{ value: "x-api-key", label: "Channel key as x-api-key" },
				{ value: "none", label: "No authentication" },
				{ value: "custom", label: "Custom header" },
			],
		},
		{ key: "header_name", label: "Custom Header Name", type: "text" },
		{ key: "header_value", label: "Custom Header Value", type: "password" },
	],

	async discoverModels(ctx: PluginContext) {
		const rawUrl = getStr(ctx.extra, "models_url")
		if (!rawUrl) throw new Error("models_url not configured")
		let url: URL
		try {
			url = new URL(rawUrl, ctx.baseUrl)
		} catch {
			throw new Error("models_url is invalid")
		}
		if (
			(url.protocol !== "http:" && url.protocol !== "https:") || url.username ||
			url.password ||
			url.hash
		) {
			throw new Error(
				"models_url must be an http(s) URL without embedded credentials or fragment",
			)
		}
		// `bearer`/`x-api-key` attach the CHANNEL's own API key, which must never
		// leave the provider origin, so those modes are pinned same-origin.
		// `custom` sends an explicitly-configured, discovery-specific header value
		// (a separate panel token the admin knowingly points at a specific host),
		// so a cross-origin panel is allowed — this is the documented escape hatch
		// for non-standard catalogs. `none` is credential-free.
		const authMode = getStr(ctx.extra, "auth_mode", "bearer")
		if (authMode === "bearer" || authMode === "x-api-key") {
			let base: URL
			try {
				base = new URL(ctx.baseUrl!)
			} catch {
				throw new Error("channel base URL is invalid for authenticated model discovery")
			}
			if (url.origin !== base.origin) {
				throw new Error(
					"models_url must use the channel base URL origin when sending the channel API key",
				)
			}
		}

		ctx.log(`discovering models from ${url.origin}`)
		const response = await fetchWithTimeout(
			url.href,
			{ headers: authHeaders(ctx), redirect: "error", signal: ctx.signal },
			PROBE_TIMEOUT_MS,
			{ client: ctx.httpClient },
		)
		if (!response.ok) throw new Error(`model catalog returned HTTP ${response.status}`)
		const bytes = await readResponseBody(
			response,
			MAX_COMPACT_RESPONSE_BYTES,
			PROBE_TIMEOUT_MS,
			ctx.signal,
		)
		let payload: unknown
		try {
			payload = JSON.parse(new TextDecoder().decode(bytes))
		} catch {
			throw new Error("model catalog did not return valid JSON")
		}
		return modelList(
			payload,
			getStr(ctx.extra, "models_path"),
			getStr(ctx.extra, "model_id_path", "id"),
		)
	},
}

export const customModelDiscoveryRegistration: PluginRegistration<Plugin> = {
	manifest: {
		id: customModelDiscovery.id,
		name: customModelDiscovery.name,
		description: customModelDiscovery.description,
		version: customModelDiscovery.version,
		apiVersion: PLUGIN_API_VERSION,
		roles: ["discovery"],
		config: { fields: customModelDiscovery.fields },
		trust: "in-process",
	},
	create: () => ({ ...customModelDiscovery, fields: [...customModelDiscovery.fields] }),
}
