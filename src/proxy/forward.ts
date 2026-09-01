import type { ResolvedRoute } from "../types/channel.ts"
import type { Usage } from "../types/stats.ts"
import type { InboundRequest } from "./request.ts"
import type { AttemptOutcome } from "./attempt.ts"
import {
	DEFAULT_RATE_LIMIT_WAIT_MS,
	MAX_RATE_LIMIT_WAIT_MS,
	MAX_TOTAL_ATTEMPTS,
	MAX_UPSTREAM_ATTEMPTS,
	ROUTE_SELECTION_TIMEOUT_MS,
} from "../config/constants.ts"
import { recordFailure } from "../router/health.ts"
import { selectCandidatesDetailed } from "../router/selector.ts"
import { isReplaySafe, runAttempt } from "./attempt.ts"
import { log } from "../util/log.ts"
import {
	clientErrorResponse,
	gatewayErrorBody,
	gatewayErrorResponse,
	refusalMessage,
	UNAVAILABLE_RETRY_AFTER_MS,
	unavailableResponse,
} from "./errors.ts"
import { bestEffortHealthUpdate, waitUnlessAborted } from "./health-sink.ts"
import { buildSuccess, type IncompatibleResponse, notifyResult } from "./response.ts"

/**
 * Inference forwarding orchestrator.
 *
 * Responsibilities kept here (and ONLY here): candidate iteration with the
 * global attempt budget, health transitions on each outcome, and assembling the
 * client response (delegating conversion + streaming to their own modules). The
 * actual HTTP exchange lives in `attempt.ts`; this is deliberately not the
 * legacy 300-line god function.
 *
 * Three collaborators carry the rest, and are re-exported below so this module
 * stays the single entry point for the data plane: `response.ts` turns one
 * successful exchange into the client's response, `errors.ts` owns every
 * gateway-generated failure envelope, and `health-sink.ts` owns the bounded sink
 * every health transition is written through.
 */

export {
	type BestEffortHealthSink,
	bestEffortHealthUpdate,
	createBestEffortHealthSink,
	drainHealthSinkForTesting,
} from "./health-sink.ts"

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
				timer = setTimeout(() => reject(new RouteSelectionTimeoutError(timeoutMs)), timeoutMs)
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

/** Route an inbound inference request through the best available channel(s). */
export async function forwardInference(
	inbound: InboundRequest,
	hooks: ForwardHooks = {},
	options: ForwardOptions = {},
): Promise<Response> {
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
			let refreshed: Awaited<ReturnType<typeof selectCandidatesDetailed>>
			try {
				refreshed = await withRouteSelectionDeadline(
					() =>
						selectCandidatesDetailed(inbound.endpoint, inbound.model!, {
							imageOperation: inbound.imageOperation,
						}),
					ROUTE_SELECTION_TIMEOUT_MS,
					options.signal,
				)
			} catch (err) {
				if (options.signal?.aborted) break
				// The original 429 remains the most accurate answer when the control
				// plane cannot refresh after the wait. Do not turn a poisoned KV read
				// into an unbounded request or an uncaught 500.
				log.warn("upstream re-selection failed after rate-limit wait", {
					model: inbound.model,
					error: String(err),
				})
				break
			}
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
			outcome = await runAttempt(inbound, next.route, { signal: options.signal })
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
		? (notes.length === 1 ? "the only upstream is rate limited" : "every upstream is rate limited")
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
