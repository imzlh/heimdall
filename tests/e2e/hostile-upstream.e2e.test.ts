import { assert, assertEquals, assertStringIncludes } from "@std/assert"
import {
	clientHeaders,
	configureChannel,
	freePort,
	getProxyKey,
	readSse,
	scratchDir,
	startGateway,
	waitFor,
} from "./harness.ts"

/**
 * The gateway against upstreams that do not honour the OpenAI contract.
 *
 * Real providers deviate in ways no spec-shaped mock reproduces. One production
 * endpoint answered EVERY chat request with HTTP 200 and
 * `{"code":0,"msg":"该接口未接入公益站独立网关，旧转发链路已关闭","data":null}` —
 * a status envelope with no `choices` at all. Because the status was 200, naive
 * handling enrolled the channel as healthy and relayed the envelope onward, so
 * clients received a "successful" reply containing no completion and operators
 * saw nothing in the logs to explain it.
 *
 * `startFakeUpstream` in the harness is well-behaved by construction and cannot
 * express these shapes, so this file drives a raw TCP listener instead. Speaking
 * HTTP by hand is the point: it can emit a `content-length` that lies, a frame
 * with no terminator, or a body that stops early — none of which `Deno.serve`
 * will let a handler produce.
 *
 * Every case asserts the same contract: the gateway must not hang, crash, relay
 * garbage as a 200, leak a stack trace, or count the request as a success, and
 * `/health` must still answer afterwards.
 *
 * Probe-on-save also validates response SHAPE, not just status (see
 * `isPlausibleEndpointBody` in src/core/probe/capability.ts), so a channel whose
 * chat endpoint returns 200-without-`choices` is rejected at save time. Tests
 * therefore save the channel while the upstream is well-behaved and flip it to
 * the hostile behaviour afterwards, which is also what happens in production:
 * the channel was healthy when it was added and rotted later.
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

/** Behaviours the hostile upstream can be told to exhibit. */
type HostileMode =
	| "good"
	| "status-envelope"
	| "choices-object"
	| "choices-string"
	| "scalar-string"
	| "scalar-number"
	| "scalar-null"
	| "scalar-true"
	| "html-200"
	| "truncated-json"
	| "sse-bad-json"
	| "sse-no-done"
	| "sse-done-only"
	| "sse-wrong-content-type"
	| "sse-huge-line"
	| "short-body"
	| "text-500"
	| "html-503"
	| "msg-400"
	| "reasoning-only"

const enc = new TextEncoder()

/** A spec-shaped completion. Served while the channel is being saved. */
const GOOD_COMPLETION = JSON.stringify({
	id: "chatcmpl-hostile",
	object: "chat.completion",
	created: 1,
	model: "hostile-model",
	choices: [{
		index: 0,
		message: { role: "assistant", content: "well-formed reply" },
		finish_reason: "stop",
	}],
	usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
})

const GOOD_MODELS = JSON.stringify({
	object: "list",
	data: [{ id: "hostile-model", object: "model" }],
})

/**
 * The real-world payload this file exists for. Kept verbatim, including the
 * Chinese text, because the assertion that it reaches the log is what gives an
 * operator something to act on.
 */
const STATUS_ENVELOPE =
	'{"code":0,"msg":"该接口未接入公益站独立网关，旧转发链路已关闭","data":null}'

/** SSE frame content used by the streaming cases. */
function contentFrame(text: string): string {
	return `data: ${
		JSON.stringify({
			id: "chatcmpl-hostile",
			object: "chat.completion.chunk",
			created: 1,
			model: "hostile-model",
			choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
		})
	}\n\n`
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(a.byteLength + b.byteLength)
	out.set(a)
	out.set(b, a.byteLength)
	return out
}

/**
 * A complete fixed-length HTTP response.
 *
 * `content-length` is computed from the encoded bytes so multi-byte bodies are
 * framed correctly; the cases that deliberately lie about length build their own
 * head instead.
 */
function fixedResponse(
	status: number,
	body: string,
	contentType = "application/json",
): Uint8Array {
	const bodyBytes = enc.encode(body)
	const head = enc.encode(
		[
			`HTTP/1.1 ${status} ${status === 200 ? "OK" : "Error"}`,
			`content-type: ${contentType}`,
			`content-length: ${bodyBytes.byteLength}`,
			"connection: close",
			"",
			"",
		].join("\r\n"),
	)
	return concatBytes(head, bodyBytes)
}

