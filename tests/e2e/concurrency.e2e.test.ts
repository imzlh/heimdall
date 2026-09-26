import { assert, assertEquals } from "@std/assert"
import {
	clientHeaders,
	configureChannel,
	type FakeUpstream,
	type Gateway,
	getProxyKey,
	readSse,
	scratchDir,
	startFakeUpstream,
	startGateway,
	waitFor,
} from "./harness.ts"

/**
 * Concurrency end-to-end tests.
 *
 * Every other suite drives the gateway one request at a time, which cannot see
 * the failures that only exist when requests overlap. The gateway keeps a good
 * deal of shared mutable control-plane state — a round-robin rotation cursor in
 * the selector, bounded worker pools for the health and stats sinks, a
 * read-modify-write KV counter, an in-memory rate-limit bucket, and a
 * single-flight settings/catalog cache — and all of it is only reachable through
 * simultaneous traffic. The classic symptoms are lost stat increments, streams
 * that corrupt each other's framing, a "balanced" pool that in fact sends
 * everything to one upstream, and upstream sockets that survive a client abort
 * until the connection pool is exhausted.
 *
 * These tests therefore drive real simultaneous traffic through a spawned
 * process and assert exact outcomes wherever the correct number is knowable.
 * Deliberately strict: a loosened concurrency assertion passes forever while the
 * bug it was written for silently returns.
 */

/** Fixed upstream payload numbers, so token totals can be asserted exactly. */
const NONSTREAM_USAGE = { prompt: 7, completion: 3, total: 10 }
const STREAM_USAGE = { prompt: 11, completion: 5, total: 16 }
/** Deltas the fake upstream emits, in order, on a streaming response. */
const STREAM_PIECES = ["Hello", " from", " a", " real", " socket"]

interface Counters {
	requests: number
	successes: number
	failures: number
	promptTokens: number
	completionTokens: number
	totalTokens: number
}

/**
 * Fail a test on its own deadline rather than letting the suite hang.
 *
 * A wedged gateway is one of the outcomes under test here, and without a bound
 * it presents as a test run that never finishes instead of a failure with a
 * message.
 */
function withDeadline<T>(ms: number, what: string, body: () => Promise<T>): Promise<T> {
	const running = body()
	running.catch(() => {})
	let timer: ReturnType<typeof setTimeout> | undefined
	const guard = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`${what} exceeded ${ms}ms`)), ms)
	})
	return Promise.race([running, guard]).finally(() => {
		if (timer !== undefined) clearTimeout(timer)
	}) as Promise<T>
}

function chatBody(model: string, stream = false): string {
	return JSON.stringify({
		model,
		...(stream ? { stream: true } : {}),
		messages: [{ role: "user", content: "hi" }],
	})
}

/**
 * How many `chat/completions` calls an upstream served.
 *
 * Saving a channel runs a capability probe that POSTs to several endpoints,
 * including this one, so callers compare against a baseline taken after
 * configuration rather than against zero.
 */
function inferenceHits(upstream: FakeUpstream): number {
	return upstream.paths.filter((p) => p.endsWith("/chat/completions")).length
}

async function readStats(gw: Gateway): Promise<Counters> {
	const res = await fetch(`${gw.url}/api/admin/stats`, { headers: gw.adminHeaders })
	assertEquals(res.status, 200, "admin stats must stay readable")
	return (await res.json()).today.counters as Counters
}

/**
 * Wait for the fire-and-forget stats pipeline to come to rest.
 *
 * Stats writes are deliberately off the response path, so they are still in
 * flight when the last response arrives; asserting immediately would fail for
 * timing rather than for correctness. Settling requires the expected request
 * count AND two identical consecutive reads, so a pipeline that is still
 * climbing is never mistaken for a finished one — and a pipeline that stalls
 * below the expectation still fails, which is the lost-increment bug.
 *
 * On failure the gateway's own "dropped increment" warnings are surfaced,
 * because they distinguish the two ways a counter can come up short: the KV
 * read-modify-write giving up after its retry budget, versus a write that was
 * never attempted.
 */
