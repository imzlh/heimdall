import type { ResolvedRoute } from "../types/channel.ts"
import type { Usage } from "../types/stats.ts"
import type { InboundRequest } from "./request.ts"
import type { AttemptOutcome } from "./attempt.ts"
import { ENDPOINT_PROTOCOL, type EndpointKind } from "../types/protocol.ts"
import {
	DEFAULT_RATE_LIMIT_WAIT_MS,
	HEALTH_UPDATE_TIMEOUT_MS,
	MAX_NONSTREAM_RESPONSE_BYTES,
	MAX_RATE_LIMIT_WAIT_MS,
	MAX_TOTAL_ATTEMPTS,
	MAX_UPSTREAM_ATTEMPTS,
	NONSTREAM_RESPONSE_TIMEOUT_MS,
	ROUTE_SELECTION_TIMEOUT_MS,
} from "../config/constants.ts"
import { getConverter } from "../core/convert/index.ts"
import { getStreamConverter } from "../core/convert/stream.ts"
import { convertStream } from "../streaming/convert.ts"
import { type RelayEndReason, relayFramedWithUsage } from "../streaming/pump.ts"
import { providerErrorFromSseEvent } from "../streaming/sse.ts"
import { extractUsageFromPayload } from "../streaming/usage.ts"
import { recordFailure, recordSuccess } from "../router/health.ts"
import { selectCandidatesDetailed, type SelectionExclusion } from "../router/selector.ts"
import { rememberAffineChannel } from "../router/affinity.ts"
import { isReplaySafe } from "./attempt.ts"
import { defaultSourceExecutor } from "../plugins/source/index.ts"
import {
	type AttemptMiddleware,
	MiddlewareBindingError,
	MiddlewareHookError,
	resolveChannelMiddleware,
	withAttemptMiddleware,
} from "../plugins/middleware/index.ts"
import { boundText, log, redactText } from "../util/log.ts"
import { BodyTooLargeError, readResponseBody } from "../util/http.ts"

/**
 * Inference forwarding orchestrator.
 *
 * Responsibilities kept here (and ONLY here): candidate iteration with the
 * global attempt budget, health transitions on each outcome, and assembling the
 * client response (delegating conversion + streaming to their own modules). The
 * actual HTTP exchange lives in `attempt.ts`; this is deliberately not the
 * legacy 300-line god function.
 */

export interface ForwardOutcome {
	channelId: string
	channelName: string
	requestedModel: string
	/**
	 * The wire protocol actually spoken to the upstream, or undefined when no
	 * channel was ever selected (missing model, selection failure, cancellation
	 * before routing). Reporting a concrete protocol on those paths puts a
	 * `PROXY:openai` marker on requests that never left the gateway, which
	 * misdirects incident triage toward an upstream that was never contacted.
	 */
	upstreamProtocol?: "openai" | "anthropic"
	stream: boolean
	status: number
	/**
	 * Terminal classification for observability:
	 * - success: upstream completed OK
	 * - upstream_error: stream/body failure after a channel was selected
	 * - client_error: non-retryable upstream 4xx (channel known)
	 * - client_cancel: client aborted a stream
	 * - no_upstream: gateway could not select/serve any channel
	 */
	terminal: "success" | "upstream_error" | "client_error" | "client_cancel" | "no_upstream"
	usage?: Usage
}

export interface ForwardHooks {
	/** Invoked once the result is known (non-stream: immediately; stream: on completion). */
	onResult?: (outcome: ForwardOutcome) => void | Promise<void>
}

export interface ForwardOptions {
	signal?: AbortSignal
	/** Source seam used by Phase 3; defaults to the behavior-preserving legacy HTTP executor. */
	executor?: import("../plugins/source/index.ts").SourceExecutor
	middleware?: readonly AttemptMiddleware[]
}

class RouteSelectionTimeoutError extends Error {
	constructor(timeoutMs: number) {
		super(`upstream selection timed out after ${timeoutMs}ms`)
		this.name = "RouteSelectionTimeoutError"
	}
}

/**
 * Bound the control-plane snapshot read used by the hot routing path. Deno KV
 * has no per-operation AbortSignal, so the losing read may still settle later,
 * but it can no longer hold an inference request open indefinitely.
 */
export async function withRouteSelectionDeadline<T>(
	select: () => Promise<T>,
	timeoutMs = ROUTE_SELECTION_TIMEOUT_MS,
	signal?: AbortSignal,
): Promise<T> {
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		throw new RangeError("route selection timeout must be positive")
	}
	if (signal?.aborted) {
		throw signal.reason ?? new DOMException("Aborted", "AbortError")
	}

	let timer: ReturnType<typeof setTimeout> | undefined
	let abort: (() => void) | undefined
	try {
		const blockers: Promise<never>[] = [
			new Promise((_, reject) => {
				timer = setTimeout(
					() => reject(new RouteSelectionTimeoutError(timeoutMs)),
					timeoutMs,
				)
			}),
		]
		if (signal) {
			blockers.push(
				new Promise((_, reject) => {
					abort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"))
					signal.addEventListener("abort", abort, { once: true })
				}),
			)
		}
		return await Promise.race([Promise.resolve().then(select), ...blockers])
	} finally {
		if (timer) clearTimeout(timer)
		if (abort) signal?.removeEventListener("abort", abort)
	}
}

function jsonResponse(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: {
			"content-type": "application/json",
			"x-content-type-options": "nosniff",
		},
	})
}

const MAX_PROVIDER_MESSAGE_CHARS = 2_048

/**
 * Advisory backoff for a gateway-side 503 (no candidate, or the control plane
 * did not answer in time). The 429 aggregate path already forwards a provider
 * `Retry-After`; without an equivalent hint here, well-behaved clients retry
 * instantly and turn a brief control-plane blip into a self-inflicted stampede.
 * Kept small: these conditions usually clear in well under a second.
 */
const UNAVAILABLE_RETRY_AFTER_MS = 1_000

function safeProviderMessage(message: string, secret: string, fallback: string): string {
	const redacted = secret.length > 0 ? message.replaceAll(secret, "[REDACTED]") : message
	return redacted.trim().slice(0, MAX_PROVIDER_MESSAGE_CHARS) || fallback
}

/**
 * Classify a gateway-generated failure using the vocabulary each protocol's SDK
 * understands.
 *
 * Both SDK families branch on `error.type` to decide whether a failure is worth
 * retrying: a `rate_limit_error` or `overloaded_error` triggers their built-in
 * backoff, while an `invalid_request_error` correctly ends the attempt. Labelling
 * an exhausted pool as a generic error defeats that logic and turns a recoverable
 * blip into a surfaced failure.
 */
function gatewayErrorType(status: number, protocol: "openai" | "anthropic"): string {
	if (status === 429) return "rate_limit_error"
	if (status === 503) return protocol === "anthropic" ? "overloaded_error" : "service_unavailable"
	if (status === 408) return "timeout_error"
	// A cancelled request has no counterpart in either published vocabulary; the
	// caller has already gone away, so the value only ever reaches a log.
	if (status === 499) return "request_canceled"
	if (status >= 400 && status < 500) return "invalid_request_error"
	return protocol === "anthropic" ? "api_error" : "upstream_error"
}

