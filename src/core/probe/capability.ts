import { PROBE_TIMEOUT_MS } from "../../config/constants.ts"
import type { ChannelCapabilities, EndpointSupport, ProbedProtocol } from "../../types/capability.ts"
import type { Channel } from "../../types/channel.ts"
import { isServable, normalizeBaseUrl } from "../compat.ts"
import { drain, fetchWithTimeout, joinUrl, openaiUrl } from "../../util/http.ts"
import { log } from "../../util/log.ts"

/**
 * Probe-on-save capability detection.
 *
 * Goal (user decision): users shouldn't have to hand-declare what an upstream
 * supports. When a channel is saved we detect, per protocol, which endpoints
 * exist and (when possible) which models are served.
 *
 * Cost discipline: endpoint EXISTENCE is detected by sending a deliberately
 * empty body and distinguishing 404 (missing) from anything else (exists).
 * Empty/malformed bodies are rejected by the upstream with 400/422 *before*
 * any generation, so this costs ~0 tokens. `/v1/models` is a free GET. Real
 * inference is never triggered here (well under the agreed ≤100-token budget).
 */

type Existence = "exists" | "missing" | "error"

/** POST an empty body and classify whether the endpoint exists. */
async function classifyPost(url: string, headers: HeadersInit): Promise<Existence> {
	try {
		const res = await fetchWithTimeout(url, { method: "POST", headers, body: "{}" }, PROBE_TIMEOUT_MS)
		await drain(res)
		return res.status === 404 ? "missing" : "exists"
	} catch {
		return "error"
	}
}

function extractModelIds(data: unknown): string[] | undefined {
	const obj = data as { data?: unknown; models?: unknown } | null
	const arr = (obj?.data ?? obj?.models ?? data) as unknown
	if (!Array.isArray(arr)) return undefined
	const ids = arr
		.map((m) => (typeof m === "string" ? m : (m as { id?: unknown })?.id))
		.filter((x): x is string => typeof x === "string")
	return ids.length > 0 ? ids : undefined
}

/** GET a models listing. Returns existence + parsed ids when reachable. */
async function fetchModels(
	url: string,
	headers: HeadersInit,
): Promise<{ exists: boolean; models?: string[] }> {
	try {
		const res = await fetchWithTimeout(url, { method: "GET", headers }, PROBE_TIMEOUT_MS)
		if (res.status === 404) {
			await drain(res)
			return { exists: false }
		}
		if (!res.ok) {
			await drain(res)
			return { exists: true } // endpoint exists but auth/other error
		}
		const data = await res.json().catch(() => null)
		return { exists: true, models: extractModelIds(data) }
	} catch {
		return { exists: false }
	}
}

async function probeOpenAI(base: string, apiKey: string): Promise<ProbedProtocol> {
	const headers: HeadersInit = {
		"Authorization": `Bearer ${apiKey}`,
		"Content-Type": "application/json",
	}
	console.time("probeOpenAI")
	const [models, chat, completions, responses, embeddings, images] = await Promise.all([
		fetchModels(openaiUrl(base, "models"), headers),
		classifyPost(openaiUrl(base, "chat/completions"), headers),
		classifyPost(openaiUrl(base, "completions"), headers),
		classifyPost(openaiUrl(base, "responses"), headers),
		classifyPost(openaiUrl(base, "embeddings"), headers),
		classifyPost(openaiUrl(base, "images/generations"), headers),
	])
	console.timeEnd("probeOpenAI")
	const endpoints: EndpointSupport = {
		models: models.exists,
		chat: chat === "exists",
		completions: completions === "exists",
		responses: responses === "exists",
		embeddings: embeddings === "exists",
		images: images === "exists",
	}
	return {
		reachable: Object.values(endpoints).some(Boolean),
		endpoints,
		models: models.models,
	}
}

async function probeAnthropic(base: string, apiKey: string): Promise<ProbedProtocol> {
	const headers: HeadersInit = {
		"x-api-key": apiKey,
		"anthropic-version": "2023-06-01",
		"Content-Type": "application/json",
	}
	const [messages, models] = await Promise.all([
		classifyPost(joinUrl(base, "/v1/messages"), headers),
		fetchModels(joinUrl(base, "/v1/models"), headers),
	])
	const endpoints: EndpointSupport = {
		messages: messages === "exists",
		models: models.exists,
	}
	return {
		reachable: Object.values(endpoints).some(Boolean),
		endpoints,
		models: models.models,
	}
}

function failedProbe(err: unknown): ProbedProtocol {
	return { reachable: false, endpoints: {}, error: String(err) }
}

/**
 * Probe both protocols a channel declares a base URL for, in parallel.
 * Always resolves (never throws); per-protocol failures are captured in
 * `ProbedProtocol.error`.
 */
export async function probeChannel(channel: Channel): Promise<ChannelCapabilities> {
	const caps: ChannelCapabilities = { probedAt: Date.now() }
	const tasks: Promise<void>[] = []

	const oa = channel.compat.openai
	if (isServable(oa)) {
		tasks.push(
			probeOpenAI(normalizeBaseUrl(oa.baseUrl)!, channel.apiKey)
				.then((p) => {
					caps.openai = p
				})
				.catch((e) => {
					caps.openai = failedProbe(e)
				}),
		)
	}

	const an = channel.compat.anthropic
	if (isServable(an)) {
		tasks.push(
			probeAnthropic(normalizeBaseUrl(an.baseUrl)!, channel.apiKey)
				.then((p) => {
					caps.anthropic = p
				})
				.catch((e) => {
					caps.anthropic = failedProbe(e)
				}),
		)
	}

	await Promise.all(tasks)
	log.info("probed channel capabilities", {
		channelId: channel.id,
		openai: caps.openai?.endpoints,
		anthropic: caps.anthropic?.endpoints,
	})
	return caps
}