async function settledStats(gw: Gateway, expectRequests: number): Promise<Counters> {
	let last = ""
	let stable = 0
	let latest = await readStats(gw)
	try {
		await waitFor(async () => {
			latest = await readStats(gw)
			const seen = JSON.stringify(latest)
			stable = seen === last ? stable + 1 : 0
			last = seen
			return latest.requests >= expectRequests && stable >= 2
		}, { timeoutMs: 30_000, intervalMs: 150 })
	} catch {
		const dropped = gw.output().split("\n").filter((l) => l.includes("dropped increment"))
		throw new Error(
			`stats never settled at ${expectRequests} requests; last read ${
				JSON.stringify(latest)
			}` +
				`; gateway reported ${dropped.length} dropped increment(s)` +
				(dropped.length > 0 ? `:\n${dropped.slice(0, 5).join("\n")}` : ""),
		)
	}
	return latest
}

/**
 * Many simultaneous non-streaming requests must each get their own correct
 * response.
 *
 * A shared buffer, a mixed-up response, or a retry storm would all surface here
 * and nowhere in the single-request suites: the first two as a wrong body, the
 * last as more upstream calls than clients. One inbound request must cost
 * exactly one upstream call, because a duplicate is a duplicate charge.
 */
Deno.test("concurrency: 50 simultaneous completions each get their own correct response", async () => {
	const scratch = await scratchDir("conc-nonstream")
	const upstream = startFakeUpstream()
	const gw = await startGateway({ dataDir: `${scratch.path}/data` })
	try {
		await withDeadline(120_000, "50 concurrent completions", async () => {
			await configureChannel(gw, { baseUrl: upstream.baseUrl })
			const key = await getProxyKey(gw)
			const n = 50
			// Taken after the capability probe, which also POSTs to this endpoint.
			const probeHits = inferenceHits(upstream)

			const responses = await Promise.all(
				Array.from({ length: n }, () =>
					fetch(`${gw.url}/v1/chat/completions`, {
						method: "POST",
						headers: clientHeaders(key),
						body: chatBody("e2e-model"),
					})),
			)
			const bodies = await Promise.all(responses.map((r) => r.json()))

			for (let i = 0; i < n; i++) {
				assertEquals(
					responses[i].status,
					200,
					`request ${i} failed: ${JSON.stringify(bodies[i])}`,
				)
				assertEquals(
					bodies[i].choices[0].message.content,
					"real socket reply",
					`request ${i} returned a corrupted body`,
				)
			}
			// One inbound request must produce exactly one upstream call: a retry
			// storm under load would double-bill every client.
			assertEquals(
				inferenceHits(upstream) - probeHits,
				n,
				"each request must hit the upstream exactly once",
			)

			const health = await fetch(`${gw.url}/health`)
			assertEquals(health.status, 200, "gateway must stay live after a concurrent burst")
			await health.body?.cancel()
		})
	} finally {
		await gw.stop()
		await upstream.shutdown()
		await scratch.cleanup()
	}
})

/**
 * Counters must survive concurrency: every request and every success has to be
 * counted exactly once.
 *
 * Increments used to be lost here. `recordStat` was an optimistic
 * read-modify-write, and the stats sink runs several writers against the same
 * two keys, so writers invalidated each other's checks; once the retry budget
 * was exhausted the delta was discarded. The loss scaled with concurrency — at
 * 100 simultaneous increments only 16 survived, and requests and successes were
 * short by different amounts, so not even the ratio between counters held.
 * Increments for a date are now merged and committed by a single writer, so a
 * burst costs about two commits instead of one race per request.
 *
 * Token totals feed the usage figures an operator reads to reason about cost, so
 * these assertions are exact on purpose and must not be relaxed into
 * approximations.
 */
