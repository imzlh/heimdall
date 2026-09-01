import {
	CHANNEL_PROBE_TIMEOUT_MS,
	MAX_COMPACT_RESPONSE_BYTES,
	PROBE_TIMEOUT_MS,
} from "../../config/constants.ts"
import type {
	ChannelCapabilities,
	EndpointSupport,
	ModelLimits,
	ModelModality,
	ProbedProtocol,
	ProbeFailureCode,
} from "../../types/capability.ts"
import type { Channel } from "../../types/channel.ts"
import { isServable, normalizeBaseUrl } from "../compat.ts"
import { drain, fetchWithTimeout, readResponseBody } from "../../util/http.ts"
import { boundText, log, redactText, redactValues } from "../../util/log.ts"
import { normalizeModelId, normalizeModelIds } from "../models/normalize.ts"
import { modelIdLooksLikeImageGenerator } from "../models/discovery.ts"
import {
	discoverChannelModels,
	getPlugin,
	type ModelDiscoveryResult,
	probeChannelHealth,
} from "../../plugins/registry.ts"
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

type Existence =
	| "exists"
	| "missing"
	| "unauthorized"
	/** Credential accepted, but the upstream declared its quota spent for now. */
	| "exhausted"
	| "unavailable"
	| "error"

const MAX_PROBE_ERROR_BYTES = 64 * 1024
/** Cap on an upstream explanation kept for the admin UI. */
const MAX_PROBE_MESSAGE_CHARS = 300
export const MAX_CONCURRENT_DEPLOYMENT_PROBES = 4
/**
 * How many models a named retry may try before giving up on an endpoint.
 *
 * Each one is an empty-bodied request that generates nothing, but they are serial
 * and every sweep pays for them, so the walk has to end. Three is enough to get
 * past a listing that happens to open with image models without turning a probe
 * into a scan of the catalogue.
 */
const MAX_NAMED_PROBE_MODELS = 3