/**
 * The sentence to show when routing refused every channel before contacting any.
 *
 * This is the one 503 with no upstream message behind it, so whatever this
 * returns is all the client gets. Each reason sends the reader somewhere
 * different — the probe, the model list, the base URL, the enable switch — and
 * "no available upstream" sends them nowhere.
 *
 * When channels disagree the most actionable reason wins, ordered by how close
 * that channel came to serving the request: one that serves the model and only
 * lacks the endpoint is a better lead than one that was never configured.
 * Returns undefined when there is nothing to explain (no channels at all), where
 * the generic message is the honest one.
 */
function refusalMessage(exclusions: readonly SelectionExclusion[]): string | undefined {
	const reasons = new Set(exclusions.map((row) => row.status))
	if (reasons.has("no_endpoint")) {
		return "matching upstreams serve this model but expose no endpoint that can carry this request"
	}
	if (reasons.has("unreachable")) {
		return "matching upstreams are configured but the last capability probe could not reach them"
	}
	if (reasons.has("model_not_served")) return "no upstream serves this model"
	if (reasons.has("unconfigured")) {
		return "no upstream is configured for the protocol this request needs"
	}
	if (reasons.has("disabled")) return "every upstream that serves this model is disabled"
	return undefined
}

/**
 * Build the protocol-correct error envelope for a failure the gateway itself
 * generated (no upstream body to relay).
 *
 * Every OpenAI SDK reads `err.error.message` and every Anthropic SDK expects a
 * top-level `{"type":"error"}` wrapper. A bare `{"error":"…"}` string parses as
 * neither, so clients surface `undefined` instead of the reason their request
 * failed — the diagnostic text is present on the wire but unreachable through
 * the library every caller actually uses.
 *
 * `extra` carries operator-facing diagnostics (which model, which channels were
 * tried) as siblings of `error`, where SDKs ignore them but a human reading the
 * raw body still sees them.
 */
function gatewayErrorBody(
	inbound: Pick<InboundRequest, "endpoint">,
	status: number,
	message: string,
	extra?: Record<string, unknown>,
): Record<string, unknown> {
	const protocol = ENDPOINT_PROTOCOL[inbound.endpoint] === "anthropic" ? "anthropic" : "openai"
	const error = { message, type: gatewayErrorType(status, protocol) }
	return protocol === "anthropic" ? { type: "error", error, ...extra } : { error, ...extra }
}

/** Gateway-generated failure as a complete JSON response. */
function gatewayErrorResponse(
	inbound: Pick<InboundRequest, "endpoint">,
	status: number,
	message: string,
	extra?: Record<string, unknown>,
): Response {
	return jsonResponse(status, gatewayErrorBody(inbound, status, message, extra))
}

function providerEnvelopeResponse(
	inbound: InboundRequest,
	status: number,
	message: string,
): Response {
	return gatewayErrorResponse(inbound, status, message)
}

function unavailableResponse(
	status: 429 | 503,
	body: unknown,
	retryAfterMs: number | undefined,
): Response {
	const headers = new Headers({
		"content-type": "application/json",
		"x-content-type-options": "nosniff",
	})
	if (retryAfterMs !== undefined) {
		headers.set("retry-after", String(Math.max(1, Math.ceil(retryAfterMs / 1000))))
	}
	return new Response(JSON.stringify(body), { status, headers })
}

function sseHeaders(): HeadersInit {
	return {
		"content-type": "text/event-stream; charset=utf-8",
		"cache-control": "no-cache",
		"connection": "keep-alive",
	}
}