/**
 * Head for a body delimited by connection close rather than `content-length`.
 *
 * This is how a streaming response is framed, and closing the socket afterwards
 * is a clean EOF — distinct from an aborted connection, which matters when
 * asserting how the gateway classifies a stream that simply stopped.
 */
function streamHead(contentType = "text/event-stream"): Uint8Array {
	return enc.encode(
		[
			"HTTP/1.1 200 OK",
			`content-type: ${contentType}`,
			"cache-control: no-cache",
			"connection: close",
			"",
			"",
		].join("\r\n"),
	)
}

/** Byte offset just past the CRLFCRLF that ends the request head, or -1. */
function findHeadEnd(bytes: Uint8Array): number {
	for (let i = 3; i < bytes.byteLength; i++) {
		if (bytes[i - 3] === 13 && bytes[i - 2] === 10 && bytes[i - 1] === 13 && bytes[i] === 10) {
			return i + 1
		}
	}
	return -1
}

/**
 * Read the request head and drain its body.
 *
 * Draining matters: answering before the peer has finished writing can reset the
 * connection, which would surface as a transport failure and mask the response
 * shape each test is actually trying to exercise.
 */
async function readRequest(conn: Deno.Conn): Promise<string | null> {
	const chunk = new Uint8Array(16 * 1024)
	let acc = new Uint8Array(0)
	let headEnd = -1
	while (headEnd < 0) {
		if (acc.byteLength > 256 * 1024) return null
		const n = await conn.read(chunk)
		if (n === null) return null
		acc = concatBytes(acc, chunk.subarray(0, n))
		headEnd = findHeadEnd(acc)
	}
	const head = new TextDecoder().decode(acc.subarray(0, headEnd))
	const match = /^content-length:\s*(\d+)/im.exec(head)
	const want = match ? Number(match[1]) : 0
	let have = acc.byteLength - headEnd
	while (have < want) {
		const n = await conn.read(chunk)
		if (n === null) break
		have += n
	}
	return head
}

interface HostileUpstream {
	/** Base URL to register as a channel. */
	readonly baseUrl: string
	/** Total requests received, including save-time probes. */
	readonly hits: number
	setMode(mode: HostileMode): void
	shutdown(): Promise<void>
}

/**
 * An upstream that speaks HTTP over a raw socket so it can misbehave freely.
 *
 * `mode` is mutable so a test can register a healthy channel and then degrade
 * it, mirroring an endpoint that is decommissioned while already in the pool.
 */