Deno.test({
	name: "concurrency: no stat increment is lost under concurrent completions",
	fn: async () => {
		const scratch = await scratchDir("conc-stats-nonstream")
		const upstream = startFakeUpstream()
		const gw = await startGateway({ dataDir: `${scratch.path}/data` })
		try {
			await withDeadline(120_000, "exact non-stream stats", async () => {
				await configureChannel(gw, { baseUrl: upstream.baseUrl })
				const key = await getProxyKey(gw)
				const n = 50

				const responses = await Promise.all(
					Array.from({ length: n }, () =>
						fetch(`${gw.url}/v1/chat/completions`, {
							method: "POST",
							headers: clientHeaders(key),
							body: chatBody("e2e-model"),
						})),
				)
				for (const [i, res] of responses.entries()) {
					assertEquals(res.status, 200, `request ${i} failed`)
					await res.body?.cancel()
				}

				const stats = await settledStats(gw, n)
				assertEquals(stats.requests, n, "every request must be counted exactly once")
				assertEquals(stats.successes, n, "every success must be counted exactly once")
				assertEquals(stats.failures, 0, "no request failed, so no failure may be recorded")
				assertEquals(
					stats.promptTokens,
					n * NONSTREAM_USAGE.prompt,
					"prompt tokens must be exact",
				)
				assertEquals(
					stats.completionTokens,
					n * NONSTREAM_USAGE.completion,
					"completion tokens must be exact",
				)
				assertEquals(
					stats.totalTokens,
					n * NONSTREAM_USAGE.total,
					"total tokens must be exact",
				)
			})
		} finally {
			await gw.stop()
			await upstream.shutdown()
			await scratch.cleanup()
		}
	},
})

/**
 * Many simultaneous streams, each of which must arrive intact.
 *
 * Streaming is the worst place for a concurrency bug: relay state (SSE frame
 * buffers, usage sniffing, the terminal `[DONE]`) is per-request, and any of it
 * leaking between requests would splice one client's tokens into another's
 * transcript — both a correctness and a confidentiality failure, and impossible
 * to observe with one request at a time. Every stream is therefore checked for
 * the complete ordered delta sequence and its terminator, not merely for a 200.
 */
Deno.test("concurrency: 25 simultaneous streams each arrive complete and uncorrupted", async () => {
	const scratch = await scratchDir("conc-stream")
	const upstream = startFakeUpstream({ mode: "stream" })
	const gw = await startGateway({ dataDir: `${scratch.path}/data` })
	try {
		await withDeadline(120_000, "25 concurrent streams", async () => {
			await configureChannel(gw, { baseUrl: upstream.baseUrl })
			const key = await getProxyKey(gw)
			const n = 25

			const responses = await Promise.all(
				Array.from({ length: n }, () =>
					fetch(`${gw.url}/v1/chat/completions`, {
						method: "POST",
						headers: clientHeaders(key),
						body: chatBody("e2e-stream", true),
					})),
			)
			for (const [i, res] of responses.entries()) {
				assertEquals(res.status, 200, `stream ${i} did not start`)
			}
			const streams = await Promise.all(responses.map((r) => readSse(r)))

			for (const [i, stream] of streams.entries()) {
				assertEquals(
					stream.error,
					undefined,
					`stream ${i} broke mid-flight: ${stream.error}`,
				)
				assert(
					stream.text.trimEnd().endsWith("data: [DONE]"),
					`stream ${i} was truncated; tail: ${JSON.stringify(stream.text.slice(-120))}`,
				)
				// Deltas must appear once each and in order. A duplicated or
				// out-of-order piece is the signature of two relays sharing state.
				const contents = stream.dataLines
					.map((line) => line.slice("data: ".length))
					.filter((payload) => payload !== "[DONE]")
					.map((payload) => JSON.parse(payload))
					.flatMap((frame) => frame.choices ?? [])
					.map((choice: { delta?: { content?: string } }) => choice.delta?.content)
					.filter((content: string | undefined) =>
						content !== undefined && content !== ""
					)
				assertEquals(
					contents,
					STREAM_PIECES,
					`stream ${i} delivered the wrong deltas`,
				)
			}

			const health = await fetch(`${gw.url}/health`)
			assertEquals(health.status, 200, "gateway must stay live after concurrent streams")
			await health.body?.cancel()
		})
	} finally {
		await gw.stop()
		await upstream.shutdown()
		await scratch.cleanup()
	}
})

