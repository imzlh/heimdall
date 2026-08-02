import {
	CHANNEL_PROBE_TIMEOUT_MS,
	MAX_COMPACT_RESPONSE_BYTES,
	PROBE_TIMEOUT_MS,
} from "../../config/constants.ts"
import type {
	ChannelCapabilities,
	EndpointSupport,
	ProbedProtocol,
} from "../../types/capability.ts"
import type { Channel } from "../../types/channel.ts"
import { isServable, normalizeBaseUrl } from "../compat.ts"
import { drain, fetchWithTimeout, readResponseBody } from "../../util/http.ts"
import { log } from "../../util/log.ts"
import { normalizeModelIds } from "../models/normalize.ts"
import { discoverChannelModels, probeChannelHealth } from "../../plugins/registry.ts"
import { resolvePluginBaseUrl } from "../../plugins/context.ts"
import { buildUpstreamTarget, transportConfiguredModels } from "../upstream-transport.ts"

/**
 * Probe-on-save capability detection.
 *
 * Goal (user decision): users shouldn't have to hand-declare what an upstream
 * supports. When a channel is saved we detect, per protocol, which endpoints
 * exist and (when possible) which models are served.
 *
 * Cost discipline: endpoint EXISTENCE is detected by sending a deliberately
 * empty body and distinguishing missing, unauthorized, validation, and
 * transient responses. Empty/malformed bodies are rejected by the upstream
 * with 400/422 *before* any generation, so this costs ~0 tokens. `/v1/models`
 * is a free GET. Real inference is never triggered here (well under the agreed
 * ≤100-token budget).
 */

type Existence = "exists" | "missing" | "unauthorized" | "unavailable" | "error"

const PROBE_VALIDATION_STATUSES = new Set([400, 409, 415, 422])
const MAX_PROBE_ERROR_BYTES = 64 * 1024
const MAX_CONCURRENT_DEPLOYMENT_PROBES = 4

export interface ProbeChannelOptions {
	signal?: AbortSignal
	timeoutMs?: number
}

function linkedProbeController(parent?: AbortSignal): {
	controller: AbortController
	dispose: () => void
} {
	const controller = new AbortController()
	const relay = () => controller.abort(parent?.reason ?? new DOMException("Aborted", "AbortError"))
	if (parent?.aborted) relay()
	else parent?.addEventListener("abort", relay, { once: true })
	return {
		controller,
		dispose: () => parent?.removeEventListener("abort", relay),
	}
}

function isAzureUnsupportedError(bytes: Uint8Array): boolean {
	let payload: unknown
	try {
		payload = JSON.parse(new TextDecoder().decode(bytes))
	} catch {
		return false
	}
	const error = (payload as { error?: unknown } | null)?.error
	const record = error && typeof error === "object" ? error as Record<string, unknown> : undefined
	const candidates = [
		record?.code,
		record?.message,
		(payload as Record<string, unknown> | null)?.code,
	]
		.filter((value): value is string => typeof value === "string")
	for (const candidate of candidates) {
		if (
			/operation\s*(?:does\s*not\s*work|not\s*supported|unsupported)/i.test(candidate) ||
			/(?:deployment|model|resource)\s*(?:not\s*found|does\s*not\s*exist)/i.test(candidate)
		) return true
	}
	return false
}

async function mapWithConcurrency<T, R>(
	items: readonly T[],
	concurrency: number,
	worker: (item: T) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(items.length)
	let next = 0
	const run = async (): Promise<void> => {
		while (true) {
			const index = next++
			if (index >= items.length) return
			results[index] = await worker(items[index])
		}
	}
	await Promise.all(
		Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, () => run()),
	)
	return results
}

/**
 * Response array a working endpoint must produce, mirroring the check the
 * forwarder applies at request time. Kept in step with `expectedArrayField` in
 * `proxy/forward.ts`: if the two disagree, a channel can pass probing and then
 * fail every request.
 */