function startHostileUpstream(initial: HostileMode = "good"): HostileUpstream {
	let mode: HostileMode = initial
	let hits = 0
	const port = freePort()
	const listener = Deno.listen({ hostname: "127.0.0.1", port })
	const open = new Set<Deno.Conn>()

	const write = async (conn: Deno.Conn, bytes: Uint8Array) => {
		let at = 0
		while (at < bytes.byteLength) at += await conn.write(bytes.subarray(at))
	}

	const respond = async (conn: Deno.Conn, path: string): Promise<void> => {
		// Model discovery must keep working so the channel can be saved at all.
		if (path.endsWith("/models")) {
			await write(conn, fixedResponse(200, GOOD_MODELS))
			return
		}
		switch (mode) {
			case "good":
				return await write(conn, fixedResponse(200, GOOD_COMPLETION))
			case "status-envelope":
				return await write(conn, fixedResponse(200, STATUS_ENVELOPE))
			case "choices-object":
				return await write(
					conn,
					fixedResponse(200, '{"id":"x","object":"chat.completion","choices":{}}'),
				)
			case "choices-string":
				return await write(
					conn,
					fixedResponse(200, '{"id":"x","object":"chat.completion","choices":"text"}'),
				)
			case "scalar-string":
				return await write(conn, fixedResponse(200, '"just a string"'))
			case "scalar-number":
				return await write(conn, fixedResponse(200, "42"))
			case "scalar-null":
				return await write(conn, fixedResponse(200, "null"))
			case "scalar-true":
				return await write(conn, fixedResponse(200, "true"))
			case "html-200":
				return await write(
					conn,
					fixedResponse(
						200,
						"<html><body><h1>502 Bad Gateway</h1>nginx</body></html>",
						"text/html; charset=utf-8",
					),
				)
			case "truncated-json":
				return await write(conn, fixedResponse(200, '{"choices": ['))
			case "sse-bad-json":
				await write(conn, streamHead())
				return await write(conn, enc.encode("data: {not json\n\n"))
			case "sse-no-done":
				await write(conn, streamHead())
				return await write(conn, enc.encode(contentFrame("half an ans")))
			case "sse-done-only":
				await write(conn, streamHead())
				return await write(conn, enc.encode("data: [DONE]\n\n"))
			case "sse-wrong-content-type":
				await write(conn, streamHead("application/json"))
				return await write(
					conn,
					enc.encode(`${contentFrame("mislabelled")}data: [DONE]\n\n`),
				)
			case "sse-huge-line": {
				await write(conn, streamHead())
				// One logical frame past MAX_SSE_FRAME_CHARS (src/config/constants.ts:113)
				// with no terminator, so the parser must hit its bound rather than
				// buffering without limit.
				const huge = `data: ${"x".repeat(1024 * 1024 + 64)}`
				return await write(conn, enc.encode(huge))
			}
			case "short-body": {
				// Promise far more than is delivered, then stop. A relay that trusts
				// `content-length` and pads or ignores the shortfall would hand the
				// client a silently truncated answer.
				const body = enc.encode('{"choices":[{"index":0,')
				const head = enc.encode(
					[
						"HTTP/1.1 200 OK",
						"content-type: application/json",
						"content-length: 4096",
						"connection: close",
						"",
						"",
					].join("\r\n"),
				)
				return await write(conn, concatBytes(head, body))
			}
			case "text-500":
				return await write(
					conn,
					fixedResponse(500, "internal server error, contact support", "text/plain"),
				)
			case "html-503":
				return await write(
					conn,
					fixedResponse(
						503,
						"<html><body>Service Unavailable</body></html>",
						"text/html",
					),
				)
			case "msg-400":
				return await write(
					conn,
					fixedResponse(400, '{"msg":"invalid api key","code":40001}'),
				)
			case "reasoning-only":
				// Real reasoning models emit this: the visible answer lands in
				// `reasoning_content` and `content` is null.
				return await write(
					conn,
					fixedResponse(
						200,
						JSON.stringify({
							id: "chatcmpl-reasoning",
							object: "chat.completion",
							created: 1,
							model: "hostile-model",
							choices: [{
								index: 0,
								message: {
									role: "assistant",
									content: null,
									reasoning_content: "thinking out loud",
								},
								finish_reason: "stop",
							}],
							usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 },
						}),
					),
				)
		}
	}

	const handle = async (conn: Deno.Conn): Promise<void> => {
		const head = await readRequest(conn)
		if (head === null) return
		hits++
		const path = head.split("\r\n", 1)[0].split(" ")[1] ?? "/"
		await respond(conn, path)
	}

	void (async () => {
		for await (const conn of listener) {
			open.add(conn)
			void handle(conn)
				.catch(() => {
					// A hostile peer closing early is the behaviour under test.
				})
				.finally(() => {
					open.delete(conn)
					try {
						conn.close()
					} catch {
						// Already closed by the far end.
					}
				})
		}
	})().catch(() => {
		// Listener closed during shutdown.
	})

	return {
		baseUrl: `http://127.0.0.1:${port}/v1`,
		get hits() {
			return hits
		},
		setMode: (m) => {
			mode = m
		},
		shutdown: async () => {
			try {
				listener.close()
			} catch {
				// Already closed.
			}
			for (const conn of open) {
				try {
					conn.close()
				} catch {
					// Already closed.
				}
			}
			open.clear()
			await Promise.resolve()
		},
	}
}

/** Everything a hostile case needs: scratch dir, raw upstream, real gateway. */
async function withRig(
	label: string,
	body: (rig: {
		gw: Awaited<ReturnType<typeof startGateway>>
		upstream: HostileUpstream
		key: string
	}) => Promise<void>,
): Promise<void> {
	const scratch = await scratchDir(label)
	const upstream = startHostileUpstream()
	const gw = await startGateway({ dataDir: `${scratch.path}/data` })
	try {
		// Saved while healthy: probe-on-save rejects a chat endpoint that does not
		// answer with a `choices` array.
		await configureChannel(gw, { baseUrl: upstream.baseUrl, models: ["hostile-model"] })
		const key = await getProxyKey(gw)
		await body({ gw, upstream, key })
	} finally {
		await gw.stop()
		await upstream.shutdown()
		await scratch.cleanup()
	}
}