function safeJson(text: string): unknown {
	try {
		return JSON.parse(text)
	} catch {
		return undefined
	}
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * Vendor keys that carry a failure explanation outside the standard envelope.
 *
 * OpenAI and Anthropic define `error.message` (and friends), but relays and
 * self-hosted gateways routinely answer with their own framework's shape
 * instead — one returned `{"code":0,"msg":"该接口未接入公益站独立网关…"}`.
 *
 * These are read for the operator log ONLY. A client-visible message stays
 * confined to the standard keys: those are contractually an API error message,
 * whereas an arbitrary vendor field is unbounded upstream prose that the gateway
 * would then be presenting as its own answer.
 */
const VENDOR_MESSAGE_KEYS = ["msg", "error_msg", "reason", "description"] as const

/** Bounds for untrusted upstream text copied into a log line. */
const MAX_LOGGED_UPSTREAM_CHARS = 200
const MAX_LOGGED_UPSTREAM_CODE_CHARS = 64

/**
 * Pull a provider's own explanation out of a failure body.
 *
 * `scope` selects the audience, and is the whole reason this is one function:
 * the client envelope and the operator log previously had separate extractors
 * reading overlapping-but-different key sets, so when one learned about `msg`
 * the other did not. A provider answering 400 with
 * `{"msg":"invalid api key","code":40001}` then lost that reason completely —
 * generic envelope for the client, nothing in the log, and a 4xx records no
 * health failure either, so the one detail that identified the failure existed
 * nowhere. Both audiences now walk the same list; only its extent differs.
 */
function providerMessageFromPayload(
	value: unknown,
	scope: "client" | "operator" = "client",
): string | undefined {
	if (typeof value === "string" && value.trim()) return value
	if (!isJsonObject(value)) return undefined

	const error = isJsonObject(value.error) ? value.error : undefined
	const detail = isJsonObject(value.detail) ? value.detail : undefined
	const response = isJsonObject(value.response) ? value.response : undefined
	const responseError = isJsonObject(response?.error) ? response.error : undefined
	const candidates: unknown[] = [
		error?.message,
		typeof value.error === "string" ? value.error : undefined,
		value.message,
		detail?.message,
		typeof value.detail === "string" ? value.detail : undefined,
		value.error_description,
		responseError?.message,
		typeof response?.error === "string" ? response.error : undefined,
	]
	if (scope === "operator") {
		for (const key of VENDOR_MESSAGE_KEYS) candidates.push(value[key])
	}
	for (const candidate of candidates) {
		if (typeof candidate === "string" && candidate.trim()) return candidate
	}
	return undefined
}

/**
 * The upstream's own reason, ready for a log line: redacted and length-capped.
 *
 * Both failure paths log through this, so an operator sees the same field with
 * the same bounds whether the provider rejected the request outright or wrapped
 * its refusal in an HTTP 200. The body is untrusted, so it is masked before it
 * is cut — never cut into a half-exposed credential.
 */
function loggableUpstreamReason(payload: unknown): string | undefined {
	const message = providerMessageFromPayload(payload, "operator")
	if (message === undefined) return undefined
	return boundText(redactText(message), MAX_LOGGED_UPSTREAM_CHARS)
}

/**
 * The provider's own failure code, when it sends one.
 *
 * Worth its own field: a vendor code such as `40001` identifies the failure as
 * precisely as the message text, and survives translation or truncation of the
 * prose. Always rendered as a string so the field has one type across providers
 * that send `40001` and providers that send `"40001"`, and an operator's search
 * matches either.
 */
function loggableUpstreamCode(payload: unknown): string | undefined {
	if (!isJsonObject(payload)) return undefined
	const error = isJsonObject(payload.error) ? payload.error : undefined
	for (const candidate of [payload.code, payload.error_code, error?.code]) {
		if (typeof candidate === "number" && Number.isFinite(candidate)) return String(candidate)
		if (typeof candidate === "string" && candidate.trim()) {
			return boundText(redactText(candidate), MAX_LOGGED_UPSTREAM_CODE_CHARS)
		}
	}
	return undefined
}

function isFailureCode(value: unknown): boolean {
	if (typeof value === "number") return Number.isInteger(value) && value >= 400 && value < 600
	return typeof value === "string" && /^[45]\d\d$/.test(value.trim())
}

function isNegativeProviderWrapper(data: Record<string, unknown>): boolean {
	if (data.success === false || data.ok === false || isFailureCode(data.code)) return true
	return typeof data.status === "string" &&
		["failed", "error", "cancelled", "canceled"].includes(data.status.trim().toLowerCase())
}

function expectedArrayField(endpoint: EndpointKind): string | undefined {
	switch (endpoint) {
		case "openai.chat":
		case "openai.completions":
			return "choices"
		case "openai.responses":
			return "output"
		case "openai.embeddings":
		case "openai.images":
			return "data"
		case "anthropic.messages":
			return "content"
		case "openai.models":
		case "anthropic.models":
			return undefined
	}
}

async function notifyResult(hooks: ForwardHooks, outcome: ForwardOutcome): Promise<void> {
	try {
		await hooks.onResult?.(outcome)
	} catch (err) {
		log.warn("forward result hook failed", { error: String(err) })
	}
}

const HEALTH_ACTION_CONCURRENCY = 4
/** Includes running actions, so stalled KV calls retain only bounded state. */
const MAX_PENDING_HEALTH_ACTIONS = 64
const HEALTH_DROP_LOG_INTERVAL_MS = 30_000

interface PendingHealthAction {
	action: () => Promise<unknown>
	resolve: () => void
	reject: (reason: unknown) => void
}

export interface BestEffortHealthSink {
	enqueue(action: () => Promise<unknown>): Promise<void>
	snapshot(): { active: number; queued: number; dropped: number }
}

/**
 * Run health actions behind fixed concurrency and total-pending limits. A KV
 * call that never settles permanently occupies one worker, but cannot cause
 * later requests to create an unbounded number of additional calls/promises.
 */
export function createBestEffortHealthSink(
	options: {
		concurrency?: number
		maxPending?: number
		onDrop?: (state: { active: number; queued: number; dropped: number }) => void
	} = {},
): BestEffortHealthSink {
	const requestedConcurrency = options.concurrency ?? HEALTH_ACTION_CONCURRENCY
	const requestedMaxPending = options.maxPending ?? MAX_PENDING_HEALTH_ACTIONS
	if (!Number.isSafeInteger(requestedConcurrency) || requestedConcurrency < 1) {
		throw new RangeError("health sink concurrency must be a positive integer")
	}
	if (!Number.isSafeInteger(requestedMaxPending) || requestedMaxPending < 1) {
		throw new RangeError("health sink pending limit must be a positive integer")
	}
	const concurrency = requestedConcurrency
	const maxPending = Math.max(
		concurrency,
		requestedMaxPending,
	)
	const queue: PendingHealthAction[] = []
	let active = 0
	let dropped = 0

	const snapshot = () => ({ active, queued: queue.length, dropped })
	const drain = (): void => {
		while (active < concurrency && queue.length > 0) {
			const job = queue.shift()!
			active++
			void (async () => {
				try {
					await job.action()
					job.resolve()
				} catch (err) {
					job.reject(err)
				} finally {
					active--
					drain()
				}
			})()
		}
	}

	return {
		enqueue(action) {
			if (active + queue.length >= maxPending) {
				dropped++
				try {
					options.onDrop?.(snapshot())
				} catch {
					// Observability must not make the data path fail.
				}
				return Promise.resolve()
			}
			return new Promise<void>((resolve, reject) => {
				queue.push({ action, resolve, reject })
				drain()
			})
		},
		snapshot,
	}
}

let nextHealthDropLogAt = 0
const healthActionSink = createBestEffortHealthSink({
	onDrop: (state) => {
		const now = Date.now()
		if (now < nextHealthDropLogAt) return
		nextHealthDropLogAt = now + HEALTH_DROP_LOG_INTERVAL_MS
		log.warn("upstream health update dropped because the queue is full", state)
	},
})

/**
 * Health is control-plane telemetry. A KV outage must not turn an upstream
 * response into a gateway error or stop us from trying the next channel.
 * Await the bounded sink so healthy writes normally land before returning, but
 * swallow persistence failures and leave the data-plane outcome authoritative.
 *
 * Failure transitions use this: the next candidate's selection should see the
 * penalty, so a bounded wait is worth it. Success transitions instead use
 * `fireAndForgetHealthUpdate` — nothing in the remainder of the request depends
 * on them, so they must not sit in a client's latency tail.
 */
export async function bestEffortHealthUpdate(
	action: () => Promise<unknown>,
	context: Record<string, unknown>,
	timeoutMs = HEALTH_UPDATE_TIMEOUT_MS,
): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined
	let timedOut = false
	try {
		// Attach the rejection handler before racing the deadline. The sink action
		// can reject after its caller has timed out, and must not become an unhandled
		// rejection in that case.
		const completion = healthActionSink.enqueue(action).catch((err) => {
			log.warn("upstream health update failed", { ...context, error: String(err) })
		})
		await Promise.race([
			completion,
			new Promise<void>((resolve) => {
				timer = setTimeout(() => {
					timedOut = true
					resolve()
				}, timeoutMs)
			}),
		])
		if (timedOut) {
			log.warn("upstream health update timed out", {
				...context,
				timeoutMs,
			})
		}
	} finally {
		if (timer) clearTimeout(timer)
	}
}

/**
 * Enqueue a health write without holding the response.
 *
 * `bestEffortHealthUpdate` bounds a stalled write at `HEALTH_UPDATE_TIMEOUT_MS`,
 * but that bound is still paid on the way out: when the control plane slows
 * down, EVERY successful response grows a tail of up to a second for data the
 * client never observes. "Best effort" is taken literally here — the write is
 * handed to the bounded sink and the data plane moves on. The sink keeps
 * concurrency and total pending work capped, and the rejection handler is
 * attached immediately so a KV failure cannot surface as an unhandled rejection.
 */
function fireAndForgetHealthUpdate(
	action: () => Promise<unknown>,
	context: Record<string, unknown>,
): void {
	void healthActionSink.enqueue(action).catch((err) => {
		log.warn("upstream health update failed", { ...context, error: String(err) })
	})
}

/**
 * Test-only: wait until the shared health sink is idle.
 *
 * Success-path health writes are fire-and-forget, so a test that asserts the
 * persisted state (or closes its KV) must first wait for the write to land.
 * This is a deadline-based wait, not a relaxed assertion: the health protocol
 * and granularity are still asserted exactly.
 */
