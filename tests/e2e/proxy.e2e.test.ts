import { assert, assertEquals, assertStringIncludes } from "@std/assert"
import {
	clientHeaders,
	configureChannel,
	getProxyKey,
	readSse,
	scratchDir,
	startFakeUpstream,
	startGateway,
	waitFor,
} from "./harness.ts"

/**
 * The proxy path, verified over real sockets.
 *
 * The unit suite replaces `globalThis.fetch`, so it can check policy but never
 * that a request is serialized onto a wire, that SSE bytes are framed and
 * flushed correctly, or that the process survives a peer that dies mid-response.
 * Those are the failures an operator actually sees, so they are checked here
 * against a real upstream server and a real gateway process.
 */

/** Fail fast rather than letting a wedged request stall the whole file. */
function withDeadline<T>(ms: number, what: string, fn: () => Promise<T>): Promise<T> {
	return Promise.race([
		fn(),
		new Promise<never>((_, reject) =>
			setTimeout(() => reject(new Error(`timed out after ${ms}ms: ${what}`)), ms)
		),
	])
}

Deno.test("proxy: a non-streaming completion crosses two real sockets", async () => {
	const scratch = await scratchDir("proxy-nonstream")
	const upstream = startFakeUpstream()
	const gw = await startGateway({ dataDir: `${scratch.path}/data` })
	try {
		await withDeadline(60_000, "non-streaming completion", async () => {
			await configureChannel(gw, { baseUrl: upstream.baseUrl })
			const key = await getProxyKey(gw)
			const before = upstream.hits

			const res = await fetch(`${gw.url}/v1/chat/completions`, {
				method: "POST",
				headers: clientHeaders(key),
				body: JSON.stringify({
					model: "e2e-model",
					messages: [{ role: "user", content: "hi" }],
				}),
			})
			const body = await res.json()
			assertEquals(res.status, 200)
			assertEquals(body.choices[0].message.content, "real socket reply")
			assert(upstream.hits > before, "the request must actually reach the upstream")

			// The upstream credential is the gateway's secret, never the client's.
			assert(
				!JSON.stringify(body).includes("sk-upstream-secret"),
				"upstream key must not reach the client",
			)
			assert(
				!gw.output().includes("sk-upstream-secret"),
				"upstream key must not be logged",
			)
		})
	} finally {
		await gw.stop()
		await upstream.shutdown()
		await scratch.cleanup()
	}
})

Deno.test("proxy: probing a real upstream discovers models and sends the channel key", async () => {
	const scratch = await scratchDir("proxy-probe")
	const upstream = startFakeUpstream()
	const gw = await startGateway({ dataDir: `${scratch.path}/data` })
	try {
		await withDeadline(60_000, "probe on save", async () => {
			await configureChannel(gw, { baseUrl: upstream.baseUrl, apiKey: "sk-probe-secret" })

			// Saving a channel probes it. Model discovery is what lets the router
			// serve a model without the operator listing it by hand.
			assert(
				upstream.paths.some((p) => p.endsWith("/models")),
				`expected a /models probe, saw: ${[...new Set(upstream.paths)].join(",")}`,
			)
			assert(
				upstream.auths.some((a) => a.includes("sk-probe-secret")),
				"probe must authenticate with the channel's own key",
			)
		})
	} finally {
		await gw.stop()
		await upstream.shutdown()
		await scratch.cleanup()
	}
})

Deno.test("proxy: SSE bytes arrive incrementally and carry usage", async () => {
	const scratch = await scratchDir("proxy-sse")
	const upstream = startFakeUpstream({ mode: "stream" })
	const gw = await startGateway({ dataDir: `${scratch.path}/data` })
	try {
		await withDeadline(60_000, "streaming relay", async () => {
			await configureChannel(gw, { baseUrl: upstream.baseUrl })
			const key = await getProxyKey(gw)

			const res = await fetch(`${gw.url}/v1/chat/completions`, {
				method: "POST",
				headers: clientHeaders(key),
				body: JSON.stringify({
					model: "e2e-stream",
					stream: true,
					messages: [{ role: "user", content: "stream please" }],
				}),
			})
			assertStringIncludes(res.headers.get("content-type") ?? "", "text/event-stream")

			const { text, arrivals } = await readSse(res)
			assertStringIncludes(text, "Hello")
			assertStringIncludes(text, "socket")
			assert(text.trimEnd().endsWith("data: [DONE]"), "stream must reach its terminal event")

			// More than one network chunk is the point: a relay that buffered the
			// whole response and handed it over at once would still pass every
			// content assertion above while destroying the streaming experience.
			assert(
				arrivals.length > 1,
				`expected incremental delivery, got ${arrivals.length} chunk(s)`,
			)

			// Usage rides in a trailing frame. Losing it silently zeroes cost
			// reporting for every streamed request.
			assertStringIncludes(text, "total_tokens")
		})
	} finally {
		await gw.stop()
		await upstream.shutdown()
		await scratch.cleanup()
	}
})