function chat(
	gw: { url: string },
	key: string,
	extra: Record<string, unknown> = {},
): Promise<Response> {
	return fetch(`${gw.url}/v1/chat/completions`, {
		method: "POST",
		headers: clientHeaders(key),
		body: JSON.stringify({
			model: "hostile-model",
			messages: [{ role: "user", content: "hi" }],
			...extra,
		}),
	})
}

/** The gateway is still serving after the hostile exchange. */
async function assertStillHealthy(gw: { url: string }): Promise<void> {
	const health = await fetch(`${gw.url}/health`)
	await health.body?.cancel()
	assertEquals(health.status, 200, "gateway must keep serving after a hostile upstream")
}

/** No hostile exchange may be booked as a success. */
async function assertNoSuccesses(
	gw: { url: string; adminHeaders: Record<string, string> },
): Promise<void> {
	const res = await fetch(`${gw.url}/api/admin/stats`, { headers: gw.adminHeaders })
	const stats = await res.json()
	assertEquals(
		stats?.today?.counters?.successes ?? 0,
		0,
		"a malformed upstream reply must not be counted as a successful inference",
	)
}

/** A JSON error envelope with no stack trace, which clients and operators parse. */
function assertCleanErrorBody(body: string): void {
	const parsed = JSON.parse(body)
	assertEquals(typeof parsed, "object")
	assert(parsed !== null, "error body must be an object")
	assert(!body.includes("at async"), `error body must not contain a stack trace: ${body}`)
	assert(!body.includes(".ts:"), `error body must not contain source locations: ${body}`)
}

Deno.test("hostile: HTTP 200 status envelope without choices becomes a 502", async () => {
	await withRig("hostile-envelope", async ({ gw, upstream, key }) => {
		await withDeadline(60_000, "status envelope", async () => {
			upstream.setMode("status-envelope")

			const res = await chat(gw, key)
			const body = await res.text()

			// The exact production failure. A 200 relayed onward would give every
			// client a completion-shaped success with no completion in it.
			assertEquals(res.status, 502, `expected 502, got ${res.status}: ${body.slice(0, 200)}`)
			assertCleanErrorBody(body)
			// Classified as a shape failure, not a transport or parse failure: the
			// body was valid JSON, it just was not a completion.
			assertEquals(
				JSON.parse(body).error.message,
				"upstream returned an incompatible response",
			)

			// The upstream's envelope is not the gateway's error contract. Relaying
			// `code`/`msg`/`data` verbatim would make clients parse a foreign schema.
			assert(!body.includes('"msg"'), `upstream envelope key leaked to client: ${body}`)
			assert(!body.includes("该接口未接入"), `upstream payload leaked to client: ${body}`)
			assert(!body.includes('"data"'), `upstream envelope key leaked to client: ${body}`)

			// ...but it MUST reach the operator. Without the upstream's own words the
			// log says only "incompatible response", which is indistinguishable from a
			// dozen other faults and gives nobody a next step
			// (see upstreamExplanation, src/proxy/forward.ts:236).
			await waitFor(() => gw.output().includes("该接口未接入"), {
				timeoutMs: 15_000,
				what: "the upstream's own message to reach the gateway log",
			})
			assertStringIncludes(gw.output(), "upstream response had no result array")

			await assertNoSuccesses(gw)
			await assertStillHealthy(gw)
		})
	})
})

Deno.test("hostile: 200 with a non-array choices field is rejected", async () => {
	await withRig("hostile-choices", async ({ gw, upstream, key }) => {
		await withDeadline(60_000, "non-array choices", async () => {
			// `choices` present but the wrong type is worse than absent: a relay that
			// only checks for the key's existence passes it straight through, and the
			// client crashes on `choices[0]` instead of seeing an error.
			for (const mode of ["choices-object", "choices-string"] as const) {
				upstream.setMode(mode)
				const res = await chat(gw, key)
				const body = await res.text()
				assertEquals(res.status, 502, `${mode}: expected 502, got ${res.status}: ${body}`)
				assertCleanErrorBody(body)
				assertEquals(
					JSON.parse(body).error.message,
					"upstream returned an incompatible response",
				)
			}
			await assertNoSuccesses(gw)
			await assertStillHealthy(gw)
		})
	})
})