export interface ProbeChannelOptions {
	signal?: AbortSignal
	timeoutMs?: number
	/**
	 * The channel's last capability snapshot, when one exists.
	 *
	 * Consulted only to carry a model listing across a sweep that could not read
	 * one. Endpoint verdicts are never inherited: those are re-established every
	 * sweep, and a stale `true` would keep routing to an endpoint that has gone.
	 */
	previous?: ChannelCapabilities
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
	imageEdits: "data",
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

/**
 * Read the upstream's own explanation out of a probe response.
 *
 * A channel rejected at save time never serves a request, so nothing else will
 * ever log why. Without this the operator is told only that the source is
 * "unreachable" and is left to guess between a wrong base URL, a bad key, an
 * exhausted quota, and an endpoint that answers 200 with prose — which are four
 * completely different things to go and fix.
 */
function upstreamProbeMessage(
	body: Uint8Array | undefined,
	secret?: string,
): string | undefined {
	if (!body || body.length === 0) return undefined
	let payload: unknown
	try {
		payload = JSON.parse(new TextDecoder().decode(body))
	} catch {
		return undefined
	}
	if (!payload || typeof payload !== "object") return undefined
	const record = payload as Record<string, unknown>
	const error = record.error
	const nested = error && typeof error === "object" ? error as Record<string, unknown> : undefined
	for (const candidate of [nested?.message, error, record.msg, record.message, record.detail]) {
		if (typeof candidate === "string" && candidate.trim()) {
			// Both maskings, per the contract in `redactValues`: the patterns catch a
			// key echoed with its name or a known prefix, and the exact-value pass
			// catches a bare credential echoed with neither. This message is persisted
			// into the capability record, which no rotation or log retention reaches.
			const masked = secret ? redactValues(candidate, [secret]) : candidate
			return boundText(redactText(masked), MAX_PROBE_MESSAGE_CHARS)
		}
	}
	return undefined
}

/** POST an empty body and classify whether the endpoint exists. */
async function classifyPost(
	url: string,
	headers: HeadersInit,
	opts: {
		azure?: boolean
		signal?: AbortSignal
		endpoint?: string
		body?: string
		/** Channel credential, masked out of any message this captures. */
		secret?: string
	} = {},
): Promise<{ existence: Existence; message?: string; modelRejected?: boolean }> {
	const { azure = false, signal, endpoint = "", body = "{}", secret } = opts
	try {
		const res = await fetchWithTimeout(
			url,
			{ method: "POST", headers, body, redirect: "error", signal },
			PROBE_TIMEOUT_MS,
		)
		// Read on every status, not just the ones that are acted on. A rejection
		// body is the only place an upstream explains itself, and the probe is the
		// last chance to capture it: a channel whose endpoint is recorded missing
		// never serves a request, so nothing later ever logs why. Bounded by
		// MAX_PROBE_ERROR_BYTES and the probe timeout, against a request that
		// generated nothing.
		//
		// Failing to read it is not a verdict. An oversized or stalled error page
		// would otherwise discard the status entirely and report `error`, so a 400
		// that proves the endpoint exists — or a 404 that proves it does not —
		// became "unreachable" on the strength of the page's size. Statuses are
		// authoritative on their own; the body only ever adds detail.
		let errorBody: Uint8Array | undefined
		try {
			errorBody = await readResponseBody(res, MAX_PROBE_ERROR_BYTES, PROBE_TIMEOUT_MS, signal)
		} catch (err) {
			// A cancelled probe has no verdict to give; only a body-shaped failure
			// falls through to status-based classification.
			if (signal?.aborted || (err instanceof DOMException && err.name === "AbortError")) throw err
			errorBody = undefined
		}
		const message = upstreamProbeMessage(errorBody, secret)
		// Computed regardless of the verdict below: a caller that can retry with a
		// different model needs to know the rejection was about the model even when
		// the status alone would have been conclusive.
		const modelRejected = declaresModelRejection(errorBody)
		// The verdict is a rule about status, and nothing else.
		//
		// 404 and 403 are the failures: the first is the upstream saying the route
		// does not exist, the second a refusal at the credential. A 5xx is also not
		// proof — nothing demonstrably handled the request — and telling a transient
		// outage from a retired relay is the health layer's job, not this one's.
		//
		// Everything else means something reached a handler and had an opinion about
		// the request, which is the only question this probe asks. That includes every
		// 4xx that is not 403/404: a missing `messages` array, a model the relay does
		// not dispatch, a spent balance, a rate limit. Each is a true statement made by
		// code sitting behind the route.
		//
		// Reading the body to decide this was the old design, and every relay that
		// phrased a refusal a new way took a channel down until a pattern was added
		// for it. Three outages came from exactly that: "unknown provider for model",
		// then "model grok-imagine-image is only supported on /v1/images/generations",
		// then "You have run out of credits or need a Grok subscription". All three
		// proved the request had been handled, and all three were read as an absent
		// endpoint — which made every model on the channel answer 503 before anything
		// was contacted. Being wrong the other way costs one failed request that
		// relays the upstream's own words.
		if (res.status === 404) return { existence: "missing", message, modelRejected }
		if (res.status === 401 || res.status === 403) {
			// A declared quota problem is not a credential problem: the endpoint is
			// there and the key is accepted, the pool is simply empty for now.
			return {
				existence: errorBody && declaresProbeRateLimit(errorBody) ? "exhausted" : "unauthorized",
				message,
				modelRejected,
			}
		}
		// Azure answers an unsupported route with a 200-shaped envelope rather than a
		// 404, so this body read survives: it is how that platform spells the status
		// above, not a guess at phrasing.
		if (azure && errorBody && isAzureUnsupportedError(errorBody)) {
			return { existence: "missing", message, modelRejected }
		}
		// A 2xx whose body is not a completion is the retired-relay shape: it claimed
		// success while serving nothing, which is the one case where a 200 is not
		// evidence.
		if (res.ok) {
			return {
				existence: isPlausibleEndpointBody(errorBody, endpoint) ? "exists" : "unavailable",
				message,
				modelRejected,
			}
		}
		if (res.status >= 500) return { existence: "unavailable", message, modelRejected }
		return { existence: "exists", message, modelRejected }
	} catch (err) {
		return {
			existence: "error",
			message: boundText(redactText(String(err)), MAX_PROBE_MESSAGE_CHARS),
		}
	}
}

/**
 * Whether a rejection is a complaint about the MODEL rather than about the route.
 *
 * No longer part of the existence verdict — status alone decides that now — but
 * still what steers the named-model retry: a relay that dispatches by model has
 * to be asked with a model it serves, and this says whether the last name was
 * the problem so the walk knows to try the next one rather than stop.
 *
 * Kept narrow for that reason: only a claim that names a route the model does
 * belong to, or that the model is unknown here. A complaint about the missing
 * `messages` array is about the body, so the next candidate would hear the same
 * thing and the walk should end.
 */
function declaresModelRejection(body: Uint8Array | undefined): boolean {
	if (!body || body.length === 0) return false
	let payload: unknown
	try {
		payload = JSON.parse(new TextDecoder().decode(body))
	} catch {
		return false
	}
	if (!payload || typeof payload !== "object") return false
	const record = payload as Record<string, unknown>
	const error = record.error
	const nested = error && typeof error === "object" ? error as Record<string, unknown> : undefined
	// `param: "model"` is the machine-readable form of the same complaint.
	if (typeof nested?.param === "string" && nested.param.trim().toLowerCase() === "model") {
		return true
	}
	for (const candidate of [nested?.message, error, record.msg, record.message, record.detail]) {
		if (typeof candidate !== "string" || !candidate.trim()) continue
		if (
			// "…is only supported on /v1/images/generations and /v1/images/edits"
			/only\s+(?:be\s+)?(?:supported|available|used)\s+(?:on|via|with|through)/i.test(candidate) ||
			// "unknown provider for model", "model not found", "unsupported model"
			/\b(?:unknown|unsupported|invalid|unavailable)\s+(?:provider\s+for\s+)?model\b/i.test(
				candidate,
			) ||
			/\bmodel\b[^.]{0,40}\b(?:not\s+(?:found|supported|available)|does\s+not\s+exist)\b/i.test(
				candidate,
			)
		) return true
	}
	return false
}

/**
 * Whether an auth-shaped probe rejection declares a quota problem. Only an
 * explicit machine-readable claim counts; matching on prose would guess at an
 * upstream's wording and could excuse a genuinely revoked key.
 */
function declaresProbeRateLimit(body: Uint8Array): boolean {
	let payload: unknown
	try {
		payload = JSON.parse(new TextDecoder().decode(body))
	} catch {
		return false
	}
	if (!payload || typeof payload !== "object") return false
	const error = (payload as Record<string, unknown>).error
	const record = error && typeof error === "object" ? error as Record<string, unknown> : undefined
	const type = record?.type ?? (payload as Record<string, unknown>).type
	if (typeof type === "string" && /rate[_-]?limit|quota/i.test(type)) return true
	const code = record?.code ?? (payload as Record<string, unknown>).code
	return typeof code === "string" && /rate[_-]?limit|quota|exhaust/i.test(code)
}

/**
 * Modality fields a models listing may carry, in the OpenRouter-shaped
 * convention some OpenAI-compatible upstreams follow. These are not part of
 * OpenAI's `/v1/models` contract, so they are read opportunistically and their
 * absence is recorded as absence rather than as a denial.
 */
const MODALITY_FIELDS = { input: "input_modalities", output: "output_modalities" } as const
/**
 * Bounds on captured modality data. The listing is untrusted input persisted
 * into a capability record, so a hostile or broken upstream must not be able to
 * grow that record without limit.
 */
const MAX_MODALITIES_PER_MODEL = 16
const MAX_MODALITY_CHARS = 64

/**
 * Read one modality array out of a listing entry.
 *
 * Returns undefined when the field is missing or is not an array, which keeps
 * "the upstream published nothing" distinct from "the upstream published a list
 * that does not include this modality". Only the second is evidence of absent
 * support; conflating them would let a plain OpenAI-spec listing read as a
 * declaration that no model can do anything.
 *
 * A present-but-unusable array (all entries junk) still yields an empty array
 * rather than undefined: the upstream did answer, and an entry it chose not to
 * describe in usable terms is not the same as an entry it never described.
 */
function extractModalityList(entry: Record<string, unknown>, field: string): string[] | undefined {
	const raw = entry[field]
	if (!Array.isArray(raw)) return undefined
	const values: string[] = []
	for (const value of raw) {
		if (typeof value !== "string") continue
		const modality = value.trim()
		if (!modality || modality.length > MAX_MODALITY_CHARS) continue
		if (!values.includes(modality)) values.push(modality)
		if (values.length >= MAX_MODALITIES_PER_MODEL) break
	}
	return values
}

/** Modality data for one listing entry, or undefined when it declares none. */
function extractModelModality(entry: unknown): ModelModality | undefined {
	if (!entry || typeof entry !== "object") return undefined
	const record = entry as Record<string, unknown>
	const input = extractModalityList(record, MODALITY_FIELDS.input)
	const output = extractModalityList(record, MODALITY_FIELDS.output)
	if (!input && !output) return undefined
	const modality: ModelModality = {}
	if (input) modality.input = input
	if (output) modality.output = output
	return modality
}

/**
 * Field names a listing may use for a context window, most specific first.
 *
 * No standard exists, so every shape this gateway has seen is tried in turn:
 * OpenRouter publishes `context_length`, vLLM `max_model_len`, Ollama-shaped
 * relays `context_window`, and several aggregators nest the same number under
 * `top_provider`. `max_input_tokens` is deliberately last — it describes the
 * prompt half rather than the whole window, so it is the least precise answer to
 * the question being asked and must not shadow a real total.
 */
const CONTEXT_TOKEN_FIELDS = [
	"context_length",
	"context_window",
	"max_model_len",
	"max_context_length",
	"max_context_tokens",
	"max_input_tokens",
] as const
/** Field names for a separately published completion cap. */
const OUTPUT_TOKEN_FIELDS = ["max_output_tokens", "max_completion_tokens", "max_tokens"] as const
/**
 * Bounds on a published limit. The listing is untrusted input persisted into a
 * capability record and then used to size a prompt, so a nonsense number must be
 * rejected rather than stored: a window of 10 would trim every conversation to
 * nothing, and one of 10^12 would defeat the budget it is supposed to inform.
 */
const MIN_CREDIBLE_CONTEXT_TOKENS = 1_024
const MAX_CREDIBLE_CONTEXT_TOKENS = 16_000_000

/**
 * Read one positive integer token count out of a listing entry.
 *
 * Accepts a numeric string as well as a number: several relays publish these
 * fields as strings, and rejecting those would silently lose the window on
 * exactly the aggregator-shaped listings that bother to publish it.
 */
function extractTokenCount(
	entry: Record<string, unknown>,
	fields: readonly string[],
): number | undefined {
	for (const field of fields) {
		const raw = entry[field]
		const value = typeof raw === "string" ? Number(raw.trim()) : raw
		if (typeof value !== "number" || !Number.isFinite(value)) continue
		const tokens = Math.floor(value)
		if (tokens < MIN_CREDIBLE_CONTEXT_TOKENS || tokens > MAX_CREDIBLE_CONTEXT_TOKENS) continue
		return tokens
	}
	return undefined
}

/**
 * Published limits for one listing entry, or undefined when it declares none.
 *
 * `top_provider` is consulted as a fallback for the window because
 * OpenRouter-shaped listings put the authoritative number there when the
 * top-level field is absent or describes the family rather than the route.
 */
function extractModelLimits(entry: unknown): ModelLimits | undefined {
	if (!entry || typeof entry !== "object") return undefined
	const record = entry as Record<string, unknown>
	const nested = record.top_provider && typeof record.top_provider === "object"
		? record.top_provider as Record<string, unknown>
		: undefined
	const contextTokens = extractTokenCount(record, CONTEXT_TOKEN_FIELDS) ??
		(nested ? extractTokenCount(nested, CONTEXT_TOKEN_FIELDS) : undefined)
	const maxOutputTokens = extractTokenCount(record, OUTPUT_TOKEN_FIELDS) ??
		(nested ? extractTokenCount(nested, OUTPUT_TOKEN_FIELDS) : undefined)
	if (contextTokens === undefined && maxOutputTokens === undefined) return undefined
	const limits: ModelLimits = {}
	if (contextTokens !== undefined) limits.contextTokens = contextTokens
	if (maxOutputTokens !== undefined) limits.maxOutputTokens = maxOutputTokens
	return limits
}

/**
 * Parse a models listing into ids plus whatever per-model data the upstream
 * volunteered — declared modalities and published limits.
 *
 * Both maps are keyed by the ids that actually survived normalization, so no part
 * of the snapshot can disagree with another about which models exist.
 */
function extractModelListing(data: unknown): {
	models?: string[]
	modelModalities?: Record<string, ModelModality>
	modelLimits?: Record<string, ModelLimits>
} {
	const obj = data as { data?: unknown; models?: unknown } | null
	const arr = (obj?.data ?? obj?.models ?? data) as unknown
	// No recognized wrapper held an array. `models` stays undefined, which the
	// caller reads as "could not be read" — distinct from the empty array below.
	if (!Array.isArray(arr)) return {}
	const ids = normalizeModelIds(arr
		.map((m) => (typeof m === "string" ? m : (m as { id?: unknown })?.id)))
	// An array that yielded no usable ids IS an answer: the upstream listed nothing,
	// or listed only entries this gateway rejected. Returned as an empty array rather
	// than undefined so it is not mistaken for an unreadable listing — a channel that
	// stopped serving its models must stop advertising them, and conflating the two
	// would keep a stale listing alive forever.
	if (ids.length === 0) return { models: [] }
	const known = new Set(ids)
	const modalities: Record<string, ModelModality> = {}
	const limits: Record<string, ModelLimits> = {}
	for (const entry of arr) {
		const id = normalizeModelId(typeof entry === "string" ? entry : (entry as { id?: unknown })?.id)
		// An id dropped by normalization, or one past the per-channel cap, has no
		// place in `models`, so carrying modality data for it would describe a
		// model this snapshot does not claim to serve.
		if (!id || !known.has(id)) continue
		if (!modalities[id]) {
			const modality = extractModelModality(entry)
			if (modality) modalities[id] = modality
		}
		if (!limits[id]) {
			const limit = extractModelLimits(entry)
			if (limit) limits[id] = limit
		}
	}
	const modelModalities = Object.keys(modalities).length > 0 ? modalities : undefined
	const modelLimits = Object.keys(limits).length > 0 ? limits : undefined
	return { models: ids, modelModalities, modelLimits }
}

/** Outcome of a models-listing probe. */
interface ModelsProbe {
	exists: boolean
	authorized: boolean
	models?: string[]
	modelModalities?: Record<string, ModelModality>
	modelLimits?: Record<string, ModelLimits>
	/**
	 * The listing could not be read, as opposed to being read and found empty.
	 *
	 * `models: undefined` alone conflates the two, and the difference decides
	 * whether the previous listing may be carried forward: a channel whose
	 * `/models` blipped still serves every model it served a minute ago, while one
	 * that genuinely stopped listing a model should stop advertising it.
	 */
	unreadable?: boolean
}

/** GET a models listing. Returns existence + parsed ids when reachable. */
async function fetchModels(
	url: string,
	headers: HeadersInit,
	signal?: AbortSignal,
): Promise<ModelsProbe> {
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
			return { exists: true, authorized: false, unreadable: true }
		}
		if (!res.ok) {
			await drain(res)
			// endpoint exists but auth/other error
			return { exists: true, authorized: true, unreadable: true }
		}
		const bytes = await readResponseBody(
			res,
			MAX_COMPACT_RESPONSE_BYTES,
			PROBE_TIMEOUT_MS,
			signal,
		)
		const data = JSON.parse(new TextDecoder().decode(bytes))
		const listing = extractModelListing(data)
		return {
			exists: true,
			authorized: true,
			...listing,
			// A 200 whose shape yielded no ids is not an empty catalogue: every known
			// wrapper is tried, so reaching here means the upstream used one that is
			// not, and its models are still there. Read as "empty" it would blank the
			// channel on every sweep, with a save-time rejection that says the route
			// is missing when the route answered fine.
			...(listing.models === undefined ? { unreadable: true } : {}),
		}
	} catch {
		// A network failure, a timeout, a body over the size cap, or unparseable
		// JSON. None of them are evidence about which models the channel serves.
		return { exists: false, authorized: false, unreadable: true }
	}
}