export async function drainHealthSinkForTesting(timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		const { active, queued } = healthActionSink.snapshot()
		if (active === 0 && queued === 0) return
		await new Promise((resolve) => setTimeout(resolve, 5))
	}
}

/**
 * Sleep, resolving early and reporting it if the client goes away.
 *
 * Returns whether the full delay elapsed. A held request must stay cancellable:
 * waiting out a rate limit occupies a connection for seconds, and a caller that
 * hangs up in the meantime should not be kept for the remainder of it.
 */
function waitUnlessAborted(ms: number, signal?: AbortSignal): Promise<boolean> {
	if (signal?.aborted) return Promise.resolve(false)
	return new Promise<boolean>((resolve) => {
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort)
			resolve(true)
		}, ms)
		function onAbort() {
			clearTimeout(timer)
			resolve(false)
		}
		signal?.addEventListener("abort", onAbort, { once: true })
	})
}

async function clientErrorResponse(
	inbound: InboundRequest,
	route: ResolvedRoute,
	res: Response,
	signal?: AbortSignal,
): Promise<Response> {
	try {
		const body = await readResponseBody(
			res,
			MAX_NONSTREAM_RESPONSE_BYTES,
			NONSTREAM_RESPONSE_TIMEOUT_MS,
			signal,
		)
		const payload = safeJson(new TextDecoder().decode(body))
		// A 4xx is the client's fault, so it records no health failure and returns a
		// deliberately generic envelope — which leaves the provider's own reason with
		// nowhere to go. Log it: when a provider starts rejecting a whole channel
		// with `{"msg":"invalid api key","code":40001}`, that message and code are
		// the only things that identify the failure, and an operator debugging it
		// from a generic "upstream rejected the request (HTTP 400)" has nothing to
		// act on. Bounded and redacted, because this is an untrusted body.
		log.warn("upstream returned a client error", {
			channel: route.channel.id,
			endpoint: inbound.endpoint,
			status: res.status,
			upstreamMessage: loggableUpstreamReason(payload),
			upstreamCode: loggableUpstreamCode(payload),
		})
		const message = safeProviderMessage(
			providerMessageFromPayload(payload) ?? "",
			route.channel.apiKey,
			`upstream rejected the request (HTTP ${res.status})`,
		)
		return providerEnvelopeResponse(inbound, res.status, message)
	} catch (err) {
		// A caller disappearing while we are copying an upstream 4xx is still a
		// client cancellation. The caller reports the terminal outcome only after
		// this copy completes, so response status and accounting stay aligned.
		if (signal?.aborted) return gatewayErrorResponse(inbound, 499, "client cancelled request")
		log.warn("failed to read upstream client-error response", { error: String(err) })
		return providerEnvelopeResponse(inbound, 502, "invalid upstream error response")
	}
}

/**
 * A candidate answered HTTP 200 with a body that is not a completion at all.
 *
 * Held as a fallback rather than returned immediately: a retired relay that
 * replies `{"code":0,"msg":"该接口未接入…"}` to every request would otherwise fail
 * the whole request even when a healthy sibling was ranked right behind it.
 * Returned only if no other candidate serves the request.
 */
interface IncompatibleResponse {
	response: Response
	route: ResolvedRoute
	base: ForwardOutcome
}