Deno.test("hostile: 200 carrying a bare JSON scalar is rejected", async () => {
	await withRig("hostile-scalar", async ({ gw, upstream, key }) => {
		await withDeadline(60_000, "json scalars", async () => {
			// Valid JSON that is not an object at all. Stubs and misrouted CDNs
			// produce these; a parser that only calls JSON.parse and trusts the
			// result would dereference a string or null.
			for (
				const mode of [
					"scalar-string",
					"scalar-number",
					"scalar-null",
					"scalar-true",
				] as const
			) {
				upstream.setMode(mode)
				const res = await chat(gw, key)
				const body = await res.text()
				assertEquals(res.status, 502, `${mode}: expected 502, got ${res.status}: ${body}`)
				assertCleanErrorBody(body)
				// A non-object JSON document cannot be a completion, so it is rejected
				// as an invalid JSON response rather than a shape mismatch.
				assertEquals(
					JSON.parse(body).error.message,
					"upstream returned an invalid JSON response",
				)
				assert(!body.includes("just a string"), `${mode}: upstream scalar leaked: ${body}`)
			}
			await assertNoSuccesses(gw)
			await assertStillHealthy(gw)
		})
	})
})

Deno.test("hostile: 200 with an HTML page or truncated JSON is rejected", async () => {
	await withRig("hostile-unparseable", async ({ gw, upstream, key }) => {
		await withDeadline(60_000, "unparseable 200 bodies", async () => {
			// A proxy, WAF, or captive portal answering 200 with markup is routine;
			// so is a body cut off mid-object by a dropped connection. Neither is a
			// completion, and neither may be forwarded as one.
			for (const mode of ["html-200", "truncated-json"] as const) {
				upstream.setMode(mode)
				const res = await chat(gw, key)
				const body = await res.text()
				assertEquals(res.status, 502, `${mode}: expected 502, got ${res.status}: ${body}`)
				assertCleanErrorBody(body)
				assertEquals(
					JSON.parse(body).error.message,
					"upstream returned an invalid JSON response",
				)
				assert(!body.includes("<html"), `${mode}: HTML relayed to client: ${body}`)
				assert(
					!body.includes("no available upstream"),
					`${mode}: the upstream must have been contacted, not skipped`,
				)
			}
			await assertNoSuccesses(gw)
			await assertStillHealthy(gw)
		})
	})
})

Deno.test("hostile: stream frames that are not JSON do not become a clean completion", async () => {
	await withRig("hostile-sse-badjson", async ({ gw, upstream, key }) => {
		await withDeadline(60_000, "malformed sse frames", async () => {
			upstream.setMode("sse-bad-json")

			const res = await chat(gw, key, { stream: true })
			// A streaming reply commits to HTTP 200 and SSE headers before any frame
			// is read, so the failure can only be expressed in the stream itself.
			assertEquals(res.status, 200)
			const { text, error } = await readSse(res)

			// A data frame that is not JSON is a protocol violation, not a content
			// detail: `providerProtocolErrorFromSseEvent` (src/streaming/sse.ts) turns
			// it into a hard stream failure. The client must observe that failure —
			// silently dropping the frame and closing tidily would present a
			// completion that never happened.
			assert(
				error !== undefined,
				`client must observe a transport failure, got a clean end: ${text.slice(0, 200)}`,
			)
			assert(
				!text.trimEnd().endsWith("data: [DONE]"),
				`an unparseable stream must not end with a clean sentinel: ${text.slice(-120)}`,
			)
			// The garbage frame itself must not be relayed as though it were content.
			assert(!text.includes("not json"), `malformed frame relayed to client: ${text}`)
			await assertNoSuccesses(gw)
			await assertStillHealthy(gw)
		})
	})
})

Deno.test("hostile: a stream ending without [DONE] is not presented as complete", async () => {
	await withRig("hostile-sse-nodone", async ({ gw, upstream, key }) => {
		await withDeadline(60_000, "missing done sentinel", async () => {
			upstream.setMode("sse-no-done")

			const res = await chat(gw, key, { stream: true })
			const { text } = await readSse(res)

			// The upstream delivered content and then simply stopped. A client that
			// waits for `[DONE]` must not be told the answer finished; if the gateway
			// synthesized a sentinel here, a truncated generation would be
			// indistinguishable from a complete one.
			assert(
				!text.trimEnd().endsWith("data: [DONE]"),
				`gateway must not invent a terminal sentinel: ${text.slice(-120)}`,
			)
			assertStringIncludes(text, "half an ans")
			await assertStillHealthy(gw)
		})
	})
})