/**
 * Does a GET-able route exist?
 *
 * For endpoints with a read-only form, where an empty POST would either write
 * something or be rejected for its body rather than for the route. Only existence
 * is wanted, so any answer that is not a 404 and not a transport failure counts:
 * a 401 proves the route is there and the credential is not, which is a different
 * problem from the route being absent.
 */
async function classifyGet(
	url: string,
	headers: HeadersInit,
	signal?: AbortSignal,
): Promise<Existence> {
	try {
		const res = await fetchWithTimeout(
			url,
			{ method: "GET", headers, redirect: "error", signal },
			PROBE_TIMEOUT_MS,
		)
		await drain(res)
		if (res.status === 404 || res.status === 405) return "missing"
		if (res.status === 401 || res.status === 403) return "unauthorized"
		if (res.status >= 500) return "unavailable"
		return "exists"
	} catch {
		return "error"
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
	const filesTarget = target("files")
	const [models, files, deploymentResults] = await Promise.all([
		configuredModels
			// A configured deployment list is an operator assertion of which models
			// exist, not a listing the upstream described, so it carries no modality
			// data and every one of its models stays modality-unknown.
			? Promise.resolve<ModelsProbe>({
				exists: false,
				authorized: true,
				models: configuredModels,
			})
			: (() => {
				const modelsTarget = target("models")
				return fetchModels(modelsTarget.url, modelsTarget.headers, signal)
			})(),
		// Probed with a GET of the listing rather than a POST of an upload: it is the
		// only shape that answers "does this route exist" without writing anything
		// upstream. Every other endpoint here is probed with an empty POST because
		// there is no read-only form of a completion, but a file upload has one, and a
		// probe that left a stray file behind on every sweep would be its own problem.
		classifyGet(filesTarget.url, filesTarget.headers, signal),
		mapWithConcurrency<string | undefined, DeploymentProbe>(
			deployments,
			MAX_CONCURRENT_DEPLOYMENT_PROBES,
			async (requestedModel) => {
				if (signal.aborted) {
					return {
						chat: "error" as Existence,
						completions: "error" as Existence,
						responses: "error" as Existence,
						embeddings: "error" as Existence,
						images: "error" as Existence,
						imageEdits: "error" as Existence,
						messages: [] as string[],
						aborted: true,
					}
				}
				const chatTarget = target("chat/completions", requestedModel)
				const completionsTarget = target("completions", requestedModel)
				const responsesTarget = target("responses", requestedModel)
				const embeddingsTarget = target("embeddings", requestedModel)
				const imagesTarget = target("images/generations", requestedModel)
				// Probed separately: a relay that generates images very often does not
				// edit them, and treating one as evidence for the other made the
				// gateway offer editing it could not perform.
				const imageEditsTarget = target("images/edits", requestedModel)
				const probeOpts = { azure, signal, secret: channel.apiKey }
				const [chat, completions, responses, embeddings, images, imageEdits] = await Promise.all([
					classifyPost(chatTarget.url, chatTarget.headers, { ...probeOpts, endpoint: "chat" }),
					classifyPost(completionsTarget.url, completionsTarget.headers, {
						...probeOpts,
						endpoint: "completions",
					}),
					classifyPost(responsesTarget.url, responsesTarget.headers, {
						...probeOpts,
						endpoint: "responses",
					}),
					classifyPost(embeddingsTarget.url, embeddingsTarget.headers, {
						...probeOpts,
						endpoint: "embeddings",
					}),
					classifyPost(imagesTarget.url, imagesTarget.headers, {
						...probeOpts,
						endpoint: "images",
					}),
					classifyPost(imageEditsTarget.url, imageEditsTarget.headers, {
						...probeOpts,
						endpoint: "imageEdits",
					}),
				])
				return {
					chat: chat.existence,
					completions: completions.existence,
					responses: responses.existence,
					embeddings: embeddings.existence,
					images: images.existence,
					imageEdits: imageEdits.existence,
					modelRejected: {
						chat: chat.modelRejected,
						completions: completions.modelRejected,
						responses: responses.modelRejected,
					},
					messages: [chat, completions, responses, embeddings, images, imageEdits]
						.map((result) => result.message)
						.filter((message): message is string => message !== undefined),
				}
			},
		),
	])
	const endpointState = (name: EndpointName): Existence[] =>
		deploymentResults.map((result) => result[name])
	// Azure deployments are partitioned by model: a gpt-4 deployment serves
	// chat/completions while an embedding deployment 404s chat yet serves
	// embeddings. Aggregate endpoint existence as a UNION across deployments —
	// an endpoint exists once ANY deployment confirms it, so heterogeneous
	// deployments never veto one another. A transient/unknown result on one
	// deployment cannot mask existence proven on another; only a truly absent
	// endpoint (no deployment ever confirmed it) stays false. Non-Azure channels
	// probe a single implicit deployment, so this collapses to the old behavior.
	const supportedAnywhere = (name: EndpointName): boolean =>
		endpointState(name).some((result) => result === "exists")
	// Is the verdict one that naming a model could actually overturn?
	//
	// `unavailable` is the ambiguous one: the upstream answered, was understood as
	// neither confirming nor denying the route, and a body-shaped complaint is
	// exactly what a model-dispatching relay produces for a model-less probe.
	// Everything else is settled evidence that a second request cannot move —
	// `missing` is a statement about the route, `unauthorized` and `exhausted` are
	// statements about the credential, and `error` means nothing answered at all,
	// so retrying it only spends another probe timeout.
	//
	const worthNaming = (name: EndpointName): boolean =>
		!supportedAnywhere(name) && endpointState(name).some((result) => result === "unavailable")
	// A model-less probe is ambiguous on any relay that dispatches by model: it
	// answers the missing `model` field before it ever looks at the route, so the
	// reply describes the body rather than the endpoint. One answered `{}` with "no
	// available channel for model dall-e" — a statement about a substituted default
	// — and another with "unknown provider for model". Naming a model the listing
	// actually advertises turns the reply into a complaint about the absent
	// prompt/messages instead, which does identify the endpoint. Still no prompt and
	// no messages, so there is nothing to generate and nothing to bill; only
	// attempted when the cheap probe already failed.
	//
	// `chat` is retried for the same reason the image endpoints are, and it is the
	// one that costs an outage when it goes wrong: an endpoint map with
	// `chat: false` makes `resolveRoute` refuse every conversation the channel's
	// models are asked for, and the request is rejected before any upstream is
	// contacted — a 503 in a millisecond, with nothing tried and nothing excluded,
	// which reads as "this model does not exist here" rather than as a probe
	// verdict. A relay serving grok models sat in exactly that state: images were
	// rescued by the retry below while chat was left unconfirmed beside them, from
	// the same pair of upstream complaints.
	//
	// `completions`, `responses` and `embeddings` are deliberately not retried.
	// Absent is their ordinary state on a chat relay, so a retry each would spend
	// three extra requests per sweep, forever, on questions whose answer is already
	// "no" — and none of the three has to be right for a conversation to route.
	const listed = models.models ?? []
	const imageProbeModel = listed.find(modelIdLooksLikeImageGenerator)
	// Naming one model is not enough when the id gives nothing away. The hints are
	// a heuristic over vendor naming and they do miss: a relay serving grok listed
	// `grok-imagine-image`, which is a generator, but `imagine` is not `imagen` so
	// it read as an ordinary chat candidate and spent the single chat retry being
	// told it "is only supported on /v1/images/generations". The upstream named the
	// problem precisely, and the answer is to believe it and try the next model
	// rather than to keep widening a list of substrings until this vendor fits.
	//
	// Bounded, and only advanced on that specific evidence: a rejection about the
	// route, the credential, or the body stops the walk immediately, so an endpoint
	// that is genuinely absent still costs exactly one extra request.
	const chatProbeModels = [
		...listed.filter((model) => !modelIdLooksLikeImageGenerator(model)),
		// Tried last rather than excluded. On a channel whose every listed id looks
		// like a generator, one of them is still the only way to name a model at all,
		// and a relay that dispatches by model cannot answer without one.
		...listed.filter(modelIdLooksLikeImageGenerator),
	].slice(0, MAX_NAMED_PROBE_MODELS)
	const retries: Array<{ name: EndpointName; endpointPath: string; probeModels: string[] }> = []
	if (imageProbeModel) {
		if (worthNaming("images")) {
			retries.push({
				name: "images",
				endpointPath: "images/generations",
				probeModels: [imageProbeModel],
			})
		}
		if (worthNaming("imageEdits")) {
			retries.push({
				name: "imageEdits",
				endpointPath: "images/edits",
				probeModels: [imageProbeModel],
			})
		}
	}
	if (chatProbeModels.length > 0 && worthNaming("chat")) {
		retries.push({ name: "chat", endpointPath: "chat/completions", probeModels: chatProbeModels })
	}
	for (const { name, endpointPath, probeModels } of retries) {
		for (const probeModel of probeModels) {
			if (signal.aborted) break
			const retryTarget = target(endpointPath, probeModel)
			const retry = await classifyPost(retryTarget.url, retryTarget.headers, {
				azure,
				signal,
				endpoint: name,
				body: JSON.stringify({ model: probeModel }),
				secret: channel.apiKey,
			})
			if (retry.message) {
				for (const result of deploymentResults) {
					if (!result.messages.includes(retry.message)) result.messages.push(retry.message)
				}
			}
			if (retry.existence === "exists") {
				for (const result of deploymentResults) result[name] = "exists"
				break
			}
			// Anything other than "wrong model" is a verdict about something the next
			// candidate shares, so walking on would ask the same question again.
			if (!retry.modelRejected) break
		}
	}
	const endpoints: EndpointSupport = {
		models: models.exists,
		chat: supportedAnywhere("chat"),
		completions: supportedAnywhere("completions"),
		responses: supportedAnywhere("responses"),
		embeddings: supportedAnywhere("embeddings"),
		images: supportedAnywhere("images"),
		imageEdits: supportedAnywhere("imageEdits"),
		// Not part of `reachable` below: a channel with no Files API serves
		// conversations perfectly well, it just has to inline its images.
		files: files === "exists",
	}
	const reachable = (
		["chat", "completions", "responses", "embeddings", "images", "imageEdits"] as const
	)
		.some(supportedAnywhere)
	const inference = deploymentResults.flatMap((result) =>
		[
			result.chat,
			result.completions,
			result.responses,
			result.embeddings,
			result.images,
			result.imageEdits,
		] as Existence[]
	)
	const upstreamMessages: string[] = [
		...new Set(deploymentResults.flatMap((result) => result.messages)),
	]
	// A reachable channel discards `error`, so an endpoint that failed on its own
	// leaves no record anywhere: the capability row shows a bare `false` and the
	// operator cannot tell a retired route from a spent quota or a rejected model.
	// The endpoint booleans alone were not enough to act on.
	//
	// Only a verdict worth investigating qualifies. `missing` is the ordinary
	// answer from an upstream that simply does not offer an endpoint, and treating
	// every absence as noteworthy logged a line for each healthy chat-only relay
	// on every sweep.
	const unexplained = inference.some((state) =>
		state === "unavailable" || state === "error" || state === "exhausted"
	)
	if (reachable && unexplained && upstreamMessages.length > 0) {
		log.info("some upstream endpoints were not confirmed", {
			channelId: channel.id,
			endpoints,
			upstream: upstreamMessages,
		})
	}
	const failure = reachable ? undefined : unreachableReason(inference, upstreamMessages)
	return {
		reachable,
		endpoints,
		models: models.models,
		modelModalities: models.modelModalities,
		modelLimits: models.modelLimits,
		modelsUnreadable: models.unreadable,
		error: failure?.message,
		errorCode: failure?.code,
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
		// Anthropic's listing is paginated and defaults to 20 items, so the bare GET
		// read one page and silently lost models 21+: on an Anthropic-only channel
		// they never entered the catalogue and stayed permanently unroutable, with no
		// re-probe that could ever find them. 1000 is the documented maximum, and one
		// page of it covers any listing this gateway would accept — `normalizeModelIds`
		// caps a channel at MAX_MODELS_PER_CHANNEL anyway.
		//
		// A `limit` an upstream does not understand is a stray query parameter, which
		// OpenAI-shaped relays serving this path ignore.
		search: "limit=1000",
		headers: initialHeaders,
	})
	const [messages, models] = await Promise.all([
		classifyPost(messagesTarget.url, messagesTarget.headers, {
			signal,
			endpoint: "messages",
			secret: channel.apiKey,
		}),
		fetchModels(modelsTarget.url, modelsTarget.headers, signal),
	])
	const endpoints: EndpointSupport = {
		messages: messages.existence === "exists",
		models: models.exists,
	}
	const reachable = messages.existence === "exists"
	const failure = reachable ? undefined : unreachableReason(
		[messages.existence],
		messages.message ? [messages.message] : [],
	)
	return {
		reachable,
		endpoints,
		models: models.models,
		modelModalities: models.modelModalities,
		modelLimits: models.modelLimits,
		modelsUnreadable: models.unreadable,
		error: failure?.message,
		errorCode: failure?.code,
	}
}