const ENDPOINT_RESULT_ARRAY: Partial<Record<string, string>> = {
	chat: "choices",
	completions: "choices",
	responses: "output",
	embeddings: "data",
	images: "data",
	messages: "content",
}

/**
 * Decide whether a 200 to a deliberately invalid probe really means "this
 * endpoint works".
 *
 * The probe POSTs `{}`, which has no model and no messages, so a genuine
 * inference endpoint must reject it — that rejection (400/422) is what proves
 * the endpoint exists and validates input. A 200 is therefore suspicious: it is
 * what a stub, a captive portal, or a decommissioned route returns.
 *
 * One such upstream answered every request with HTTP 200 and
 * `{"code":0,"msg":"该接口未接入…","data":null}`. Because the status was 200 the
 * probe recorded `chat: true` and the channel was enrolled as healthy, while
 * every real request was then rejected by the forwarder for lacking `choices`.
 * The channel sat in the pool advertising models it could not serve.
 *
 * So a 200 only counts when the body carries the array that endpoint is supposed
 * to return. An upstream lax enough to accept an empty body AND shaped like a
 * real reply still passes; one that returns prose or a status envelope does not.
 */
function isPlausibleEndpointBody(bytes: Uint8Array | undefined, endpoint: string): boolean {
	const field = ENDPOINT_RESULT_ARRAY[endpoint]
	// No known result shape (e.g. a models listing) — nothing to verify here.
	if (!field) return true
	if (!bytes || bytes.length === 0) return false
	let payload: unknown
	try {
		payload = JSON.parse(new TextDecoder().decode(bytes))
	} catch {
		return false
	}
	if (!payload || typeof payload !== "object") return false
	const record = payload as Record<string, unknown>
	// An error envelope is a valid answer to an invalid body: the endpoint is
	// there and rejected the input, which is exactly what the probe wants to see.
	if (record.error !== undefined) return true
	return Array.isArray(record[field])
}

/** POST an empty body and classify whether the endpoint exists. */
async function classifyPost(
	url: string,
	headers: HeadersInit,
	azure = false,
	signal?: AbortSignal,
	endpoint = "",
): Promise<Existence> {
	try {
		const res = await fetchWithTimeout(
			url,
			{ method: "POST", headers, body: "{}", redirect: "error", signal },
			PROBE_TIMEOUT_MS,
		)
		let errorBody: Uint8Array | undefined
		// A 2xx has to be inspected, not trusted: see isPlausibleEndpointBody.
		if ((azure && PROBE_VALIDATION_STATUSES.has(res.status)) || res.ok) {
			errorBody = await readResponseBody(res, MAX_PROBE_ERROR_BYTES, PROBE_TIMEOUT_MS, signal)
		} else {
			await drain(res)
		}
		if (res.status === 404) return "missing"
		if (res.status === 401 || res.status === 403) return "unauthorized"
		if (azure && errorBody && isAzureUnsupportedError(errorBody)) return "missing"
		if (res.ok) return isPlausibleEndpointBody(errorBody, endpoint) ? "exists" : "unavailable"
		if (PROBE_VALIDATION_STATUSES.has(res.status)) return "exists"
		return "unavailable"
	} catch {
		return "error"
	}
}

function extractModelIds(data: unknown): string[] | undefined {
	const obj = data as { data?: unknown; models?: unknown } | null
	const arr = (obj?.data ?? obj?.models ?? data) as unknown
	if (!Array.isArray(arr)) return undefined
	const ids = normalizeModelIds(arr
		.map((m) => (typeof m === "string" ? m : (m as { id?: unknown })?.id)))
	return ids.length > 0 ? ids : undefined
}