async function buildSuccess(
	inbound: InboundRequest,
	route: ResolvedRoute,
	outcome: Extract<AttemptOutcome, { kind: "success" }>,
	hooks: ForwardHooks,
	options: ForwardOptions,
): Promise<Response | IncompatibleResponse> {
	const base: ForwardOutcome = {
		channelId: route.channel.id,
		channelName: route.channel.name,
		requestedModel: inbound.model ?? "",
		upstreamProtocol: route.upstreamProtocol,
		stream: outcome.stream,
		status: outcome.response.status,
		terminal: "success",
	}

	// Pin this conversation to the channel that just served it, so a stateful
	// upstream (ChatHub) keeps the follow-up turns on the same account. Only when
	// the caller supplied a conversation id; fire-and-forget and best-effort.
	if (inbound.conversationId) {
		void rememberAffineChannel(inbound.conversationId, route.channel.id)
	}

	if (outcome.stream) {
		if (!outcome.response.body) {
			await outcome.cleanup?.()
			await bestEffortHealthUpdate(
				() =>
					recordFailure(
						route.channel,
						{ error: "upstream returned empty stream", rateLimit: outcome.rateLimit },
						{ protocol: route.upstreamProtocol },
					),
				{ channel: route.channel.id, transition: "failure", reason: "empty_stream" },
			)
			await notifyResult(hooks, {
				...base,
				status: 502,
				terminal: "upstream_error",
			})
			return gatewayErrorResponse(inbound, 502, "upstream returned empty stream")
		}
		const callbacks = {
			onComplete: async (usage: Usage | undefined, reason: RelayEndReason) => {
				try {
					if (reason === "complete") {
						// Nothing after this depends on the write; do not delay the stream tail.
						fireAndForgetHealthUpdate(
							() =>
								recordSuccess(route.channel, {
									protocol: route.upstreamProtocol,
									rateLimit: outcome.rateLimit,
								}),
							{
								channel: route.channel.id,
								transition: "success",
								reason: "stream_complete",
							},
						)
					} else if (reason === "error") {
						await bestEffortHealthUpdate(
							() =>
								recordFailure(
									route.channel,
									{
										error: "upstream stream failed",
										rateLimit: outcome.rateLimit,
									},
									{ protocol: route.upstreamProtocol },
								),
							{
								channel: route.channel.id,
								transition: "failure",
								reason: "stream_error",
							},
						)
					}
					await notifyResult(hooks, {
						...base,
						usage,
						status: reason === "complete" ? 200 : reason === "cancel" ? 499 : 502,
						terminal: reason === "complete"
							? "success"
							: reason === "cancel"
							? "client_cancel"
							: "upstream_error",
					})
				} finally {
					await outcome.cleanup?.()
				}
			},
			onError: (err: unknown) =>
				log.warn("stream relay error", { channel: route.channel.id, error: String(err) }),
		}
		// Response frames flow from the selected upstream endpoint back to the
		// client's inbound endpoint, the reverse of request conversion.
		const streamConverter = route.requiresConversion
			? getStreamConverter(outcome.target, inbound.endpoint)
			: null
		const out = streamConverter
			? convertStream(
				outcome.response.body,
				streamConverter,
				callbacks,
				undefined,
				outcome.framing,
				options.signal,
			)
			: relayFramedWithUsage(
				outcome.response.body,
				callbacks,
				outcome.framing,
				undefined,
				options.signal,
			)
		return new Response(out, { status: 200, headers: sseHeaders() })
	}

	// Non-streaming: buffer, convert if needed, sniff usage.
	let bytes: Uint8Array
	try {
		bytes = await readResponseBody(
			outcome.response,
			MAX_NONSTREAM_RESPONSE_BYTES,
			NONSTREAM_RESPONSE_TIMEOUT_MS,
			options.signal,
		)
	} catch (err) {
		await outcome.cleanup?.()
		if (options.signal?.aborted) {
			await notifyResult(hooks, {
				...base,
				status: 499,
				terminal: "client_cancel",
			})
			return gatewayErrorResponse(inbound, 499, "client cancelled request")
		}
		await bestEffortHealthUpdate(
			() =>
				recordFailure(
					route.channel,
					{ error: String(err), rateLimit: outcome.rateLimit },
					{ protocol: route.upstreamProtocol },
				),
			{ channel: route.channel.id, transition: "failure", reason: "response_read" },
		)
		const status = err instanceof BodyTooLargeError ? 502 : 502
		await notifyResult(hooks, {
			...base,
			status,
			terminal: "upstream_error",
		})
		if (err instanceof BodyTooLargeError) {
			return gatewayErrorResponse(inbound, 502, "upstream response exceeded gateway limit")
		}
		return gatewayErrorResponse(inbound, 502, "failed to read upstream response")
	}
	// The complete response proves the provider has consumed every referenced
	// file. Delete temporary uploads before parsing the result; all return paths
	// below are then leak-free without duplicating cleanup logic.
	await outcome.cleanup?.()
	if (bytes.byteLength === 0) {
		await bestEffortHealthUpdate(
			() =>
				recordFailure(
					route.channel,
					{ error: "upstream returned an empty response", rateLimit: outcome.rateLimit },
					{ protocol: route.upstreamProtocol },
				),
			{ channel: route.channel.id, transition: "failure", reason: "empty_response" },
		)
		await notifyResult(hooks, {
			...base,
			status: 502,
			terminal: "upstream_error",
		})
		return gatewayErrorResponse(inbound, 502, "upstream returned an empty response")
	}
	const text = new TextDecoder().decode(bytes)
	const data = safeJson(text)
	const providerError = providerErrorFromSseEvent({ data: text })
	const negativeWrapper = isJsonObject(data) && isNegativeProviderWrapper(data)
	if (providerError || negativeWrapper) {
		const message = safeProviderMessage(
			providerMessageFromPayload(data) ?? providerError?.providerMessage ?? "",
			route.channel.apiKey,
			"upstream reported an error",
		)
		// The provider has already returned a complete HTTP 200 body. Do not replay
		// a potentially non-idempotent generation, but also never count an explicit
		// OpenAI/Anthropic error envelope as a successful inference.
		await bestEffortHealthUpdate(
			() =>
				recordFailure(
					route.channel,
					{ error: message, rateLimit: outcome.rateLimit },
					{ protocol: route.upstreamProtocol },
				),
			{ channel: route.channel.id, transition: "failure", reason: "error_envelope" },
		)
		await notifyResult(hooks, {
			...base,
			status: 502,
			terminal: "upstream_error",
		})
		return providerEnvelopeResponse(inbound, 502, message)
	}
	if (!isJsonObject(data)) {
		// Say what actually arrived. A body that will not parse as a JSON object is
		// the one failure the operator cannot diagnose from the message alone: an
		// HTML error page, a top-level array, and raw binary all read identically as
		// "invalid JSON". On a paid endpoint the request has already been charged by
		// the time this runs, so the body is the only evidence of what was bought.
		// Bounded and redacted, because this is an untrusted body.
		log.warn("upstream response did not parse as a JSON object", {
			channel: route.channel.id,
			endpoint: outcome.target,
			contentType: outcome.response.headers.get("content-type") ?? "(none)",
			bytes: bytes.byteLength,
			// `null` and `[…]` are valid JSON but not objects; naming the parsed shape
			// separates those from a body that is not JSON at all.
			parsed: data === undefined
				? "unparseable"
				: Array.isArray(data)
				? "array"
				: typeof data,
			// A binary body decodes to replacement characters, which say nothing. The
			// leading bytes identify it: an image relay that answers an image request
			// with the picture itself rather than a JSON envelope is indistinguishable
			// from a broken one without them.
			leadingBytes: [...bytes.subarray(0, 12)].map((byte) =>
				byte.toString(16).padStart(2, "0")
			)
				.join(" "),
			preview: boundText(redactText(text), MAX_LOGGED_UPSTREAM_CHARS),
		})
		await bestEffortHealthUpdate(
			() =>
				recordFailure(
					route.channel,
					{ error: "upstream returned invalid JSON", rateLimit: outcome.rateLimit },
					{ protocol: route.upstreamProtocol },
				),
			{ channel: route.channel.id, transition: "failure", reason: "invalid_json_response" },
		)
		await notifyResult(hooks, {
			...base,
			status: 502,
			terminal: "upstream_error",
		})
		return gatewayErrorResponse(inbound, 502, "upstream returned an invalid JSON response")
	}
	const requiredArray = expectedArrayField(outcome.target)
	if (requiredArray !== undefined && !Array.isArray(data[requiredArray])) {
		// Log what the upstream actually said. An upstream that answers HTTP 200
		// with a status envelope instead of a completion usually explains itself in
		// that body — one returned `{"code":0,"msg":"该接口未接入…"}` — and without it
		// the operator sees only "incompatible response" and has nothing to act on.
		// Bounded and redacted, because this is an untrusted body.
		const shapeReason = loggableUpstreamReason(data)
		log.warn("upstream response had no result array", {
			channel: route.channel.id,
			endpoint: outcome.target,
			expected: requiredArray,
			keys: Object.keys(data).slice(0, 12).join(","),
			upstreamMessage: shapeReason,
			upstreamCode: loggableUpstreamCode(data),
		})
		// Carry the upstream's own words onto the channel record too. The health
		// entry is what an operator reads in the admin plane, and a generic
		// "missing choices array" gives them nothing to act on when the real
		// explanation ("this endpoint has been retired") was in the body.
		const shapeError = shapeReason
			? `upstream response is missing a valid ${requiredArray} array: ${shapeReason}`
			: `upstream response is missing a valid ${requiredArray} array`
		await bestEffortHealthUpdate(
			() =>
				recordFailure(
					route.channel,
					{
						error: shapeError,
						rateLimit: outcome.rateLimit,
					},
					{ protocol: route.upstreamProtocol },
				),
			{
				channel: route.channel.id,
				transition: "failure",
				reason: "invalid_response_shape",
			},
		)
		// An upstream that answered 200 with no result array and no usage figures
		// demonstrably produced no generation, so there is nothing billed to
		// duplicate and a sibling channel is free to try. Reporting the terminal
		// outcome is deferred to the caller, which knows whether any sibling
		// actually served the request.
		if (extractUsageFromPayload(data) === undefined) {
			return {
				response: gatewayErrorResponse(
					inbound,
					502,
					"upstream returned an incompatible response",
				),
				route,
				base: { ...base, status: 502, terminal: "upstream_error" },
			}
		}
		await notifyResult(hooks, {
			...base,
			status: 502,
			terminal: "upstream_error",
		})
		return gatewayErrorResponse(inbound, 502, "upstream returned an incompatible response")
	}
	let outText = text
	if (route.requiresConversion) {
		try {
			const converter = getConverter(inbound.endpoint, outcome.target)
			if (converter) outText = JSON.stringify(converter.convertResponse(data))
		} catch (err) {
			log.warn("upstream response conversion failed", {
				channel: route.channel.id,
				error: String(err),
			})
			await bestEffortHealthUpdate(
				() =>
					recordFailure(
						route.channel,
						{
							error: "upstream response conversion failed",
							rateLimit: outcome.rateLimit,
						},
						{ protocol: route.upstreamProtocol },
					),
				{ channel: route.channel.id, transition: "failure", reason: "response_conversion" },
			)
			await notifyResult(hooks, {
				...base,
				status: 502,
				terminal: "upstream_error",
			})
			return gatewayErrorResponse(inbound, 502, "upstream returned an incompatible response")
		}
	}
	// The response is complete and authoritative. Recording the success is
	// control-plane bookkeeping, so it must not add a KV round trip (up to
	// HEALTH_UPDATE_TIMEOUT_MS during a slow control plane) to this client's
	// latency tail.
	fireAndForgetHealthUpdate(
		() =>
			recordSuccess(route.channel, {
				protocol: route.upstreamProtocol,
				rateLimit: outcome.rateLimit,
			}),
		{ channel: route.channel.id, transition: "success", reason: "response_complete" },
	)
	await notifyResult(hooks, { ...base, usage: extractUsageFromPayload(data) })
	return new Response(outText, {
		status: outcome.response.status,
		headers: { "content-type": "application/json" },
	})
}