/**
 * Keep the previous model listing when this sweep could not read one.
 *
 * A listing that could not be read is not an empty listing, and the difference
 * is an outage: `fetchModels` collapsed a network blip, a 429, an oversized body
 * and unparseable JSON alike into no models, `probe.ts` wrote that snapshot
 * unconditionally, and `effectiveModels` then returned nothing — so a channel
 * whose inference endpoints had just probed healthy served no model at all until
 * the next successful sweep, up to a full probe interval later. Every request in
 * that window was refused before an upstream was contacted.
 *
 * Only `models` and its per-model sidecars are inherited, and only when this
 * sweep has none. Endpoint verdicts and reachability are always this sweep's,
 * because a stale `true` there would route traffic to an endpoint that has since
 * gone.
 */
function carryForwardModels(
	caps: ChannelCapabilities,
	previous: ChannelCapabilities | undefined,
): void {
	if (!previous) return
	for (const protocol of ["openai", "anthropic"] as const) {
		const current = caps[protocol]
		const before = previous[protocol]
		if (!current || !before?.models?.length) continue
		// `unreadable` is the whole test, deliberately without a length check on the
		// current listing: a readable `[]` is an answer — the channel stopped serving
		// those models — and inheriting over it would advertise them forever.
		if (!current.modelsUnreadable) continue
		current.models = before.models
		// Carried together: the modalities are keyed by the ids being restored, and
		// dropping them would silently turn "declared image-only" into "unknown" and
		// re-admit a generator to the chat catalogue.
		if (before.modelModalities) current.modelModalities = before.modelModalities
		// Same reasoning for limits: losing a published window would silently fall the
		// chat path back to a guessed default for a model whose real one was known.
		if (before.modelLimits) current.modelLimits = before.modelLimits
		log.info("kept the previous model listing: this sweep could not read one", {
			protocol,
			models: before.models.length,
		})
	}
}