/** GET a models listing. Returns existence + parsed ids when reachable. */
async function fetchModels(
	url: string,
	headers: HeadersInit,
	signal?: AbortSignal,
): Promise<{ exists: boolean; authorized: boolean; models?: string[] }> {
	try {
		const res = await fetchWithTimeout(
			url,
			{ method: "GET", headers, redirect: "error", signal },
			PROBE_TIMEOUT_MS,
		)
		if (res.status === 404) {
			await drain(res)
			return { exists: false, authorized: true }
		}
		if (res.status === 401 || res.status === 403) {
			await drain(res)
			return { exists: true, authorized: false }
		}
		if (!res.ok) {
			await drain(res)
			return { exists: true, authorized: true } // endpoint exists but auth/other error
		}
		const bytes = await readResponseBody(
			res,
			MAX_COMPACT_RESPONSE_BYTES,
			PROBE_TIMEOUT_MS,
			signal,
		)
		const data = JSON.parse(new TextDecoder().decode(bytes))
		return { exists: true, authorized: true, models: extractModelIds(data) }
	} catch {
		return { exists: false, authorized: false }
	}
}

async function probeOpenAI(
	channel: Channel,
	base: string,
	signal: AbortSignal,
): Promise<ProbedProtocol> {
	const target = (endpointPath: string, requestedModel?: string) =>
		buildUpstreamTarget(channel, "openai", {
			baseUrl: base,
			endpointPath,
			requestedModel,
			headers: { "Content-Type": "application/json" },
		})
	const configuredModels = transportConfiguredModels(channel, "openai")
	const deployments: Array<string | undefined> = configuredModels ?? [undefined]
	const azure = channel.compat.openai?.transport?.style === "azure"
	const [models, deploymentResults] = await Promise.all([
		configuredModels
			? Promise.resolve({ exists: false, authorized: true, models: configuredModels })
			: (() => {
				const modelsTarget = target("models")
				return fetchModels(modelsTarget.url, modelsTarget.headers, signal)
			})(),
		mapWithConcurrency(deployments, MAX_CONCURRENT_DEPLOYMENT_PROBES, async (requestedModel) => {
			if (signal.aborted) {
				return {
					chat: "error" as Existence,
					completions: "error" as Existence,
					responses: "error" as Existence,
					embeddings: "error" as Existence,
					images: "error" as Existence,
				}
			}
			const chatTarget = target("chat/completions", requestedModel)
			const completionsTarget = target("completions", requestedModel)
			const responsesTarget = target("responses", requestedModel)
			const embeddingsTarget = target("embeddings", requestedModel)
			const imagesTarget = target("images/generations", requestedModel)
			const [chat, completions, responses, embeddings, images] = await Promise.all([
				classifyPost(chatTarget.url, chatTarget.headers, azure, signal, "chat"),
				classifyPost(
					completionsTarget.url,
					completionsTarget.headers,
					azure,
					signal,
					"completions",
				),
				classifyPost(responsesTarget.url, responsesTarget.headers, azure, signal, "responses"),
				classifyPost(embeddingsTarget.url, embeddingsTarget.headers, azure, signal, "embeddings"),
				classifyPost(imagesTarget.url, imagesTarget.headers, azure, signal, "images"),
			])
			return { chat, completions, responses, embeddings, images }
		}),
	])
	const endpointState = (name: keyof (typeof deploymentResults)[number]): Existence[] =>
		deploymentResults.map((result) => result[name])
	// Azure deployments are partitioned by model: a gpt-4 deployment serves
	// chat/completions while an embedding deployment 404s chat yet serves
	// embeddings. Aggregate endpoint existence as a UNION across deployments —
	// an endpoint exists once ANY deployment confirms it, so heterogeneous
	// deployments never veto one another. A transient/unknown result on one
	// deployment cannot mask existence proven on another; only a truly absent
	// endpoint (no deployment ever confirmed it) stays false. Non-Azure channels
	// probe a single implicit deployment, so this collapses to the old behavior.
	const supportedAnywhere = (name: keyof (typeof deploymentResults)[number]): boolean =>
		endpointState(name).some((result) => result === "exists")
	const endpoints: EndpointSupport = {
		models: models.exists,
		chat: supportedAnywhere("chat"),
		completions: supportedAnywhere("completions"),
		responses: supportedAnywhere("responses"),
		embeddings: supportedAnywhere("embeddings"),
		images: supportedAnywhere("images"),
	}
	const reachable = (["chat", "completions", "responses", "embeddings", "images"] as const)
		.some(supportedAnywhere)
	const inference = deploymentResults.flatMap((result) => Object.values(result))
	return {
		reachable,
		endpoints,
		models: models.models,
		error: !reachable && inference.some((result) => result === "unauthorized")
			? "upstream authentication rejected"
			: !reachable && inference.some((result) => result === "unavailable" || result === "error")
			? "upstream inference endpoints are unavailable"
			: undefined,
	}
}