/**
 * Streaming usage must be accounted for exactly under concurrency.
 *
 * Streaming token usage is the most easily lost counter in the system: it is
 * recorded on stream completion, so a burst of streams finishes at nearly the
 * same instant and drives the hardest contention the counter store ever sees.
 * That made it the first place increments went missing when concurrent writers
 * raced each other, and it is the sharpest check that they no longer do.
 */
Deno.test({
	name: "concurrency: no stat increment is lost under concurrent streams",
	fn: async () => {
		const scratch = await scratchDir("conc-stats-stream")
		const upstream = startFakeUpstream({ mode: "stream" })
		const gw = await startGateway({ dataDir: `${scratch.path}/data` })
		try {
			await withDeadline(120_000, "exact stream stats", async () => {
				await configureChannel(gw, { baseUrl: upstream.baseUrl })
				const key = await getProxyKey(gw)
				const n = 25

				const responses = await Promise.all(
					Array.from({ length: n }, () =>
						fetch(`${gw.url}/v1/chat/completions`, {
							method: "POST",
							headers: clientHeaders(key),
							body: chatBody("e2e-stream", true),
						})),
				)
				const streams = await Promise.all(responses.map((r) => readSse(r)))
				for (const [i, stream] of streams.entries()) {
					assert(
						stream.text.trimEnd().endsWith("data: [DONE]"),
						`stream ${i} did not complete, so its usage would never be recorded`,
					)
				}

				const stats = await settledStats(gw, n)
				assertEquals(stats.requests, n, "every stream must be counted exactly once")
				assertEquals(stats.successes, n, "every completed stream must count as one success")
				assertEquals(stats.failures, 0, "no stream failed, so no failure may be recorded")
				assertEquals(
					stats.promptTokens,
					n * STREAM_USAGE.prompt,
					"stream prompt tokens must be exact",
				)
				assertEquals(
					stats.completionTokens,
					n * STREAM_USAGE.completion,
					"stream completion tokens must be exact",
				)
				assertEquals(
					stats.totalTokens,
					n * STREAM_USAGE.total,
					"stream total tokens must be exact",
				)
			})
		} finally {
			await gw.stop()
			await upstream.shutdown()
			await scratch.cleanup()
		}
	},
})

/**
 * Equal-priority channels must actually share concurrent load.
 *
 * The selector rotates a single global cursor to break ties between channels of
 * equal health and priority. Under concurrency that cursor is read and advanced
 * by overlapping selections, and if the rotation were skipped, computed from
 * stale state, or the shared routing snapshot pinned one order for a whole
 * burst, every request in the burst would land on the same upstream. The pool
 * would look healthy and balanced in the admin UI while one provider absorbed
 * all the traffic (and its rate limits). Asserting a fair share per upstream is
 * what distinguishes real balancing from an accidental hot spot.
 */