function failedProbe(err: unknown): ProbedProtocol {
	// A probe that never completed says nothing about the model listing either, so
	// the previous one is still the best available answer.
	//
	// `probe_incomplete` rather than an upstream verdict: nothing here observed the
	// upstream refusing anything. Reporting this as unreachable-by-the-upstream
	// sent operators to check a credential when the real cause was a probe budget
	// too tight for a slow origin.
	return {
		reachable: false,
		endpoints: {},
		modelsUnreadable: true,
		error: String(err),
		errorCode: "probe_incomplete",
	}
}

function mergeModels(existing: string[] | undefined, discovered: string[]): string[] {
	return [...new Set([...(existing ?? []), ...discovered])]
}

/**
 * Record whether the configured custom catalogue answered, so a rejected save can
 * name it.
 *
 * A plugin catalogue failure is intentionally non-fatal for routing, which is
 * exactly what made it invisible: the channel kept whatever `/v1/models` gave
 * (often nothing), validation said "无法枚举", and the mistyped `models_url` or
 * the panel answering 403 was never mentioned. Only the fact and the registry's
 * already-redacted reason are stored — the raw upstream body never reaches here,
 * because a panel token in it would then be handed to the admin API.
 *
 * Written for every channel that configured the hook, success included: an
 * operator debugging a model list needs to distinguish "the catalogue was read
 * and had nothing new" from "the catalogue was never read".
 */