Deno.test({
	name: "hostile: a stream ending without [DONE] is not counted as a success",
	// KNOWN GAP. A same-protocol passthrough stream whose body reaches a clean
	// EOF without the `[DONE]` sentinel is finalized as `complete`
	// (src/streaming/pump.ts, `await finalize("complete")` on the upstreamDone
	// path), because only a provider error frame or a parser fault sets a
	// non-complete terminal. The client correctly never sees `[DONE]` — asserted
	// by the test above — but the channel is credited with a success and the
	// request is booked in `successes` (src/proxy/forward.ts:521-530).
	//
	// A truncated stream is a failed inference: the absence of a terminal event
	// for a protocol that defines one should finalize as `error`, so health
	// tracking demotes the channel and stats do not overstate the success rate.
	// Enable once the relay treats a missing sentinel as a failure.
	fn: async () => {
		await withRig("hostile-sse-nodone-stats", async ({ gw, upstream, key }) => {
			await withDeadline(60_000, "missing sentinel accounting", async () => {
				upstream.setMode("sse-no-done")
				const res = await chat(gw, key, { stream: true })
				await readSse(res)
				// Give the fire-and-forget stats write time to land before reading.
				await new Promise((r) => setTimeout(r, 1_500))
				await assertNoSuccesses(gw)
			})
		})
	},
})

Deno.test("hostile: [DONE] with zero content frames yields an empty but framed stream", async () => {
	await withRig("hostile-sse-doneonly", async ({ gw, upstream, key }) => {
		await withDeadline(60_000, "done with no content", async () => {
			upstream.setMode("sse-done-only")

			const res = await chat(gw, key, { stream: true })
			assertStringIncludes(res.headers.get("content-type") ?? "", "text/event-stream")
			const { text, dataLines } = await readSse(res)

			// The upstream terminated correctly and produced nothing. Passthrough
			// fidelity is the right call here — inventing a filler frame would put
			// words in the model's mouth — so the contract is that the client gets
			// the sentinel and exactly zero content frames, which is detectable.
			assertEquals(dataLines.length, 1, `expected only the sentinel, got: ${text}`)
			assertEquals(dataLines[0].trim(), "data: [DONE]")
			assert(!text.includes('"content"'), `no content frame should exist: ${text}`)
			await assertStillHealthy(gw)
		})
	})
})

Deno.test("hostile: SSE frames mislabelled as application/json are not relayed as a stream", async () => {
	await withRig("hostile-sse-ct", async ({ gw, upstream, key }) => {
		await withDeadline(60_000, "wrong content type", async () => {
			upstream.setMode("sse-wrong-content-type")

			const res = await chat(gw, key, { stream: true })
			const body = await res.text()

			// Framing is chosen from the response's media type
			// (`responseStreamFraming`, src/proxy/attempt.ts:116), so declaring JSON
			// while emitting SSE means the body is buffered and parsed as JSON — and
			// `data: {...}` is not JSON. The result must be an error, not a 200
			// wrapping raw SSE text that no client will decode.
			assertEquals(res.status, 502, `expected 502, got ${res.status}: ${body.slice(0, 200)}`)
			assertCleanErrorBody(body)
			assertEquals(
				JSON.parse(body).error.message,
				"upstream returned an invalid JSON response",
			)
			assert(!body.includes("data: "), `raw SSE frames leaked into the reply: ${body}`)
			assert(!body.includes("mislabelled"), `SSE content leaked into the reply: ${body}`)
			await assertNoSuccesses(gw)
			await assertStillHealthy(gw)
		})
	})
})

Deno.test("hostile: a stream frame beyond the size cap fails instead of buffering", async () => {
	await withRig("hostile-sse-huge", async ({ gw, upstream, key }) => {
		await withDeadline(75_000, "oversized sse frame", async () => {
			upstream.setMode("sse-huge-line")

			const res = await chat(gw, key, { stream: true })
			const { text, error } = await readSse(res)

			// An upstream that never emits a frame terminator would otherwise make the
			// gateway accumulate its output in memory without bound: one hostile peer
			// could exhaust the process. MAX_SSE_FRAME_CHARS caps a logical frame at
			// 1 MiB (src/config/constants.ts:113); crossing it must break the stream
			// rather than being buffered or forwarded.
			assert(
				error !== undefined,
				`client must observe a failure on an oversized frame, got: ${text.slice(0, 120)}`,
			)
			assert(
				!text.trimEnd().endsWith("data: [DONE]"),
				"an oversized frame must not complete cleanly",
			)
			// The cap must bound what is relayed: the client must not receive the
			// whole oversized frame.
			assert(
				text.length <= 1024 * 1024,
				`oversized frame was relayed anyway (${text.length} chars)`,
			)
			await assertNoSuccesses(gw)
			await assertStillHealthy(gw)
		})
	})
})

