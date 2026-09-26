import type { ForwardHooks, ForwardOutcome } from "./forward.ts"
import type { StatDelta } from "../store/stats.ts"
import { drainPendingStats, recordStat } from "../store/stats.ts"
import { recordRequest } from "../services/logger.ts"
import { log } from "../util/log.ts"
import { normalizeModelId } from "../core/models/normalize.ts"
import { isConfiguredModel } from "../core/models/discovery.ts"

/**
 * Bucket for a model no channel is configured to serve.
 *
 * Per-model stats are keyed by the id the CLIENT asked for, and a request is
 * counted before routing decides whether anything can serve it. Without this,
 * every distinct unroutable string became its own durable KV bucket: a caller
 * sending a fresh random model id per request mints buckets at its full request
 * rate, and since retention only reclaims buckets older than the window, the
 * day's accumulation is unreclaimable for the whole retention period. The admin
 * stats read lists that prefix and sorts it, so the dashboard degrades and then
 * stops rendering while the request path keeps working — which reads as a UI bug
 * and sends an operator looking in the wrong place.
 *
 * Folding them into one bucket keeps the daily request total exact and turns the
 * cardinality attack into a single counter that is itself useful: a spike here
 * means clients are asking for models this gateway does not have.
 */
export const UNRECOGNIZED_MODEL_BUCKET = "(unrecognized)"

/**
 * Which per-model bucket a client-supplied id may write to.
 *
 * A catalog read failure resolves to the shared bucket rather than trusting the
 * id: losing the per-model breakdown for one request is a smaller loss than
 * letting an unbounded key space through during a control-plane outage.
 */
async function statsBucket(model: string): Promise<string> {
	const normalized = normalizeModelId(model)
	if (!normalized) return UNRECOGNIZED_MODEL_BUCKET
	try {
		return await isConfiguredModel(normalized) ? normalized : UNRECOGNIZED_MODEL_BUCKET
	} catch {
		return UNRECOGNIZED_MODEL_BUCKET
	}
}

const STATS_WRITE_CONCURRENCY = 4
/** Includes writes already running, so permanently stalled KV calls stay bounded. */
const MAX_PENDING_STATS_WRITES = 256

type StatWriter = (model: string, delta: StatDelta) => Promise<void>

interface PendingStatWrite {
	model: string
	delta: StatDelta
	resolve: () => void
	reject: (reason: unknown) => void
}

export interface BestEffortStatsSink {
	enqueue(model: string, delta: StatDelta): Promise<void>
	snapshot(): { active: number; queued: number; dropped: number }
}

/**
 * Keep advisory stats from creating an unbounded number of unresolved KV
 * promises. A stalled write retains its worker slot; once the fixed total
 * capacity is full, later deltas are dropped until a write settles.
 */