function recordModelDiscovery(
	channel: Channel,
	caps: ChannelCapabilities,
	result: ModelDiscoveryResult,
): void {
	const pluginId = channel.pluginId
	if (!pluginId || !getPlugin(pluginId)?.discoverModels) return
	const ok = !result.error && result.models !== null
	caps.modelDiscovery = { pluginId, ok, error: result.error }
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
		// Cleared together with `error`: a stale code left behind on a protocol the
		// hook just declared healthy would have the UI explain a failure that is no
		// longer recorded anywhere else.
		current.errorCode = result.healthy ? undefined : "plugin_unhealthy"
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
	let pluginModelsResult: Awaited<ReturnType<typeof discoverChannelModels>> = { models: null }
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
	if (pluginModelsSettled) {
		recordModelDiscovery(channel, caps, pluginModelsResult)
		mergePluginModels(channel, caps, pluginModelsResult.models)
	}
	if (pluginHealthSettled) mergePluginHealth(channel, caps, pluginHealthResult)
	carryForwardModels(caps, options.previous)
	log.info("probed channel capabilities", {
		channelId: channel.id,
		openai: caps.openai?.endpoints,
		anthropic: caps.anthropic?.endpoints,
		pluginHealth: caps.pluginHealth?.healthy,
	})
	return caps
}