Deno.test("concurrency: load spreads across equal-priority channels under load", async () => {
	const scratch = await scratchDir("conc-balance")
	const upstreams = [startFakeUpstream(), startFakeUpstream(), startFakeUpstream()]
	const gw = await startGateway({ dataDir: `${scratch.path}/data` })
	try {
		await withDeadline(120_000, "balanced concurrent load", async () => {
			for (const [i, upstream] of upstreams.entries()) {
				await configureChannel(gw, {
					name: `balance-${i}`,
					baseUrl: upstream.baseUrl,
					priority: 5,
				})
			}
			const key = await getProxyKey(gw)
			const n = 60
			// Per-upstream probe baseline, so only real traffic is measured.
			const probeHits = upstreams.map(inferenceHits)

			const responses = await Promise.all(
				Array.from({ length: n }, () =>
					fetch(`${gw.url}/v1/chat/completions`, {
						method: "POST",
						headers: clientHeaders(key),
						body: chatBody("e2e-model"),
					})),
			)
			const bodies = await Promise.all(responses.map((r) => r.json()))
			for (let i = 0; i < n; i++) {
				assertEquals(
					responses[i].status,
					200,
					`request ${i} failed: ${JSON.stringify(bodies[i])}`,
				)
			}

			const spread = upstreams.map((upstream, i) => inferenceHits(upstream) - probeHits[i])
			const served = spread.reduce((a, b) => a + b, 0)
			// No request may be served twice: that would mean a needless replay.
			assertEquals(served, n, `upstreams served ${served} calls for ${n} requests: ${spread}`)
			// Every channel must take part, and none may absorb the burst. The
			// bounds are wide enough for scheduling noise but still fail a pool that
			// collapsed onto one or two upstreams.
			const fairShare = n / upstreams.length
			for (const [i, hits] of spread.entries()) {
				assert(
					hits > 0,
					`channel ${i} received no traffic at all; distribution was ${spread}`,
				)
				assert(
					hits >= fairShare * 0.5 && hits <= fairShare * 1.5,
					`channel ${i} served ${hits} of ${n} requests, outside a fair share of ` +
						`~${fairShare}; distribution was ${spread}`,
				)
			}
		})
	} finally {
		await gw.stop()
		for (const upstream of upstreams) await upstream.shutdown()
		await scratch.cleanup()
	}
})

/**
 * Concurrent traffic must survive one channel failing outright.
 *
 * Failover is well covered for a single request, but under load it also has to
 * hold while the failing channel's health record is being rewritten by dozens of
 * overlapping requests. That health write is itself a contended
 * read-modify-write, and the failure path runs it through a bounded worker pool.
 * If contention there could wedge the request, deadlock the pool, or leave the
 * dead channel selected, a single bad provider would take down the gateway
 * instead of being routed around — the exact scenario failover exists for.
 */
Deno.test("concurrency: clients keep succeeding while one channel is failing", async () => {
	const scratch = await scratchDir("conc-failover")
	// The channel must pass its save-time capability probe before it is allowed
	// to start failing; a channel that is unreachable at save time is rejected.
	const bad = startFakeUpstream()
	const good = [startFakeUpstream(), startFakeUpstream()]
	const gw = await startGateway({ dataDir: `${scratch.path}/data` })
	try {
		await withDeadline(120_000, "concurrent failover", async () => {
			await configureChannel(gw, { name: "failing", baseUrl: bad.baseUrl, priority: 5 })
			for (const [i, upstream] of good.entries()) {
				await configureChannel(gw, {
					name: `healthy-${i}`,
					baseUrl: upstream.baseUrl,
					priority: 5,
				})
			}
			bad.setMode("500")
			const key = await getProxyKey(gw)
			const n = 60
			const badProbeHits = inferenceHits(bad)
			const goodProbeHits = good.map(inferenceHits)

			const responses = await Promise.all(
				Array.from({ length: n }, () =>
					fetch(`${gw.url}/v1/chat/completions`, {
						method: "POST",
						headers: clientHeaders(key),
						body: chatBody("e2e-model"),
					})),
			)
			const bodies = await Promise.all(responses.map((r) => r.json()))
			for (let i = 0; i < n; i++) {
				assertEquals(
					responses[i].status,
					200,
					`request ${i} was not failed over: ${JSON.stringify(bodies[i])}`,
				)
				assertEquals(
					bodies[i].choices[0].message.content,
					"real socket reply",
					`request ${i} returned a body from the failing upstream`,
				)
			}
			// Guard the premise: if the broken channel were never selected, this
			// test would pass without exercising failover at all.
			assert(
				inferenceHits(bad) - badProbeHits > 0,
				"the failing channel was never tried, so failover was not exercised",
			)
			const servedByHealthy = good
				.map((upstream, i) => inferenceHits(upstream) - goodProbeHits[i])
				.reduce((a, b) => a + b, 0)
			assertEquals(
				servedByHealthy,
				n,
				"every client response must come from a healthy upstream",
			)

			// The process must not be wedged by the failure burst.
			const health = await fetch(`${gw.url}/health`)
			assertEquals(health.status, 200, "gateway must stay live after a failure burst")
			await health.body?.cancel()
			const after = await fetch(`${gw.url}/v1/chat/completions`, {
				method: "POST",
				headers: clientHeaders(key),
				body: chatBody("e2e-model"),
			})
			const afterBody = await after.json()
			assertEquals(after.status, 200, `gateway stopped serving: ${JSON.stringify(afterBody)}`)
		})
	} finally {
		await gw.stop()
		await bad.shutdown()
		for (const upstream of good) await upstream.shutdown()
		await scratch.cleanup()
	}
})