Deno.test("hostile: a body shorter than its content-length is an error, not a short answer", async () => {
	await withRig("hostile-short-body", async ({ gw, upstream, key }) => {
		await withDeadline(60_000, "content-length mismatch", async () => {
			upstream.setMode("short-body")

			const res = await chat(gw, key)
			const body = await res.text()

			// The connection dies with 4 KiB promised and 23 bytes delivered. Treating
			// a truncated body as the complete response is the dangerous outcome: the
			// client would act on a partial answer believing it whole.
			assertEquals(res.status, 502, `expected 502, got ${res.status}: ${body.slice(0, 200)}`)
			assertCleanErrorBody(body)
			// The transport failed rather than the payload being wrong, so this is
			// reported as a read failure and never as a partial completion.
			assertEquals(JSON.parse(body).error.message, "failed to read upstream response")
			assert(!body.includes('"choices"'), `partial body leaked to client: ${body}`)
			await assertNoSuccesses(gw)
			await assertStillHealthy(gw)
		})
	})
})

Deno.test("hostile: non-standard 4xx/5xx bodies are converted to the gateway envelope", async () => {
	await withRig("hostile-error-bodies", async ({ gw, upstream, key }) => {
		await withDeadline(60_000, "non-standard error bodies", async () => {
			// Few providers return `{"error":{"message":...}}`. Plain text, an HTML
			// page, and a bare `{"msg":...}` are all common. Whatever arrives, the
			// client must receive the gateway's own parseable envelope, because SDKs
			// read a fixed shape and throw on anything else.
			//
			// The status differs by class, and that difference is deliberate: a 5xx is
			// the channel's fault, so the request is failed over and the client sees
			// the router's 503; a 4xx is attributed to the request itself and is
			// reported as a 4xx envelope rather than being retried elsewhere.
			for (
				const [mode, leak] of [
					["text-500", "contact support"],
					["html-503", "<html"],
					["msg-400", "invalid api key"],
				] as const
			) {
				upstream.setMode(mode)
				const res = await chat(gw, key)
				const body = await res.text()

				assert(res.status >= 400, `${mode}: expected an error status, got ${res.status}`)
				assertCleanErrorBody(body)
				// The unparseable upstream body must never be the client's payload.
				assert(!body.includes(leak), `${mode}: raw upstream body relayed: ${body}`)

				const parsed = JSON.parse(body)
				// Both branches carry the SDK-readable envelope; only the diagnostics
				// alongside it differ.
				assertEquals(
					typeof parsed?.error?.message,
					"string",
					`${mode}: expected error.message, got ${body}`,
				)
				assertEquals(typeof parsed?.error?.type, "string")
				if (res.status === 503) {
					// The first 5xx contacts a normally selectable channel. It puts that
					// channel into cooldown, so the next 5xx is a deliberate last-resort
					// attempt on the same benched route and gets the more specific diagnosis.
					assertEquals(
						parsed.error.message,
						mode === "text-500"
							? "all upstreams failed"
							: "the only upstream was cooling down and failed",
					)
					assert(
						Array.isArray(parsed.tried) && parsed.tried.length > 0,
						`${mode}: the upstream must have been contacted, not skipped: ${body}`,
					)
					assertStringIncludes(
						String(parsed.tried[0]),
						mode === "text-500" ? ":500" : ":503",
					)
					if (mode === "html-503") {
						assertEquals(Array.isArray(parsed.excluded) && parsed.excluded.length, 1)
						assertStringIncludes(String(parsed.excluded[0]), ":openai:cooldown")
					}
				}
			}
			await assertNoSuccesses(gw)
			await assertStillHealthy(gw)
		})
	})
})