/**
 * Explain why no inference endpoint could be confirmed.
 *
 * The reason has to reflect what actually happened to most endpoints, not
 * whichever verdict is checked first. A source whose endpoints answer 200 with a
 * status envelope while one of them reports an exhausted quota was previously
 * reported as "authentication rejected", sending the operator to check a
 * credential that was never the problem — and a channel rejected at save time
 * serves no request that would log the truth later.
 *
 * Returns the code alongside the prose so both come from this one ranking. Two
 * independent classifications of the same tally would drift, and the drift would
 * show up as a UI hint contradicting the message printed next to it.
 */
function unreachableReason(
	inference: readonly Existence[],
	upstreamMessages: readonly string[],
): { code: ProbeFailureCode; message: string } {
	const tally = (kind: Existence) => inference.filter((result) => result === kind).length
	const exhausted = tally("exhausted")
	const unauthorized = tally("unauthorized")
	const unavailable = tally("unavailable")
	const errored = tally("error")
	// Rank by how many endpoints each verdict actually explains. A source whose
	// endpoints answer 200 with a status envelope while one reports a spent quota
	// is misconfigured, not throttled, and naming the minority reason sends the
	// operator to fix the wrong thing.
	let code: ProbeFailureCode
	let reason: string
	if (exhausted > 0 && exhausted >= unavailable + errored && exhausted >= unauthorized) {
		code = "quota_exhausted"
		reason = "upstream quota is exhausted for now"
	} else if (unauthorized > 0 && unauthorized >= unavailable + errored) {
		// Covers a rejected credential AND an origin that refuses probe-shaped
		// requests, because 403 lands on `unauthorized` too. Deliberately not used
		// to gate the manual override in `save.ts`: see `ProbeFailureCode`.
		code = "auth_rejected"
		reason = "upstream authentication rejected"
	} else if (unavailable > 0) {
		// The common shape behind this: HTTP 200 carrying a status envelope instead
		// of a completion, which is what a retired or unrouted endpoint returns.
		code = "no_usable_completion"
		reason = "upstream endpoints did not answer with a usable completion"
	} else if (errored > 0) {
		code = "endpoints_unreachable"
		reason = "upstream inference endpoints could not be reached"
	} else {
		code = "endpoints_unreachable"
		reason = "upstream inference endpoints are unavailable"
	}
	// The upstream's own words are the part an operator can act on.
	const message = upstreamMessages.length > 0
		? `${reason}: ${upstreamMessages.join(" | ")}`
		: reason
	return { code, message }
}

/** Endpoints an OpenAI-compatible deployment probe classifies. */
type EndpointName = "chat" | "completions" | "responses" | "embeddings" | "images" | "imageEdits"

/**
 * One deployment's probe verdicts, plus whatever the upstream said about them.
 * The messages travel with the verdicts because a channel rejected at save time
 * never serves a request that would log them anywhere else.
 */
interface DeploymentProbe extends Record<EndpointName, Existence> {
	messages: string[]
	aborted?: boolean
	/**
	 * Endpoints whose rejection complained about the model rather than the route,
	 * so a retry naming a different model can still establish existence.
	 */
	modelRejected?: Partial<Record<EndpointName, boolean>>
}