Deno.test("proxy: streamed usage reaches the stats store", async () => {
	const scratch = await scratchDir("proxy-stats")
	const upstream = startFakeUpstream({ mode: "stream" })
	const gw = await startGateway({ dataDir: `${scratch.path}/data` })
	try {
		await withDeadline(60_000, "stats after streaming", async () => {
			await configureChannel(gw, { baseUrl: upstream.baseUrl })
			const key = await getProxyKey(gw)
			const res = await fetch(`${gw.url}/v1/chat/completions`, {
				method: "POST",
				headers: clientHeaders(key),
				body: JSON.stringify({
					model: "e2e-stream",
					stream: true,
					messages: [{ role: "user", content: "go" }],
				}),
			})
			await readSse(res)

			// Stats are written fire-and-forget, so poll rather than assuming the
			// write has landed by the time the response completes.
			await waitFor(async () => {
				const stats = await (await fetch(`${gw.url}/api/admin/stats`, {
					headers: gw.adminHeaders,
				})).json()
				return (stats?.today?.counters?.totalTokens ?? 0) > 0
			}, { timeoutMs: 15_000, what: "streamed tokens to appear in stats" })
		})
	} finally {
		await gw.stop()
		await upstream.shutdown()
		await scratch.cleanup()
	}
})

Deno.test("proxy: an upstream that dies mid-stream does not hang or fake success", async () => {
	const scratch = await scratchDir("proxy-broken")
	const upstream = startFakeUpstream({ mode: "stream-abrupt-close" })
	const gw = await startGateway({ dataDir: `${scratch.path}/data` })
	try {
		await withDeadline(60_000, "mid-stream death", async () => {
			await configureChannel(gw, { baseUrl: upstream.baseUrl })
			const key = await getProxyKey(gw)

			const res = await fetch(`${gw.url}/v1/chat/completions`, {
				method: "POST",
				headers: clientHeaders(key),
				body: JSON.stringify({
					model: "e2e-stream",
					stream: true,
					messages: [{ role: "user", content: "die midway" }],
				}),
			})
			const { text, error } = await readSse(res)

			// Either the read fails or the body ends without a terminal event. What
			// must never happen is a clean `[DONE]`: a client that trusts it would
			// treat a truncated answer as complete.
			const claimedClean = text.trimEnd().endsWith("data: [DONE]")
			assert(
				!claimedClean || error !== undefined,
				"a truncated stream must not be presented as a completed one",
			)

			// The process must survive a peer dying on it.
			const health = await fetch(`${gw.url}/health`)
			await health.body?.cancel()
			assertEquals(health.status, 200)
		})
	} finally {
		await gw.stop()
		await upstream.shutdown()
		await scratch.cleanup()
	}
})

Deno.test("proxy: a client walking away mid-stream cancels the upstream", async () => {
	const scratch = await scratchDir("proxy-abort")
	const upstream = startFakeUpstream({ mode: "stream-slow" })
	const gw = await startGateway({ dataDir: `${scratch.path}/data` })
	try {
		await withDeadline(60_000, "client abort", async () => {
			await configureChannel(gw, { baseUrl: upstream.baseUrl })
			const key = await getProxyKey(gw)
			upstream.resetCounters()

			const ac = new AbortController()
			const res = await fetch(`${gw.url}/v1/chat/completions`, {
				method: "POST",
				headers: clientHeaders(key),
				body: JSON.stringify({
					model: "e2e-stream",
					stream: true,
					messages: [{ role: "user", content: "slow" }],
				}),
				signal: ac.signal,
			})
			const reader = res.body!.getReader()
			await reader.read()
			ac.abort()

			// An upstream left running after the client leaves burns quota and
			// eventually exhausts the connection pool.
			await waitFor(() => upstream.cancels > 0, {
				timeoutMs: 15_000,
				what: "upstream stream to be cancelled",
			})

			const health = await fetch(`${gw.url}/health`)
			await health.body?.cancel()
			assertEquals(health.status, 200)
		})
	} finally {
		await gw.stop()
		await upstream.shutdown()
		await scratch.cleanup()
	}
})

Deno.test("proxy: a 200 wrapping an HTML error page is not relayed as success", async () => {
	const scratch = await scratchDir("proxy-html")
	const upstream = startFakeUpstream()
	const gw = await startGateway({ dataDir: `${scratch.path}/data` })
	try {
		await withDeadline(60_000, "html 200", async () => {
			// Save while healthy: an unreachable upstream is rejected at save time.
			await configureChannel(gw, { baseUrl: upstream.baseUrl })
			const key = await getProxyKey(gw)
			upstream.setMode("html-200")

			const res = await fetch(`${gw.url}/v1/chat/completions`, {
				method: "POST",
				headers: clientHeaders(key),
				body: JSON.stringify({
					model: "e2e-model",
					messages: [{ role: "user", content: "x" }],
				}),
			})
			const body = await res.text()

			// A WAF or captive portal answering 200 with HTML is common. Passing it
			// through would hand the client a "successful" response containing markup
			// instead of a completion.
			assert(
				res.status >= 500,
				`expected a server error, got ${res.status}: ${body.slice(0, 120)}`,
			)
			assert(
				!body.includes("no available upstream"),
				"the upstream must actually have been contacted, not skipped",
			)
			assert(!body.includes("Access Denied"), "the HTML page must not be relayed verbatim")
		})
	} finally {
		await gw.stop()
		await upstream.shutdown()
		await scratch.cleanup()
	}
})