export function createBestEffortStatsSink(
	write: StatWriter,
	options: {
		concurrency?: number
		maxPending?: number
		onDrop?: (state: { active: number; queued: number; dropped: number }) => void
	} = {},
): BestEffortStatsSink {
	const requestedConcurrency = options.concurrency ?? STATS_WRITE_CONCURRENCY
	const requestedMaxPending = options.maxPending ?? MAX_PENDING_STATS_WRITES
	if (!Number.isSafeInteger(requestedConcurrency) || requestedConcurrency < 1) {
		throw new RangeError("stats sink concurrency must be a positive integer")
	}
	if (!Number.isSafeInteger(requestedMaxPending) || requestedMaxPending < 1) {
		throw new RangeError("stats sink pending limit must be a positive integer")
	}
	const concurrency = requestedConcurrency
	const maxPending = Math.max(
		concurrency,
		requestedMaxPending,
	)
	const queue: PendingStatWrite[] = []
	let active = 0
	let dropped = 0

	const snapshot = () => ({ active, queued: queue.length, dropped })
	const drain = (): void => {
		while (active < concurrency && queue.length > 0) {
			const job = queue.shift()!
			active++
			void (async () => {
				try {
					await write(job.model, job.delta)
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
		enqueue(model, delta) {
			const safeModel = normalizeModelId(model) ?? ""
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
				queue.push({ model: safeModel, delta, resolve, reject })
				drain()
			})
		},
		snapshot,
	}
}

let reportedDrops = 0
let pendingStatsPreparations = 0
const statsSink = createBestEffortStatsSink(recordStat, {
	onDrop: (state) => {
		reportedDrops++
		if (reportedDrops === 1 || reportedDrops % 100 === 0) {
			log.warn("stats write dropped because the queue is full", state)
		}
	},
})

function enqueueStatForModel(model: string, delta: StatDelta): Promise<void> {
	pendingStatsPreparations++
	return statsBucket(model)
		.then((bucket) => statsSink.enqueue(bucket, delta))
		.finally(() => {
			pendingStatsPreparations--
		})
}

/**
 * Test-only: wait until the shared stats sink has no queued or in-flight writes.
 *
 * Production stats are deliberately fire-and-forget (they must never delay a
 * response), but that means a test can close its KV while a write is still
 * queued, producing a `BadResource` warning and cross-test flakiness. Tests can
 * await this before tearing down their store.
 *
 * Draining the sink alone is not sufficient: `recordStat` buffers increments per
 * date and commits them from a single writer, so a delta can be handed off by
 * the sink and still be uncommitted. The store-level buffer is flushed here too,
 * so an empty sink really does mean "nothing left to write".
 */
export async function drainStatsSinkForTesting(timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs
	while (Date.now() < deadline) {
		const { active, queued } = statsSink.snapshot()
		if (pendingStatsPreparations === 0 && active === 0 && queued === 0) {
			await drainPendingStats()
			// A late enqueue may have landed while the buffer was flushing.
			const after = statsSink.snapshot()
			if (
				pendingStatsPreparations === 0 &&
				after.active === 0 &&
				after.queued === 0
			) return
			continue
		}
		await new Promise((r) => setTimeout(r, 5))
	}
}

/**
 * Shared inference observability: request counters, success/failure, token usage,
 * and the admin request ring buffer. Used by public `/v1` proxy routes and by
 * Web Chat / lightweight chat handlers so no path is a stats black hole.
 *
 * Ownership of failure increments:
 *   - When `forwardInference` fires `onResult` (success, client_error, stream
 *     error, no_upstream, …), `createForwardStatsHooks` is the sole recorder.
 *   - `recordInferenceGatewayFailure` is only for HTTP error responses where
 *     no `onResult` ran (e.g. fake handlers in tests, or pre-forward validation
 *     that never called forward). Callers must pass `resultRecorded` and skip
 *     gateway failure when it is true.
 */

export interface InferenceStatsContext {
	/** Epoch ms when the request started (for duration). */
	started: number
	method: string
	path: string
	/** Client-requested model id (before channel mapping). */
	requestedModel: string
	/** When true, also emit the one-line proxy console log. Default true. */
	consoleLog?: boolean
	/**
	 * Mutable bag: set to true when onResult has already recorded stats/logs.
	 * Callers use this to skip gateway-level failure double-counting.
	 */
	resultRecorded?: { value: boolean }
}

/** One-line proxy request log: POST /v1/... 200 (PROXY:openai MODEL:... ...) */
export function proxyConsoleLog(
	method: string,
	path: string,
	status: number,
	opts: {
		protocol?: string
		model?: string
		upstream?: string
		durationMs?: number
	},
): void {
	const parts: string[] = []
	if (opts.protocol) parts.push(`PROXY:${opts.protocol}`)
	if (opts.model) parts.push(`MODEL:${opts.model}`)
	if (opts.upstream) parts.push(`UPSTREAM:${opts.upstream}`)
	if (opts.durationMs !== undefined) parts.push(`${opts.durationMs}ms`)
	console.log(`${method} ${path} ${status}${parts.length ? " (" + parts.join(" ") + ")" : ""}`)
}

/**
 * Map a terminal forward outcome to a stats counter delta (no `requests`).
 * Failures: upstream_error, client_error, no_upstream.
 * Success: successes + tokens.
 *
 * A cancelled request counts as neither a success nor a failure — the client
 * hanging up is not the upstream's fault — but any tokens it generated before
 * the abort were still billed by the provider. Omitting them makes the daily
 * totals understate real spend by however much a cancelled generation produced,
 * which on a long stream that a user interrupts is most of it.
 */
export function resultStatDelta(outcome: ForwardOutcome): StatDelta {
	if (outcome.terminal === "success") {
		return {
			successes: 1,
			promptTokens: outcome.usage?.promptTokens ?? 0,
			completionTokens: outcome.usage?.completionTokens ?? 0,
			totalTokens: outcome.usage?.totalTokens ?? 0,
		}
	}
	if (
		outcome.terminal === "upstream_error" ||
		outcome.terminal === "client_error" ||
		outcome.terminal === "no_upstream"
	) {
		return { failures: 1 }
	}
	if (outcome.terminal === "client_cancel" && outcome.usage) {
		const delta: StatDelta = {}
		if (outcome.usage.promptTokens) delta.promptTokens = outcome.usage.promptTokens
		if (outcome.usage.completionTokens) delta.completionTokens = outcome.usage.completionTokens
		if (outcome.usage.totalTokens) delta.totalTokens = outcome.usage.totalTokens
		return delta
	}
	return {}
}

/** Increment the daily/per-model `requests` counter (call once per attempt). */
export async function recordInferenceStart(model: string): Promise<void> {
	await enqueueStatForModel(model, { requests: 1 })
}

/**
 * Record a gateway-level failure when the response is already known to be
 * erroneous and forward `onResult` did not run. Never call this when
 * `resultRecorded.value === true` after a forward with stats hooks.
 */
export async function recordInferenceGatewayFailure(
	model: string,
	ctx: {
		started: number
		method: string
		path: string
		status: number
		consoleLog?: boolean
		/** When true, this is a no-op (onResult already owned the failure). */
		skip?: boolean
	},
): Promise<void> {
	if (ctx.skip) return
	const pendingStat = enqueueStatForModel(model, { failures: 1 })
		.catch(() => {})
	if (ctx.consoleLog !== false) {
		proxyConsoleLog(ctx.method, ctx.path, ctx.status, {
			model,
			durationMs: Date.now() - ctx.started,
		})
	}
	recordRequest({
		ts: Date.now(),
		method: ctx.method,
		path: ctx.path,
		status: ctx.status,
		durationMs: Date.now() - ctx.started,
		requestedModel: model,
		model,
	})
	await pendingStat
}

/** Build ForwardHooks that persist success/failure + usage and log the request. */
export function createForwardStatsHooks(ctx: InferenceStatsContext): ForwardHooks {
	const consoleLog = ctx.consoleLog !== false
	return {
		onResult: (o) => {
			if (ctx.resultRecorded) ctx.resultRecorded.value = true
			const delta = resultStatDelta(o)
			if (Object.keys(delta).length > 0) {
				enqueueStatForModel(o.requestedModel || ctx.requestedModel, delta)
					.catch((err) => log.warn("stat record (result) failed", { error: String(err) }))
			}
			const dur = Date.now() - ctx.started
			const model = o.requestedModel || ctx.requestedModel
			if (consoleLog) {
				proxyConsoleLog(ctx.method, ctx.path, o.status, {
					protocol: o.upstreamProtocol,
					model,
					upstream: o.channelName || undefined,
					durationMs: dur,
				})
			}
			recordRequest({
				ts: Date.now(),
				method: ctx.method,
				path: ctx.path,
				status: o.status,
				durationMs: dur,
				channelId: o.channelId || undefined,
				channelName: o.channelName || undefined,
				model,
				requestedModel: ctx.requestedModel,
				stream: o.stream,
				promptTokens: o.usage?.promptTokens,
				completionTokens: o.usage?.completionTokens,
				totalTokens: o.usage?.totalTokens,
			})
		},
	}
}