/**
 * The rate limiter must admit exactly its configured budget from one burst.
 *
 * `checkRateLimit` appends to a per-key array and compares its length to the
 * limit. The check is synchronous, so a correct limiter admits exactly `limit`
 * requests out of a simultaneous burst on one bucket — no more, no fewer. Both
 * failure modes are serious and only visible under concurrency: an
 * interleaving that admits more than the budget makes the limit unenforceable
 * (the abuse protection is decorative), while one that rejects everything turns
 * a busy client into an outage. Asserting the exact split, and that the upstream
 * saw only the admitted requests, pins both ends.
 */
Deno.test("concurrency: a burst is limited to exactly the configured budget", async () => {
	const scratch = await scratchDir("conc-ratelimit")
	const upstream = startFakeUpstream()
	const gw = await startGateway({ dataDir: `${scratch.path}/data` })
	try {
		await withDeadline(120_000, "rate limited burst", async () => {
			await configureChannel(gw, { baseUrl: upstream.baseUrl })
			const key = await getProxyKey(gw)
			const limit = 10
			const burst = 40

			const put = await fetch(`${gw.url}/api/admin/settings`, {
				method: "PUT",
				headers: gw.adminHeaders,
				body: JSON.stringify({ rateLimitPerMin: limit }),
			})
			assertEquals(put.status, 200, "the rate limit must be configurable")
			assertEquals((await put.json()).settings.rateLimitPerMin, limit)
			// The proxy reads settings through a short-lived single-flight cache, so
			// wait until the new limit is the value being served.
			await waitFor(async () => {
				const res = await fetch(`${gw.url}/api/admin/settings`, {
					headers: gw.adminHeaders,
				})
				const settings = (await res.json()).settings
				return settings.rateLimitPerMin === limit
			}, { timeoutMs: 10_000, what: "the rate limit to be persisted" })

			const before = inferenceHits(upstream)
			const responses = await Promise.all(
				Array.from({ length: burst }, () =>
					fetch(`${gw.url}/v1/chat/completions`, {
						method: "POST",
						headers: clientHeaders(key),
						body: chatBody("e2e-model"),
					})),
			)
			const bodies = await Promise.all(responses.map((r) => r.json()))
			const allowed = responses.filter((r) => r.status === 200).length
			const limited = responses.filter((r) => r.status === 429).length

			assertEquals(
				allowed + limited,
				burst,
				`every response must be either served or limited, saw: ${
					JSON.stringify(responses.map((r) => r.status))
				}`,
			)
			assertEquals(
				allowed,
				limit,
				`the limiter must admit exactly ${limit} of ${burst} requests`,
			)
			assertEquals(limited, burst - limit, "the remainder of the burst must be rejected")
			// A rejection must be the gateway's own, not an upstream 429 forwarded on.
			for (const [i, res] of responses.entries()) {
				if (res.status !== 429) continue
				assertEquals(
					bodies[i].error.type,
					"rate_limit_error",
					`response ${i} was not rejected by the gateway limiter`,
				)
			}
			// Rejected requests must cost nothing upstream; a limiter that still
			// forwards the work protects no quota.
			assertEquals(
				inferenceHits(upstream) - before,
				limit,
				"only admitted requests may reach the upstream",
			)
		})
	} finally {
		await gw.stop()
		await upstream.shutdown()
		await scratch.cleanup()
	}
})