async function probeAnthropic(
	channel: Channel,
	base: string,
	signal: AbortSignal,
): Promise<ProbedProtocol> {
	const initialHeaders: HeadersInit = {
		"anthropic-version": "2023-06-01",
		"Content-Type": "application/json",
	}
	const messagesTarget = buildUpstreamTarget(channel, "anthropic", {
		baseUrl: base,
		endpointPath: "messages",
		headers: initialHeaders,
	})
	const modelsTarget = buildUpstreamTarget(channel, "anthropic", {
		baseUrl: base,
		endpointPath: "models",
		headers: initialHeaders,
	})
	const [messages, models] = await Promise.all([
		classifyPost(messagesTarget.url, messagesTarget.headers, false, signal, "messages"),
		fetchModels(modelsTarget.url, modelsTarget.headers, signal),
	])
	const endpoints: EndpointSupport = {
		messages: messages === "exists",
		models: models.exists,
	}
	return {
		reachable: messages === "exists",
		endpoints,
		models: models.models,
		error: messages === "unauthorized" ? "upstream authentication rejected" : undefined,
	}
}

function failedProbe(err: unknown): ProbedProtocol {
	return { reachable: false, endpoints: {}, error: String(err) }
}

function mergeModels(existing: string[] | undefined, discovered: string[]): string[] {
	return [...new Set([...(existing ?? []), ...discovered])]
}

/**
 * Plugin discovery augments the protocol probe snapshot. Manual `compat.models`
 * remains the final override in core/compat.ts, while a failed plugin hook leaves
 * the ordinary `/v1/models` result untouched.
 */
function mergePluginModels(
	channel: Channel,
	caps: ChannelCapabilities,
	models: string[] | null,
): void {
	if (!models?.length) return
	for (const protocol of ["openai", "anthropic"] as const) {
		if (!isServable(channel.compat[protocol])) continue
		const current = caps[protocol]
		if (!current) continue
		current.models = mergeModels(current.models, models)
	}
}

/**
 * A valid custom health result is an explicit operator-selected reachability
 * override. It never invents endpoint or model support. Hook failures return
 * null in the registry and therefore leave the ordinary probes untouched.
 */
function mergePluginHealth(
	channel: Channel,
	caps: ChannelCapabilities,
	result: Awaited<ReturnType<typeof probeChannelHealth>>,
): void {
	if (!result || !channel.pluginId) return
	let scopeOrigin: string | undefined
	try {
		const baseUrl = resolvePluginBaseUrl(channel)
		if (baseUrl) scopeOrigin = new URL(baseUrl).origin
	} catch {
		// The ordinary protocol probe/validation remains authoritative for bad URLs.
	}
	caps.pluginHealth = { pluginId: channel.pluginId, ...result, scopeOrigin }
	const error = result.message ?? `plugin ${channel.pluginId} reported the channel unhealthy`
	for (const protocol of ["openai", "anthropic"] as const) {
		if (!isServable(channel.compat[protocol])) continue
		if (scopeOrigin) {
			try {
				if (new URL(channel.compat[protocol]!.baseUrl!).origin !== scopeOrigin) continue
			} catch {
				continue
			}
		}
		const current = caps[protocol]
		if (!current) continue
		// A public or separately-authenticated health endpoint cannot prove that
		// the inference credential is valid. Never let it mask explicit 401/403
		// evidence from data-plane endpoints.
		if (result.healthy && current.error === "upstream authentication rejected") continue
		current.reachable = result.healthy
		current.error = result.healthy ? undefined : error
	}
}