/** Route an inbound inference request through the best available channel(s). */
export async function forwardInference(
	inbound: InboundRequest,
	hooks: ForwardHooks = {},
	options: ForwardOptions = {},
): Promise<Response> {
	const baseExecutor = options.executor ?? defaultSourceExecutor
	if (!inbound.model) {
		await notifyResult(hooks, {
			channelId: "",
			channelName: "",
			requestedModel: "",
			stream: inbound.stream,
			status: 400,
			terminal: "no_upstream",
		})
		return gatewayErrorResponse(inbound, 400, "missing or invalid 'model' in request body")
	}

	const notes: string[] = []
	const failureStatuses: number[] = []
	const retryAfterValues: number[] = []
	/** Set when any candidate failed in a way that a later retry could resolve. */
	let transientFailure = false
	let total = 0
	let candidates: Awaited<ReturnType<typeof selectCandidatesDetailed>>["candidates"]
	let exclusions: Awaited<ReturnType<typeof selectCandidatesDetailed>>["exclusions"] = []

	try {
		// One bounded snapshot is enough for this request. Re-scanning KV after each
		// failed candidate multiplies the deadline and leaves additional uncancellable
		// reads behind during a store outage.
		const selected = await withRouteSelectionDeadline(
			() =>
				selectCandidatesDetailed(inbound.endpoint, inbound.model!, {
					imageOperation: inbound.imageOperation ??
						(inbound.attachment ? "edits" : undefined),
					conversationId: inbound.conversationId,
				}),
			ROUTE_SELECTION_TIMEOUT_MS,
			options.signal,
		)
		candidates = selected.candidates
		exclusions = selected.exclusions
	} catch (err) {
		if (options.signal?.aborted) {
			await notifyResult(hooks, {
				channelId: "",
				channelName: "",
				requestedModel: inbound.model,
				stream: inbound.stream,
				status: 499,
				terminal: "client_cancel",
			})
			return gatewayErrorResponse(inbound, 499, "client cancelled request")
		}
		// A control-plane read failure should surface as a retriable gateway
		// response, not an uncaught 500 or an indefinitely stalled request.
		log.error("upstream selection failed", { model: inbound.model, error: String(err) })
		await notifyResult(hooks, {
			channelId: "",
			channelName: "",
			requestedModel: inbound.model,
			stream: inbound.stream,
			status: 503,
			terminal: "no_upstream",
		})
		return unavailableResponse(
			503,
			gatewayErrorBody(inbound, 503, "upstream selection unavailable", {
				model: inbound.model,
			}),
			UNAVAILABLE_RETRY_AFTER_MS,
		)
	}

	let candidateIndex = 0
	const attemptedChannels = new Set<string>()
	/**
	 * A 4xx that proves the endpoint does not exist on this channel (404/405).
	 * We try healthier siblings first, but keep the upstream's own envelope: if
	 * every candidate says the same thing, the model/endpoint really is absent
	 * and that 4xx is a far better answer to the client than a generic 503.
	 */
	let missingEndpoint: { response: Response; route: ResolvedRoute } | undefined
	/** A candidate that answered 200 with a body carrying no completion at all. */
	let incompatible: IncompatibleResponse | undefined
	/**
	 * Whether the one-shot wait for a rate limit has been spent.
	 *
	 * Bounded to a single use per request: the wait exists to absorb a brief limit
	 * on a pool with no alternative, not to sit in a loop until the quota refills.
	 */
	let rateLimitWaitSpent = false
	while (total < MAX_TOTAL_ATTEMPTS) {
		const next = candidates[candidateIndex]
		if (!next) {
			// The candidate list is exhausted, which is the only place "there was
			// nowhere else to go" is actually known — an earlier 429 could not tell,
			// since a healthy sibling might still have been ahead in the list.
			//
			// Every attempt was refused on admission, and the provider said when to
			// come back. Failing over is what normally answers a 429 and it is better
			// than waiting, but with nothing left to fail over to the alternative is
			// returning a failure for a channel that is merely busy — and on a
			// single-channel pool, doing so in a millisecond, which reads as the
			// gateway giving up rather than as a quota that needs a moment.
			//
			// Deliberately not gated on `isReplaySafe`: that guard is about sending a
			// non-idempotent body to a DIFFERENT provider, which can bill twice because
			// providers do not share deduplication stores. A 429 is an admission
			// rejection — nothing ran, nothing was billed — and this retry goes back to
			// the same pool, so neither hazard applies. Requiring an idempotency key
			// here would disable the wait for every ordinary chat request, which is all
			// of them.
			// `Retry-After` is optional, and a bare 429 is the common case — requiring
			// one meant the wait almost never ran, which is what makes a rate-limited
			// single-channel pool fail in a millisecond. A named delay is honoured; an
			// absent one gets a short guess instead of a refusal to try.
			const named = retryAfterValues.length > 0 ? Math.min(...retryAfterValues) : undefined
			const wait = named ?? DEFAULT_RATE_LIMIT_WAIT_MS
			if (
				rateLimitWaitSpent || notes.length === 0 ||
				wait > MAX_RATE_LIMIT_WAIT_MS ||
				failureStatuses.length === 0 || !failureStatuses.every((value) => value === 429) ||
				// Only when there was genuinely nowhere else to go. With a second channel
				// the request already had its alternative and used it; waiting on top of
				// that delays a client for a pool that is simply out of quota, and holds
				// the connection for every one of them at once during a shared outage.
				attemptedChannels.size > 1 ||
				// A billable image generation is never replayed, even after a rejection:
				// `mayHaveGenerated` is conservative for image providers precisely because
				// a lost response is not proof no picture was made.
				inbound.endpoint === "openai.images"
			) break
			rateLimitWaitSpent = true
			log.info("waiting out a rate limit: no other upstream can serve this request", {
				model: inbound.model,
				waitMs: wait,
				// Whether the provider named the delay or the gateway guessed it. The two
				// warrant different follow-up when this shows up repeatedly in a log.
				retryAfterNamed: named !== undefined,
				tried: notes,
			})
			// A client that hangs up mid-wait falls through to the 429 rather than being
			// held for the remainder; the cancel path proper lives inside `runAttempt`,
			// and there is no attempt in flight here to report.
			if (!await waitUnlessAborted(wait, options.signal)) break
			// Re-select rather than replaying the old list: the wait is long enough for
			// a cooldown to expire or another channel to be enabled, and the health a
			// candidate carried is now stale.
			const refreshed = await selectCandidatesDetailed(inbound.endpoint, inbound.model, {
				imageOperation: inbound.imageOperation,
			})
			if (refreshed.candidates.length === 0) break
			candidates = refreshed.candidates
			exclusions = refreshed.exclusions
			candidateIndex = 0
			// The retry is a fresh admission decision, so the old rejections must not
			// colour it: left in place, a success would still carry `tried` entries and
			// a failure would report the pre-wait Retry-After instead of the new one.
			attemptedChannels.clear()
			notes.length = 0
			failureStatuses.length = 0
			retryAfterValues.length = 0
			transientFailure = false
			continue
		}
		const channelId = next.route.channel.id
		if (!attemptedChannels.has(channelId)) {
			if (attemptedChannels.size >= MAX_UPSTREAM_ATTEMPTS) {
				// The distinct-channel budget is spent, so this new channel can never
				// run. Only an additional route on an ALREADY-tried channel (e.g. a
				// split-origin sibling protocol) stays eligible, so advance straight to
				// the next such entry instead of walking the whole remaining list —
				// which grows with the channel pool and yields nothing.
				let jump = candidateIndex + 1
				while (
					jump < candidates.length &&
					!attemptedChannels.has(candidates[jump].route.channel.id)
				) {
					jump++
				}
				if (jump >= candidates.length) break
				candidateIndex = jump
				continue
			}
			attemptedChannels.add(channelId)
		}
		candidateIndex++
		total++

		let outcome: AttemptOutcome
		try {
			const resolvedMiddleware = resolveChannelMiddleware(next.route.channel, {
				signal: options.signal,
			})
			if (resolvedMiddleware.missing.length > 0) {
				log.error("channel references unavailable middleware", {
					channel: next.route.channel.id,
					plugins: resolvedMiddleware.missing,
				})
				await notifyResult(hooks, {
					channelId: next.route.channel.id,
					channelName: next.route.channel.name,
					requestedModel: inbound.model,
					upstreamProtocol: next.route.upstreamProtocol,
					stream: inbound.stream,
					status: 503,
					terminal: "no_upstream",
				})
				return unavailableResponse(
					503,
					gatewayErrorBody(inbound, 503, "required middleware is unavailable", {
						model: inbound.model,
					}),
					UNAVAILABLE_RETRY_AFTER_MS,
				)
			}
			const middleware = [
				...(options.middleware ?? []),
				...resolvedMiddleware.middleware,
			] as readonly AttemptMiddleware[]
			const executor = withAttemptMiddleware(baseExecutor, middleware)
			outcome = await executor.execute({
				inbound,
				route: next.route,
				signal: options.signal,
				middleware,
			})
		} catch (err) {
			if (options.signal?.aborted) {
				await notifyResult(hooks, {
					channelId: next.route.channel.id,
					channelName: next.route.channel.name,
					requestedModel: inbound.model,
					upstreamProtocol: next.route.upstreamProtocol,
					stream: inbound.stream,
					status: 499,
					terminal: "client_cancel",
				})
				return gatewayErrorResponse(inbound, 499, "client cancelled request")
			}
			if (err instanceof MiddlewareBindingError) {
				log.error("middleware binding could not be materialized", {
					channel: next.route.channel.id,
					plugin: err.pluginId,
					error: err.message,
				})
				await notifyResult(hooks, {
					channelId: next.route.channel.id,
					channelName: next.route.channel.name,
					requestedModel: inbound.model,
					upstreamProtocol: next.route.upstreamProtocol,
					stream: inbound.stream,
					status: 503,
					terminal: "no_upstream",
				})
				return unavailableResponse(
					503,
					gatewayErrorBody(inbound, 503, "middleware configuration is invalid", {
						model: inbound.model,
					}),
					UNAVAILABLE_RETRY_AFTER_MS,
				)
			}
			if (err instanceof MiddlewareHookError) {
				log.warn("middleware hook failed", {
					channel: next.route.channel.id,
					plugin: err.pluginId,
					hook: err.hook,
				})
				await notifyResult(hooks, {
					channelId: next.route.channel.id,
					channelName: next.route.channel.name,
					requestedModel: inbound.model,
					upstreamProtocol: next.route.upstreamProtocol,
					stream: inbound.stream,
					status: 502,
					terminal: "upstream_error",
				})
				return gatewayErrorResponse(
					inbound,
					502,
					"middleware failed to process the upstream exchange",
				)
			}
			throw err
		}
		if (outcome.kind === "switch") {
			await bestEffortHealthUpdate(
				() =>
					recordFailure(next.route.channel, outcome.failure, {
						protocol: next.route.upstreamProtocol,
					}),
				{ channel: next.route.channel.id, transition: "failure", reason: "attempt_switch" },
			)
			notes.push(`${next.route.channel.id}:${outcome.failure.status ?? "net"}`)
			transientFailure = true
			if (outcome.failure.status !== undefined) failureStatuses.push(outcome.failure.status)
			if (outcome.failure.retryAfterMs !== undefined) {
				retryAfterValues.push(outcome.failure.retryAfterMs)
			}
			// Stop when an image source may already have done billable work. A client
			// idempotency key cannot make cross-provider failover safe: independent
			// providers do not share their deduplication stores. Non-image requests
			// only set this flag for the existing ambiguous timeout/408 cases.
			if (
				outcome.mayHaveGenerated &&
				(inbound.endpoint === "openai.images" || !isReplaySafe(inbound))
			) {
				log.warn("stopping failover: upstream may have started a billable generation", {
					channel: next.route.channel.id,
					status: outcome.failure.status,
					model: inbound.model,
				})
				break
			}
			continue
		}
		if (outcome.kind === "request_error") {
			await notifyResult(hooks, {
				channelId: next.route.channel.id,
				channelName: next.route.channel.name,
				requestedModel: inbound.model,
				upstreamProtocol: next.route.upstreamProtocol,
				stream: inbound.stream,
				status: 400,
				terminal: "client_error",
			})
			return gatewayErrorResponse(inbound, 400, outcome.message)
		}
		if (outcome.kind === "client_error") {
			// A regular 4xx belongs to the client and is returned immediately: another
			// provider would reject the same request, and replaying a non-idempotent
			// body risks duplicating cost for no benefit.
			// Copy its bounded body before reporting the terminal outcome: the client
			// may cancel during that read, or a broken body may turn this into an
			// upstream protocol failure.
			const response = await clientErrorResponse(
				inbound,
				next.route,
				outcome.response,
				options.signal,
			)
			const terminal: ForwardOutcome["terminal"] = response.status === 499
				? "client_cancel"
				: response.status === 502
				? "upstream_error"
				: "client_error"
			// The upstream never reached its inference logic (404/405), so no
			// generation was billed and another channel is safe to try. The body is
			// already buffered into `response`, so holding it retains no upstream
			// connection. Requires an intact 4xx envelope: a 502 from an unreadable
			// error body is a protocol failure worth surfacing as-is.
			if (outcome.failoverSafe && terminal === "client_error") {
				if (!missingEndpoint) missingEndpoint = { response, route: next.route }
				notes.push(`${next.route.channel.id}:${outcome.status}`)
				continue
			}
			if (terminal === "upstream_error") {
				await bestEffortHealthUpdate(
					() =>
						recordFailure(
							next.route.channel,
							{ error: "invalid upstream error response" },
							{ protocol: next.route.upstreamProtocol },
						),
					{
						channel: next.route.channel.id,
						transition: "failure",
						reason: "client_error_response_read",
					},
				)
			}
			await notifyResult(hooks, {
				channelId: next.route.channel.id,
				channelName: next.route.channel.name,
				requestedModel: inbound.model ?? "",
				upstreamProtocol: next.route.upstreamProtocol,
				stream: inbound.stream,
				status: response.status,
				terminal,
			})
			return response
		}
		const served = await buildSuccess(inbound, next.route, outcome, hooks, options)
		if (served instanceof Response) return served
		// A 2xx image response with no image may still be charged. Do not try a
		// second source and turn one user action into two paid generations.
		if (inbound.endpoint === "openai.images") {
			await notifyResult(hooks, served.base)
			return served.response
		}
		// The upstream answered but produced nothing usable. Keep its envelope and
		// try the next candidate; a healthy sibling ranked behind a retired relay
		// should still serve the request.
		if (!incompatible) incompatible = served
		notes.push(`${next.route.channel.id}:incompatible`)
		continue
	}
	if (options.signal?.aborted) {
		await notifyResult(hooks, {
			channelId: "",
			channelName: "",
			requestedModel: inbound.model,
			stream: inbound.stream,
			status: 499,
			terminal: "client_cancel",
		})
		return gatewayErrorResponse(inbound, 499, "client cancelled request")
	}

	// Every candidate that answered reported the endpoint as absent, and none
	// served the request. The upstream's own 4xx is the most accurate answer
	// available — more useful than masking a genuinely unknown model as a 503.
	// If any sibling failed transiently instead, the retryable 429/503 aggregate
	// below wins: telling a client "not found" would wrongly end its retries.
	if (missingEndpoint && !transientFailure) {
		log.warn("no upstream exposes this endpoint", {
			model: inbound.model,
			tried: notes,
			status: missingEndpoint.response.status,
		})
		await notifyResult(hooks, {
			channelId: missingEndpoint.route.channel.id,
			channelName: missingEndpoint.route.channel.name,
			requestedModel: inbound.model ?? "",
			upstreamProtocol: missingEndpoint.route.upstreamProtocol,
			stream: inbound.stream,
			status: missingEndpoint.response.status,
			terminal: "client_error",
		})
		return missingEndpoint.response
	}

	// No candidate produced a completion, and at least one answered 200 with a
	// body that was not one. Its 502 is more accurate than a generic 503: the pool
	// is not exhausted, an upstream is answering with something unusable. A
	// transient sibling failure still wins, for the same reason as above.
	if (incompatible && !transientFailure) {
		await notifyResult(hooks, incompatible.base)
		return incompatible.response
	}

	const status: 429 | 503 = failureStatuses.length > 0 &&
			failureStatuses.every((value) => value === 429)
		? 429
		: 503
	// Prefer an upstream-supplied delay; otherwise advise a backoff of our own so
	// clients do not immediately re-dial. A 429 needs this as much as a 503: the
	// header is optional upstream, and relaying its absence leaves a client to
	// invent an interval — usually by retrying at once, against a pool that just
	// said no.
	const retryAfterMs = retryAfterValues.length > 0
		? Math.min(...retryAfterValues)
		: status === 503
		? UNAVAILABLE_RETRY_AFTER_MS
		: DEFAULT_RATE_LIMIT_WAIT_MS
	// Five empty-pool stories must not share one message:
	//   - matching routes exist but every one is `dead` → benched, redeem or wait
	//   - the only route was cooling, was tried anyway, and failed → still cooling
	//   - every contacted channel rejected on admission → rate limited, wait
	//   - every contacted channel failed → capacity existed; the upstreams did not
	//   - routing declined every channel → say what it objected to
	//   - nothing is configured at all → no route for this model
	// Collapsing them into "no available upstream" makes a 503 from a live or
	// merely-benched channel look like a routing/config problem.
	//
	// The cooling case is checked before the generic failure case because both have
	// `notes`: a last-resort attempt on a benched channel is a real attempt and is
	// recorded like any other. Ordering the other way would hide it, which is the
	// whole reason the selector reports it.
	const cooled = exclusions.some((row) => row.status === "cooldown")
	const rateLimited = status === 429
	const message = notes.length > 0 && cooled
		? "the only upstream was cooling down and failed"
		// Every contacted upstream rejected on admission, which is a different event
		// from a failure: nothing broke and nothing needs investigating, the quota is
		// spent. "all upstreams failed" sends the reader to check channel health that
		// is fine. With one channel this is also the whole story — there was nowhere
		// to fail over to, which is why the answer came back immediately.
		: notes.length > 0 && rateLimited
		? (notes.length === 1
			? "the only upstream is rate limited"
			: "every upstream is rate limited")
		: notes.length > 0
		? "all upstreams failed"
		: exclusions.some((row) => row.status === "dead")
		? "all matching upstreams are dead"
		// Nothing was contacted and nothing was benched, so the refusal is the whole
		// story and the client has no upstream message to fall back on. Naming the
		// reason is the difference between a reader checking the right thing and one
		// re-reading a channel that was never the problem.
		: refusalMessage(exclusions) ?? "no available upstream"
	const excluded = exclusions.map((row) => `${row.channelId}:${row.protocol}:${row.status}`)
	log.warn(message, {
		model: inbound.model,
		tried: notes,
		excluded,
		status,
		retryAfterMs,
	})
	await notifyResult(hooks, {
		channelId: "",
		channelName: "",
		requestedModel: inbound.model ?? "",
		stream: inbound.stream,
		status,
		terminal: "no_upstream",
	})
	return unavailableResponse(
		status,
		gatewayErrorBody(inbound, status, message, {
			model: inbound.model,
			tried: notes,
			...(excluded.length > 0 ? { excluded } : {}),
		}),
		retryAfterMs,
	)
}