/**
 * A realistic mixed workload: streams, completions, and admin reads at once.
 *
 * Production traffic is never uniform, and the interesting interactions are
 * between kinds of work rather than within one kind. The admin API and the
 * inference path share the same KV store and the same event loop, so a
 * long-lived stream that blocked control-plane reads (or an admin scan that
 * stalled inference) would show up as a hang or a 503 here and nowhere else.
 * Streams and completions are routed to separate upstreams by model so each
 * kind gets the response shape it asked for.
 */
Deno.test("concurrency: a mixed stream/completion/admin workload stays healthy", async () => {
	const scratch = await scratchDir("conc-mixed")
	const plain = startFakeUpstream({ models: ["e2e-model"] })
	const streaming = startFakeUpstream({ mode: "stream", models: ["e2e-stream"] })
	const gw = await startGateway({ dataDir: `${scratch.path}/data` })
	try {
		await withDeadline(120_000, "mixed concurrent workload", async () => {
			await configureChannel(gw, {
				name: "plain",
				baseUrl: plain.baseUrl,
				models: ["e2e-model"],
			})
			await configureChannel(gw, {
				name: "streaming",
				baseUrl: streaming.baseUrl,
				models: ["e2e-stream"],
			})
			const key = await getProxyKey(gw)
			const each = 12
			const plainProbeHits = inferenceHits(plain)
			const streamProbeHits = inferenceHits(streaming)

			const completions = Array.from(
				{ length: each },
				() =>
					fetch(`${gw.url}/v1/chat/completions`, {
						method: "POST",
						headers: clientHeaders(key),
						body: chatBody("e2e-model"),
					}),
			)
			const streams = Array.from(
				{ length: each },
				() =>
					fetch(`${gw.url}/v1/chat/completions`, {
						method: "POST",
						headers: clientHeaders(key),
						body: chatBody("e2e-stream", true),
					}),
			)
			const admin = Array.from(
				{ length: each },
				(_, i) =>
					fetch(`${gw.url}/api/admin/${i % 2 === 0 ? "stats" : "channels"}`, {
						headers: gw.adminHeaders,
					}),
			)

			const [completionRes, streamRes, adminRes] = await Promise.all([
				Promise.all(completions),
				Promise.all(streams),
				Promise.all(admin),
			])

			const completionBodies = await Promise.all(completionRes.map((r) => r.json()))
			for (let i = 0; i < each; i++) {
				assertEquals(
					completionRes[i].status,
					200,
					`completion ${i} failed: ${JSON.stringify(completionBodies[i])}`,
				)
				assertEquals(completionBodies[i].choices[0].message.content, "real socket reply")
			}

			const read = await Promise.all(streamRes.map((r) => readSse(r)))
			for (const [i, stream] of read.entries()) {
				assertEquals(streamRes[i].status, 200, `stream ${i} did not start`)
				assertEquals(stream.error, undefined, `stream ${i} broke: ${stream.error}`)
				assert(
					stream.text.trimEnd().endsWith("data: [DONE]"),
					`stream ${i} was truncated under mixed load`,
				)
			}

			const adminBodies = await Promise.all(adminRes.map((r) => r.json()))
			for (const [i, res] of adminRes.entries()) {
				assertEquals(
					res.status,
					200,
					`admin read ${i} failed under load: ${JSON.stringify(adminBodies[i])}`,
				)
			}

			const health = await fetch(`${gw.url}/health`)
			assertEquals(health.status, 200, "gateway must stay live under mixed load")
			await health.body?.cancel()

			// Both kinds of work must reach the upstreams they were routed to, and
			// neither kind may crowd the other out.
			assertEquals(
				inferenceHits(plain) - plainProbeHits,
				each,
				"every completion must reach the non-streaming upstream",
			)
			assertEquals(
				inferenceHits(streaming) - streamProbeHits,
				each,
				"every stream must reach the streaming upstream",
			)
		})
	} finally {
		await gw.stop()
		await plain.shutdown()
		await streaming.shutdown()
		await scratch.cleanup()
	}
})