Deno.test("proxy: an unreachable upstream yields a clean JSON error, not a stack trace", async () => {
	const scratch = await scratchDir("proxy-refused")
	const upstream = startFakeUpstream()
	const gw = await startGateway({ dataDir: `${scratch.path}/data` })
	try {
		await withDeadline(60_000, "connection refused", async () => {
			await configureChannel(gw, { baseUrl: upstream.baseUrl })
			const key = await getProxyKey(gw)

			// Kill the upstream outright: a genuine connection refusal, which no
			// fetch-replacing test can produce.
			await upstream.shutdown()

			const res = await fetch(`${gw.url}/v1/chat/completions`, {
				method: "POST",
				headers: clientHeaders(key),
				body: JSON.stringify({
					model: "e2e-model",
					messages: [{ role: "user", content: "x" }],
				}),
			})
			const body = await res.text()
			assert(res.status >= 400 && res.status < 600, `unexpected status ${res.status}`)

			// Operators and client libraries both parse this. A leaked stack trace is
			// unparseable and can disclose internals.
			const parsed = JSON.parse(body)
			assertEquals(typeof parsed, "object")
			assert(!body.includes("at async"), "error body must not contain a stack trace")

			const health = await fetch(`${gw.url}/health`)
			await health.body?.cancel()
			assertEquals(health.status, 200)
		})
	} finally {
		await gw.stop()
		await scratch.cleanup()
	}
})

Deno.test("proxy: the gateway rejects a bad proxy key and accepts the real one", async () => {
	const scratch = await scratchDir("proxy-auth")
	const upstream = startFakeUpstream()
	const gw = await startGateway({ dataDir: `${scratch.path}/data` })
	try {
		await withDeadline(60_000, "proxy key auth", async () => {
			await configureChannel(gw, { baseUrl: upstream.baseUrl })
			const key = await getProxyKey(gw)

			const wrong = await fetch(`${gw.url}/v1/models`, {
				headers: { Authorization: "Bearer sk-definitely-not-the-key" },
			})
			await wrong.body?.cancel()
			assertEquals(wrong.status, 401)

			const right = await fetch(`${gw.url}/v1/models`, { headers: clientHeaders(key) })
			await right.body?.cancel()
			assert(
				right.status !== 401 && right.status !== 403,
				`real key rejected: ${right.status}`,
			)

			// The admin surface must not accept the proxy key, which is handed to
			// every client: that would turn a client credential into an admin one.
			const crossUse = await fetch(`${gw.url}/api/admin/settings`, {
				headers: { Authorization: `Bearer ${key}` },
			})
			await crossUse.body?.cancel()
			assert(
				crossUse.status === 401 || crossUse.status === 403,
				`proxy key must not authenticate against the admin API, got ${crossUse.status}`,
			)
		})
	} finally {
		await gw.stop()
		await upstream.shutdown()
		await scratch.cleanup()
	}
})

Deno.test("proxy: a misconfigured endpoint fails over to a healthy sibling", async () => {
	const scratch = await scratchDir("proxy-failover")
	const broken = startFakeUpstream()
	const healthy = startFakeUpstream()
	const gw = await startGateway({ dataDir: `${scratch.path}/data` })
	try {
		await withDeadline(90_000, "404 failover", async () => {
			// Both must be reachable at save time; the fault is introduced after.
			await configureChannel(gw, { name: "broken", baseUrl: broken.baseUrl, priority: 1 })
			await configureChannel(gw, { name: "healthy", baseUrl: healthy.baseUrl, priority: 2 })
			const key = await getProxyKey(gw)
			broken.setMode("404")
			healthy.resetCounters()

			const res = await fetch(`${gw.url}/v1/chat/completions`, {
				method: "POST",
				headers: clientHeaders(key),
				body: JSON.stringify({
					model: "e2e-model",
					messages: [{ role: "user", content: "hi" }],
				}),
			})
			const body = await res.json()

			// A 404 means that channel's endpoint is misconfigured, not that the
			// client asked for something impossible. Treating it as a client error
			// would pin every request to the broken channel while a working one idles.
			assertEquals(res.status, 200)
			assertEquals(body.choices[0].message.content, "real socket reply")
			assert(healthy.hits > 0, "the healthy sibling must have served the request")
		})
	} finally {
		await gw.stop()
		await broken.shutdown()
		await healthy.shutdown()
		await scratch.cleanup()
	}
})