/**
 * Probe both protocols and optional plugin hooks within one wall-clock budget.
 * Losing tasks remain observed by `allSettled`, while results are snapshotted
 * before returning so a cancellation-ignoring hook cannot mutate capabilities
 * after the caller has resumed.
 */
export async function probeChannel(
	channel: Channel,
	options: ProbeChannelOptions = {},
): Promise<ChannelCapabilities> {
	const timeoutMs = options.timeoutMs ?? CHANNEL_PROBE_TIMEOUT_MS
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		throw new RangeError("channel capability probe timeout must be positive")
	}

	const probedAt = Date.now()
	const { controller, dispose } = linkedProbeController(options.signal)
	const timeoutError = new Error(`channel capability probe timed out after ${timeoutMs}ms`)
	let timedOut = false
	const timer = setTimeout(() => {
		timedOut = true
		controller.abort(timeoutError)
	}, timeoutMs)

	let openaiResult: ProbedProtocol | undefined
	let anthropicResult: ProbedProtocol | undefined
	let pluginModelsResult: string[] | null = null
	let pluginModelsSettled = false
	let pluginHealthResult: Awaited<ReturnType<typeof probeChannelHealth>> = null
	let pluginHealthSettled = false
	const tasks: Promise<void>[] = []
	// Start optional hooks alongside protocol probes so custom control-plane IO
	// does not serially extend channel-save or recovery latency.
	tasks.push(
		discoverChannelModels(channel, { signal: controller.signal }).then(
			(result) => {
				pluginModelsResult = result
				pluginModelsSettled = true
			},
			() => {
				pluginModelsSettled = true
			},
		),
		probeChannelHealth(channel, { signal: controller.signal }).then(
			(result) => {
				pluginHealthResult = result
				pluginHealthSettled = true
			},
			() => {
				pluginHealthSettled = true
			},
		),
	)

	const oa = channel.compat.openai
	if (isServable(oa)) {
		tasks.push(
			probeOpenAI(channel, normalizeBaseUrl(oa.baseUrl)!, controller.signal)
				.then((p) => {
					openaiResult = p
				})
				.catch((e) => {
					openaiResult = failedProbe(e)
				}),
		)
	}

	const an = channel.compat.anthropic
	if (isServable(an)) {
		tasks.push(
			probeAnthropic(channel, normalizeBaseUrl(an.baseUrl)!, controller.signal)
				.then((p) => {
					anthropicResult = p
				})
				.catch((e) => {
					anthropicResult = failedProbe(e)
				}),
		)
	}

	let abortListener: (() => void) | undefined
	const aborted = new Promise<"aborted">((resolve) => {
		abortListener = () => resolve("aborted")
		if (controller.signal.aborted) abortListener()
		else controller.signal.addEventListener("abort", abortListener, { once: true })
	})
	const settled = Promise.allSettled(tasks).then(() => "settled" as const)
	let outcome: "aborted" | "settled"
	try {
		outcome = await Promise.race([settled, aborted])
	} finally {
		clearTimeout(timer)
		if (abortListener) controller.signal.removeEventListener("abort", abortListener)
		dispose()
	}

	const stopMessage = timedOut ? timeoutError.message : "channel capability probe aborted"
	const caps: ChannelCapabilities = {
		probedAt,
		openai: isServable(oa)
			? openaiResult ?? failedProbe(controller.signal.reason ?? stopMessage)
			: undefined,
		anthropic: isServable(an)
			? anthropicResult ?? failedProbe(controller.signal.reason ?? stopMessage)
			: undefined,
		error: outcome === "aborted" ? stopMessage : undefined,
	}
	if (pluginModelsSettled) mergePluginModels(channel, caps, pluginModelsResult)
	if (pluginHealthSettled) mergePluginHealth(channel, caps, pluginHealthResult)
	log.info("probed channel capabilities", {
		channelId: channel.id,
		openai: caps.openai?.endpoints,
		anthropic: caps.anthropic?.endpoints,
		pluginHealth: caps.pluginHealth?.healthy,
	})
	return caps
}