/**
 * Many clients disconnecting mid-stream must release their upstream sockets.
 *
 * Client aborts are routine in production: a user closes a tab, an agent hits
 * its own timeout, a load balancer drops an idle connection. Each abort has to
 * propagate through the relay and cancel the upstream response body. If it does
 * not, the upstream connection stays open with a producer still generating into
 * it — invisible in every single-request test, and fatal at scale, because the
 * pool fills with abandoned streams until no new request can be dispatched.
 * Asserting one upstream cancellation per abort is the only way to see the leak;
 * asserting merely that the gateway survived would pass with every socket leaked.
 */
Deno.test("concurrency: concurrent client aborts cancel every upstream stream", async () => {
	const scratch = await scratchDir("conc-abort")
	const upstream = startFakeUpstream({ mode: "stream-slow" })
	const gw = await startGateway({ dataDir: `${scratch.path}/data` })
	try {
		await withDeadline(120_000, "concurrent aborts", async () => {
			await configureChannel(gw, { baseUrl: upstream.baseUrl })
			const key = await getProxyKey(gw)
			const n = 15
			// The save-time probe POSTs to several endpoints and drains each SSE body,
			// which also counts as a cancellation; measure only the aborts below.
			const probeCancels = upstream.cancels

			// Abort each stream as soon as it has delivered a frame, so every abort
			// lands while the upstream is still producing.
			const aborted = Array.from({ length: n }, async () => {
				const controller = new AbortController()
				const res = await fetch(`${gw.url}/v1/chat/completions`, {
					method: "POST",
					headers: clientHeaders(key),
					body: chatBody("e2e-stream", true),
					signal: controller.signal,
				})
				assertEquals(res.status, 200, "the stream must start before it can be aborted")
				const reader = res.body!.getReader()
				try {
					await reader.read()
				} finally {
					controller.abort()
					await reader.cancel().catch(() => {})
				}
			})
			const settled = await Promise.allSettled(aborted)
			for (const [i, outcome] of settled.entries()) {
				if (outcome.status === "rejected") {
					// An abort surfacing as a client-side error is fine; a failure to
					// even start the stream is not.
					assert(
						String(outcome.reason).includes("abort") ||
							String(outcome.reason).includes("cancel"),
						`stream ${i} failed for an unexpected reason: ${outcome.reason}`,
					)
				}
			}

			// Every abandoned stream must be cancelled at the upstream, not left
			// running. Cancellation is asynchronous, so poll for it.
			await waitFor(() => upstream.cancels - probeCancels >= n, {
				timeoutMs: 30_000,
				what: `all ${n} upstream streams to be cancelled ` +
					`(saw ${upstream.cancels - probeCancels})`,
			})
			assertEquals(
				upstream.cancels - probeCancels,
				n,
				"each aborted client stream must cancel exactly one upstream stream",
			)

			// The gateway must still be fully serviceable afterwards.
			const health = await fetch(`${gw.url}/health`)
			assertEquals(health.status, 200, "gateway must stay live after mass client aborts")
			await health.body?.cancel()

			upstream.setMode("ok")
			const after = await fetch(`${gw.url}/v1/chat/completions`, {
				method: "POST",
				headers: clientHeaders(key),
				body: chatBody("e2e-model"),
			})
			const afterBody = await after.json()
			assertEquals(
				after.status,
				200,
				`gateway stopped serving after aborts: ${JSON.stringify(afterBody)}`,
			)
			assertEquals(afterBody.choices[0].message.content, "real socket reply")
		})
	} finally {
		await gw.stop()
		await upstream.shutdown()
		await scratch.cleanup()
	}
})