Deno.test({
	name: "hostile: a provider's own reason on a 4xx reaches the operator's log",
	// KNOWN GAP. `upstreamExplanation` (src/proxy/forward.ts:236) reads `msg`,
	// `reason`, `description`, and `error_msg`, so a 200-with-status-envelope gets
	// the provider's own words into the log — that is what the first test in this
	// file asserts. The 4xx path uses `providerMessageFromPayload`
	// (src/proxy/forward.ts:192) instead, which reads only `error`/`message`/
	// `detail`/`error_description`. A provider answering 400 with
	// `{"msg":"invalid api key","code":40001}` therefore produces
	// "upstream rejected the request (HTTP 400)" for the client and NOTHING
	// anywhere about the key being invalid — the one detail that resolves the
	// incident. Verified: `invalid api key` and `40001` appear in neither the
	// client body nor `gw.output()`.
	//
	// The client-facing envelope may stay generic (an upstream 4xx body is
	// untrusted), but the reason must be logged, redacted and bounded, exactly as
	// the 200 path already does. Enable once the two paths agree on which keys
	// carry a provider message.
	fn: async () => {
		await withRig("hostile-4xx-reason", async ({ gw, upstream, key }) => {
			await withDeadline(60_000, "4xx provider reason in the log", async () => {
				upstream.setMode("msg-400")
				const res = await chat(gw, key)
				await res.body?.cancel()
				await waitFor(() => gw.output().includes("invalid api key"), {
					timeoutMs: 10_000,
					what: "the provider's 4xx reason to reach the gateway log",
				})
			})
		})
	},
})

Deno.test("hostile: a reasoning-only reply is passed through with its choices intact", async () => {
	await withRig("hostile-reasoning", async ({ gw, upstream, key }) => {
		await withDeadline(60_000, "reasoning-only message", async () => {
			upstream.setMode("reasoning-only")

			const res = await chat(gw, key)
			const body = await res.json()

			// Reasoning models routinely answer with `reasoning_content` set and
			// `content` null. The shape check requires a `choices` array, which this
			// satisfies, so same-protocol passthrough succeeds — and it must: dropping
			// or erroring on these would break every reasoning model behind the
			// gateway. The obligation is that nothing is silently discarded on the way
			// through, since `reasoning_content` is the only place the answer exists.
			assertEquals(res.status, 200)
			assert(Array.isArray(body.choices), `choices must survive: ${JSON.stringify(body)}`)
			assertEquals(body.choices[0].message.reasoning_content, "thinking out loud")
			assertEquals(body.choices[0].message.content, null)
			assertEquals(body.choices[0].finish_reason, "stop")

			// A client with no visible `content` still consumed tokens. Billing this
			// as zero would let reasoning traffic run untracked.
			await waitFor(async () => {
				const stats = await (await fetch(`${gw.url}/api/admin/stats`, {
					headers: gw.adminHeaders,
				})).json()
				return (stats?.today?.counters?.totalTokens ?? 0) === 9 &&
					(stats?.today?.counters?.successes ?? 0) === 1
			}, {
				timeoutMs: 15_000,
				what: "reasoning-only usage to be accounted as one success with 9 tokens",
			})
			await assertStillHealthy(gw)
		})
	})
})

Deno.test("hostile: the gateway still serves correctly after every deviation in turn", async () => {
	await withRig("hostile-recovery", async ({ gw, upstream, key }) => {
		await withDeadline(90_000, "recovery after hostile burst", async () => {
			// Each fault above is tested in isolation. What an operator lives with is
			// a channel cycling through them: the risk is a leaked resource or a
			// poisoned cached route that only shows up after repeated abuse, leaving
			// the gateway broken for a subsequently healthy upstream.
			const modes: HostileMode[] = [
				"status-envelope",
				"choices-object",
				"scalar-null",
				"html-200",
				"truncated-json",
				"short-body",
				"msg-400",
			]
			for (const mode of modes) {
				upstream.setMode(mode)
				const res = await chat(gw, key)
				const body = await res.text()
				// Either the forwarder rejects the reply (502) or the channel has
				// already been benched and the router declines (503). Both are correct;
				// what matters is that no deviation is ever answered with a 200.
				assert(res.status >= 400, `${mode}: expected an error, got ${res.status}: ${body}`)
				assert(res.status !== 200, `${mode}: a hostile reply must never be a success`)
			}

			// The channel has been failing repeatedly, so it may be in cooldown. What
			// matters is that the process is intact and a well-formed reply is once
			// again handled correctly rather than rejected from stale failure state.
			upstream.setMode("good")
			await assertStillHealthy(gw)
			await waitFor(async () => {
				const res = await chat(gw, key)
				const text = await res.text()
				return res.status === 200 && text.includes("well-formed reply")
			}, {
				timeoutMs: 30_000,
				intervalMs: 1_000,
				what: "the gateway to serve a healthy upstream again after a hostile burst",
			})
		})
	})
})
