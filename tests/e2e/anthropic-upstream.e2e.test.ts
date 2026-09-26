import { assert, assertEquals, assertStringIncludes } from "@std/assert"
import {
	clientHeaders,
	configureChannel,
	freePort,
	getProxyKey,
	readSse,
	scratchDir,
	startGateway,
} from "./harness.ts"

/**
 * OpenAI-shaped inbound requests served by an Anthropic-protocol upstream.
 *
 * The gateway accepts both `/v1/chat/completions` and `/v1/messages` and can
 * route either to an upstream speaking either protocol, converting in between.
 * This file covers the direction where an OpenAI client is served by an
 * Anthropic upstream, plus a channel that offers both protocols on one origin.
 *
 * Conversion is the part of the gateway a unit test cannot fully pin down: the
 * request has to be re-serialized onto a wire, the upstream has to see the
 * Anthropic shape it requires, and the reply has to come back as something an
 * OpenAI SDK will parse. Every case below therefore inspects what the fake
 * upstream actually RECEIVED as well as what the client got back, because a
 * conversion bug is invisible from either end alone — the request still looks
 * well-formed and the reply still looks like a completion.
 *
 * `startFakeUpstream` in the harness speaks only OpenAI and exposes neither the
 * request body nor per-request headers, so this file runs its own `Deno.serve`
 * listener on an OS-assigned port and records what arrived.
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

/** The one model both protocol surfaces of the fake upstream advertise. */
const MODEL = "claude-e2e"

/** Behaviours the fake Anthropic upstream can be told to exhibit. */
type AntMode =
	| "ok"
	| "cache-usage"
	| "stream"
	| "stream-thinking"

const enc = new TextEncoder()

/** One request as the fake upstream saw it, for after-the-fact assertions. */
interface SeenRequest {
	path: string
	method: string
	/** Parsed JSON body, or `{}` for a bodyless/unparseable request. */
	body: Record<string, unknown>
	/** Anthropic's credential header, which is not `Authorization`. */
	apiKeyHeader: string | null
	authorizationHeader: string | null
}

interface FakeAntUpstream {
	/** Base URL to register as a channel, e.g. `http://127.0.0.1:1234/v1`. */
	readonly baseUrl: string
	/** Requests seen, in order, excluding nothing — probes included. */
	readonly seen: readonly SeenRequest[]
	/** Inference requests only (`/v1/messages`, `/v1/chat/completions`). */
	inferenceRequests(): SeenRequest[]
	setMode(mode: AntMode): void
	/** Forget everything seen so far, so save-time probes cannot be mistaken
	 * for the request under test. */
	reset(): void
	shutdown(): Promise<void>
}

/** An `event:`/`data:` pair, the framing Anthropic uses for its message stream. */
function antEvent(type: string, payload: Record<string, unknown>): string {
	return `event: ${type}\ndata: ${JSON.stringify({ type, ...payload })}\n\n`
}

/**
 * A realistic Anthropic non-streaming reply.
 *
 * `usage` is a parameter because the cache-accounting case turns on it: the
 * conversion to OpenAI's cache-inclusive `prompt_tokens` is a formula, and only
 * distinct field values can show whether it was applied.
 */
function antMessage(usage: Record<string, number>): Record<string, unknown> {
	return {
		id: "msg_e2e_0123456789",
		type: "message",
		role: "assistant",
		model: MODEL,
		content: [{ type: "text", text: "anthropic messages reply" }],
		stop_reason: "end_turn",
		stop_sequence: null,
		usage,
	}
}

/**
 * An upstream that speaks the Anthropic Messages protocol over a real socket,
 * and optionally the OpenAI protocol on the same origin.
 *
 * Probe-on-save requires a POST to the inference endpoint to be REJECTED when
 * it carries no model (see `isPlausibleEndpointBody` in
 * src/core/probe/capability.ts): an endpoint that answers 200 to the empty probe
 * body is indistinguishable from a stub and is treated as unusable. The 400
 * below is what a real provider returns and what lets the channel save at all.
 */
function startFakeAnthropicUpstream(
	opts: { mode?: AntMode; openai?: boolean } = {},
): FakeAntUpstream {
	let mode: AntMode = opts.mode ?? "ok"
	const serveOpenAI = opts.openai ?? false
	const port = freePort()
	let seen: SeenRequest[] = []

	const modelsBody = {
		// Shaped so one handler satisfies both protocols' catalog readers.
		object: "list",
		data: [{ id: MODEL, object: "model", type: "model" }],
		has_more: false,
	}

	/** Anthropic's error envelope, which the probe reads to confirm the route. */
	const invalidRequest = (message: string) =>
		Response.json(
			{ type: "error", error: { type: "invalid_request_error", message } },
			{ status: 400 },
		)

	const antStream = (thinking: boolean): Response => {
		let cancelled = false
		const body = new ReadableStream<Uint8Array>({
			async start(controller) {
				const send = (frame: string) => controller.enqueue(enc.encode(frame))
				const pause = () => new Promise((r) => setTimeout(r, 15))
				try {
					send(antEvent("message_start", {
						message: {
							id: "msg_e2e_stream",
							type: "message",
							role: "assistant",
							model: MODEL,
							content: [],
							stop_reason: null,
							stop_sequence: null,
							usage: { input_tokens: 12, output_tokens: 0 },
						},
					}))
					let index = 0
					if (thinking) {
						// Extended thinking arrives as its own block, before the answer.
						send(antEvent("content_block_start", {
							index,
							content_block: { type: "thinking", thinking: "" },
						}))
						for (const piece of ["let me ", "consider this"]) {
							if (cancelled) return
							send(antEvent("content_block_delta", {
								index,
								delta: { type: "thinking_delta", thinking: piece },
							}))
							await pause()
						}
						send(antEvent("content_block_stop", { index }))
						index++
					}
					send(antEvent("content_block_start", {
						index,
						content_block: { type: "text", text: "" },
					}))
					for (const piece of ["Hello", " from", " an", " anthropic", " upstream"]) {
						if (cancelled) return
						send(antEvent("content_block_delta", {
							index,
							delta: { type: "text_delta", text: piece },
						}))
						await pause()
					}
					send(antEvent("content_block_stop", { index }))
					if (cancelled) return
					// Anthropic restates output tokens on message_delta; this is where a
					// streamed request's billed completion count comes from.
					send(antEvent("message_delta", {
						delta: { stop_reason: "end_turn", stop_sequence: null },
						usage: { output_tokens: 9 },
					}))
					send(antEvent("message_stop", {}))
					controller.close()
				} catch {
					// Controller already closed by a cancel; nothing to do.
				}
			},
			cancel() {
				cancelled = true
			},
		})
		return new Response(body, {
			headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
		})
	}

	const handler = async (req: Request): Promise<Response> => {
		const url = new URL(req.url)
		let body: Record<string, unknown> = {}
		if (req.method === "POST") {
			body = await req.clone().json().catch(() => ({})) as Record<string, unknown>
		}
		seen.push({
			path: url.pathname,
			method: req.method,
			body,
			apiKeyHeader: req.headers.get("x-api-key"),
			authorizationHeader: req.headers.get("authorization"),
		})

		if (url.pathname.endsWith("/models")) return Response.json(modelsBody)

		const isMessages = url.pathname.endsWith("/messages")
		const isChat = url.pathname.endsWith("/chat/completions")
		if (!isMessages && !(isChat && serveOpenAI)) {
			return Response.json(
				{ type: "error", error: { type: "not_found_error", message: "unknown endpoint" } },
				{ status: 404 },
			)
		}
		if (!body.model) return invalidRequest("model: field required")

		if (isChat) {
			// The OpenAI surface of a both-protocols channel. Deliberately distinct
			// text from the Anthropic surface so a test can tell which one answered.
			return Response.json({
				id: "chatcmpl-e2e-native",
				object: "chat.completion",
				created: 1,
				model: MODEL,
				choices: [{
					index: 0,
					message: { role: "assistant", content: "native openai reply" },
					finish_reason: "stop",
				}],
				usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 },
			})
		}

		switch (mode) {
			case "stream":
				return antStream(false)
			case "stream-thinking":
				return antStream(true)
			case "cache-usage":
				// Distinct values so a wrong formula cannot coincidentally match.
				return Response.json(antMessage({
					input_tokens: 10,
					cache_creation_input_tokens: 20,
					cache_read_input_tokens: 30,
					output_tokens: 5,
				}))
			case "ok":
				return Response.json(antMessage({ input_tokens: 7, output_tokens: 4 }))
		}
	}

	const server = Deno.serve({ hostname: "127.0.0.1", port, onListen: () => {} }, handler)

	return {
		baseUrl: `http://127.0.0.1:${port}/v1`,
		get seen() {
			return seen
		},
		inferenceRequests: () =>
			seen.filter((r) =>
				r.method === "POST" &&
				(r.path.endsWith("/messages") || r.path.endsWith("/chat/completions"))
			),
		setMode: (m) => {
			mode = m
		},
		reset: () => {
			seen = []
		},
		shutdown: () => server.shutdown().catch(() => {}),
	}
}

/**
 * Register a channel whose ONLY servable protocol is Anthropic.
 *
 * The harness helper always configures an OpenAI source, which would let the
 * gateway serve an OpenAI request natively and skip conversion entirely — the
 * opposite of what these cases exercise. An Anthropic-only channel also has no
 * OpenAI sibling to inherit a model list from, so the models are stated
 * explicitly (see `isEnumerable` in src/core/compat.ts).
 */
async function configureAnthropicOnlyChannel(
	gw: Awaited<ReturnType<typeof startGateway>>,
	baseUrl: string,
): Promise<void> {
	const res = await fetch(`${gw.url}/api/admin/channels`, {
		method: "POST",
		headers: gw.adminHeaders,
		body: JSON.stringify({
			name: "e2e-anthropic-only",
			enabled: true,
			priority: 1,
			apiKey: "sk-anthropic-secret",
			compat: { anthropic: { baseUrl, models: [MODEL] } },
		}),
	})
	const parsed = await res.json()
	if (!res.ok) {
		throw new Error(
			`anthropic channel creation failed (${res.status}): ${JSON.stringify(parsed)}`,
		)
	}
}

/** Post an OpenAI-shaped chat request through the gateway. */
function openAIChat(
	gw: { url: string },
	key: string,
	body: Record<string, unknown>,
): Promise<Response> {
	return fetch(`${gw.url}/v1/chat/completions`, {
		method: "POST",
		headers: clientHeaders(key),
		body: JSON.stringify({ model: MODEL, ...body }),
	})
}

/** Everything a case needs: scratch dir, fake Anthropic upstream, real gateway. */
async function withRig(
	label: string,
	body: (rig: {
		gw: Awaited<ReturnType<typeof startGateway>>
		upstream: FakeAntUpstream
		key: string
	}) => Promise<void>,
	opts: { mode?: AntMode; openai?: boolean } = {},
): Promise<void> {
	const scratch = await scratchDir(label)
	const upstream = startFakeAnthropicUpstream(opts)
	const gw = await startGateway({ dataDir: `${scratch.path}/data` })
	try {
		if (opts.openai) {
			// Both protocols on one origin, so each inbound shape has a native path.
			await configureChannel(gw, {
				name: "e2e-dual-protocol",
				baseUrl: upstream.baseUrl,
				models: [MODEL],
				anthropicBaseUrl: upstream.baseUrl,
			})
		} else {
			await configureAnthropicOnlyChannel(gw, upstream.baseUrl)
		}
		const key = await getProxyKey(gw)
		// Save-time probing POSTs to the same endpoints under test; drop those so
		// the assertions below only see the request the client made.
		upstream.reset()
		await body({ gw, upstream, key })
	} finally {
		await gw.stop()
		await upstream.shutdown()
		await scratch.cleanup()
	}
}

/** Parse the `data:` payloads of an SSE body, ignoring the `[DONE]` sentinel. */
function sseChunks(dataLines: string[]): Record<string, unknown>[] {
	return dataLines
		.map((line) => line.slice("data: ".length).trim())
		.filter((payload) => payload.length > 0 && payload !== "[DONE]")
		.map((payload) => JSON.parse(payload) as Record<string, unknown>)
}

/** The `choices[0].delta` of a streamed chunk, or undefined for a usage frame. */
function deltaOf(chunk: Record<string, unknown>): Record<string, unknown> | undefined {
	const choices = chunk.choices as Array<Record<string, unknown>> | undefined
	return choices?.[0]?.delta as Record<string, unknown> | undefined
}

Deno.test("anthropic upstream: an OpenAI request is answered in OpenAI shape", async () => {
	await withRig("anthropic-nonstream", async ({ gw, upstream, key }) => {
		await withDeadline(60_000, "converted non-streaming completion", async () => {
			const res = await openAIChat(gw, key, {
				messages: [{ role: "user", content: "hi" }],
			})
			const body = await res.json()
			assertEquals(
				res.status,
				200,
				`expected 200, got ${res.status}: ${JSON.stringify(body)}`,
			)

			// An OpenAI SDK reads exactly these fields. An Anthropic reply relayed
			// unconverted still looks like JSON, so nothing short of asserting the
			// OpenAI envelope proves the conversion ran.
			assertEquals(body.object, "chat.completion")
			assertEquals(body.choices[0].message.role, "assistant")
			assertEquals(body.choices[0].message.content, "anthropic messages reply")
			// Anthropic's `end_turn` has no meaning to an OpenAI client; a null here
			// is how an SDK decides a generation was cut short.
			assert(
				body.choices[0].finish_reason !== null &&
					body.choices[0].finish_reason !== undefined,
				`finish_reason must be present: ${JSON.stringify(body.choices[0])}`,
			)
			assertEquals(body.choices[0].finish_reason, "stop")

			// Usage drives cost reporting and billing. Anthropic names these fields
			// differently, so a missed mapping silently reports every request as free.
			assertEquals(typeof body.usage.prompt_tokens, "number")
			assertEquals(typeof body.usage.completion_tokens, "number")
			assertEquals(typeof body.usage.total_tokens, "number")
			assertEquals(body.usage.prompt_tokens, 7)
			assertEquals(body.usage.completion_tokens, 4)
			assertEquals(body.usage.total_tokens, 11)

			// The request must have gone to the Anthropic endpoint, not a coincidence
			// of the gateway answering from somewhere else.
			const requests = upstream.inferenceRequests()
			assertEquals(requests.length, 1, `expected one upstream call, saw ${requests.length}`)
			assert(
				requests[0].path.endsWith("/messages"),
				`expected the anthropic endpoint, got ${requests[0].path}`,
			)

			// Anthropic authenticates with `x-api-key`, not a bearer token. Sending
			// the wrong header yields a 401 from every real Anthropic upstream.
			assertEquals(requests[0].apiKeyHeader, "sk-anthropic-secret")
			assertEquals(requests[0].authorizationHeader, null)

			// The upstream credential is the gateway's secret, never the client's.
			assert(
				!JSON.stringify(body).includes("sk-anthropic-secret"),
				"upstream key must not reach the client",
			)
		})
	})
})

Deno.test("anthropic upstream: a system message becomes the top-level system field", async () => {
	await withRig("anthropic-system", async ({ gw, upstream, key }) => {
		await withDeadline(60_000, "system prompt placement", async () => {
			const systemText = "You are a terse assistant. Answer in one word."
			const res = await openAIChat(gw, key, {
				messages: [
					{ role: "system", content: systemText },
					{ role: "user", content: "hi" },
				],
			})
			await res.body?.cancel()
			assertEquals(res.status, 200)

			const requests = upstream.inferenceRequests()
			assertEquals(requests.length, 1, `expected one upstream call, saw ${requests.length}`)
			const sent = requests[0].body

			// The Anthropic Messages API has no `system` role: a system entry left in
			// `messages` is either rejected or, on lenient relays, accepted and
			// ignored. Either way the operator's instructions stop reaching the model
			// while every response still looks successful, so a dropped system prompt
			// silently changes model behaviour with nothing in the logs to show it.
			assertEquals(sent.system, systemText)

			const messages = sent.messages as Array<Record<string, unknown>>
			assert(Array.isArray(messages), `messages must be an array: ${JSON.stringify(sent)}`)
			assert(
				!messages.some((m) => m.role === "system"),
				`no message may carry the system role: ${JSON.stringify(messages)}`,
			)
			// The user turn must survive alongside it — hoisting the system prompt by
			// discarding the conversation would also "pass" the check above.
			assertEquals(messages.length, 1)
			assertEquals(messages[0].role, "user")

			// Anthropic rejects a request without `max_tokens`, which OpenAI does not
			// require. Without a default every converted request would 400.
			assertEquals(typeof sent.max_tokens, "number")
		})
	})
})

Deno.test("anthropic upstream: a streamed reply is converted to OpenAI chunks", async () => {
	await withRig("anthropic-stream", async ({ gw, upstream, key }) => {
		await withDeadline(60_000, "converted stream", async () => {
			const res = await openAIChat(gw, key, {
				stream: true,
				messages: [{ role: "user", content: "stream please" }],
			})
			assertEquals(res.status, 200)
			assertStringIncludes(res.headers.get("content-type") ?? "", "text/event-stream")

			const { text, dataLines, arrivals, error } = await readSse(res)
			assertEquals(error, undefined, `stream must not fail: ${error}`)
			const chunks = sseChunks(dataLines)
			assert(chunks.length > 0, `expected converted chunks, got: ${text.slice(0, 200)}`)

			// Conversion is a parse-transform-reserialize step over the whole stream,
			// which is exactly where a relay starts buffering. More than one network
			// chunk is the point: a converter that accumulated every event and emitted
			// the result at the end would satisfy every content assertion below while
			// destroying the streaming experience it exists to preserve.
			assert(
				arrivals.length > 1,
				`expected incremental delivery, got ${arrivals.length} chunk(s)`,
			)

			// Anthropic's event names (`content_block_delta`, `message_stop`) mean
			// nothing to an OpenAI client, which dispatches on `object`. Relaying them
			// unconverted produces a stream that parses as JSON and yields no text.
			for (const chunk of chunks) {
				assertEquals(
					chunk.object,
					"chat.completion.chunk",
					`every frame must be an OpenAI chunk: ${JSON.stringify(chunk)}`,
				)
			}
			assert(
				!text.includes("content_block_delta") && !text.includes("message_stop"),
				`anthropic event names must not reach the client: ${text.slice(0, 300)}`,
			)

			// The assembled answer must be exactly what the upstream generated: a
			// dropped or duplicated delta corrupts the reply without failing anything.
			const assembled = chunks
				.map((chunk) => deltaOf(chunk)?.content)
				.filter((piece): piece is string => typeof piece === "string")
				.join("")
			assertEquals(assembled, "Hello from an anthropic upstream")

			// A client waits for `finish_reason` to know the turn ended.
			const finishes = chunks
				.flatMap((chunk) =>
					(chunk.choices as Array<Record<string, unknown>> | undefined) ?? []
				)
				.map((choice) => choice.finish_reason)
				.filter((reason) => reason !== null && reason !== undefined)
			assertEquals(finishes, ["stop"], `expected exactly one terminal reason: ${finishes}`)

			// Usage rides a trailing frame. Losing it zeroes cost reporting for every
			// streamed request, which is the majority of real traffic.
			const usage = chunks
				.map((chunk) => chunk.usage as Record<string, number> | undefined)
				.find((u) => u !== undefined)
			assert(usage !== undefined, `streamed usage must reach the client: ${text.slice(-300)}`)
			assertEquals(usage.prompt_tokens, 12)
			assertEquals(usage.completion_tokens, 9)
			assertEquals(usage.total_tokens, 21)

			// OpenAI clients treat `[DONE]` as end-of-stream; Anthropic has no such
			// sentinel, so the converter must synthesize it or clients hang.
			assert(
				text.trimEnd().endsWith("data: [DONE]"),
				`converted stream must end with the OpenAI sentinel: ${text.slice(-120)}`,
			)

			const requests = upstream.inferenceRequests()
			assertEquals(requests.length, 1)
			assert(requests[0].path.endsWith("/messages"), `wrong endpoint: ${requests[0].path}`)
			// `stream: true` must survive conversion, or the upstream answers with a
			// single buffered JSON body and the client's stream never progresses.
			assertEquals(requests[0].body.stream, true)
		})
	}, { mode: "stream" })
})

Deno.test("anthropic upstream: cache tokens are added into prompt_tokens", async () => {
	await withRig("anthropic-cache", async ({ gw, upstream, key }) => {
		await withDeadline(60_000, "cache token accounting", async () => {
			const res = await openAIChat(gw, key, {
				messages: [{ role: "user", content: "cached prompt" }],
			})
			const body = await res.json()
			assertEquals(
				res.status,
				200,
				`expected 200, got ${res.status}: ${JSON.stringify(body)}`,
			)

			// The two protocols disagree on whether cached input is already counted.
			// Anthropic's `input_tokens` EXCLUDES both cache figures, which are
			// additive; OpenAI's `prompt_tokens` is cache-INCLUSIVE. Copying
			// `input_tokens` straight across therefore under-reports billed input by
			// the entire cached amount — here it would read 10 instead of 60, so a
			// heavily-cached workload would appear almost free.
			assertEquals(body.usage.prompt_tokens, 60)
			assertEquals(body.usage.completion_tokens, 5)
			assertEquals(body.usage.total_tokens, 65)

			// OpenAI reports the cached portion again, for information, under
			// `prompt_tokens_details`. Clients use it to attribute the discount, so
			// it must be the cache-READ figure alone — not the sum, and not the
			// cache-creation tokens, which are billed at full rate.
			assertEquals(body.usage.prompt_tokens_details.cached_tokens, 30)

			assertEquals(upstream.inferenceRequests().length, 1)
		})
	}, { mode: "cache-usage" })
})

Deno.test("anthropic upstream: streamed thinking arrives separately from the answer", async () => {
	await withRig("anthropic-thinking", async ({ gw, upstream, key }) => {
		await withDeadline(60_000, "streamed reasoning passthrough", async () => {
			const res = await openAIChat(gw, key, {
				stream: true,
				messages: [{ role: "user", content: "think first" }],
			})
			assertEquals(res.status, 200)
			const { text, dataLines, error } = await readSse(res)
			assertEquals(error, undefined, `stream must not fail: ${error}`)
			const chunks = sseChunks(dataLines)

			const reasoning = chunks
				.map((chunk) => deltaOf(chunk)?.reasoning_content)
				.filter((piece): piece is string => typeof piece === "string")
				.join("")
			const content = chunks
				.map((chunk) => deltaOf(chunk)?.content)
				.filter((piece): piece is string => typeof piece === "string")
				.join("")

			// Extended thinking is most of what a reasoning model generates and is
			// billed for, so dropping it makes the answer look unexplained and the
			// token count inexplicable.
			assertEquals(reasoning, "let me consider this")
			assertEquals(content, "Hello from an anthropic upstream")

			// The two must stay in separate fields. Concatenating thinking into
			// `content` corrupts the visible answer with the model's scratchpad — the
			// user reads internal deliberation as though it were the reply.
			assert(
				!content.includes("consider this"),
				`reasoning leaked into the visible content: ${content}`,
			)
			assert(
				!reasoning.includes("Hello"),
				`visible content leaked into reasoning: ${reasoning}`,
			)
			// No single frame may carry both, or a client rendering one field at a
			// time still interleaves them.
			for (const chunk of chunks) {
				const delta = deltaOf(chunk)
				if (!delta) continue
				const hasReasoning = typeof delta.reasoning_content === "string" &&
					delta.reasoning_content.length > 0
				const hasContent = typeof delta.content === "string" && delta.content.length > 0
				assert(
					!(hasReasoning && hasContent),
					`a frame must not mix reasoning and content: ${JSON.stringify(delta)}`,
				)
			}

			assert(text.trimEnd().endsWith("data: [DONE]"), "stream must reach its terminal event")
			assertEquals(upstream.inferenceRequests().length, 1)
		})
	}, { mode: "stream-thinking" })
})

Deno.test("anthropic upstream: a both-protocols channel serves each shape natively", async () => {
	await withRig("anthropic-dual", async ({ gw, upstream, key }) => {
		await withDeadline(90_000, "dual-protocol native routing", async () => {
			// An OpenAI-shaped request. The channel offers OpenAI on this origin, so
			// converting to Anthropic would be pointless work that also risks a
			// lossy round trip through a second protocol.
			const oaRes = await openAIChat(gw, key, {
				messages: [{ role: "user", content: "hi" }],
			})
			const oaBody = await oaRes.json()
			assertEquals(oaRes.status, 200, `openai inbound failed: ${JSON.stringify(oaBody)}`)
			assertEquals(oaBody.object, "chat.completion")
			assertEquals(oaBody.choices[0].message.content, "native openai reply")

			const afterOpenAI = upstream.inferenceRequests()
			assertEquals(
				afterOpenAI.length,
				1,
				`expected one upstream call, saw ${afterOpenAI.length}`,
			)
			// The path the upstream saw is the only proof no conversion happened: a
			// converted request is still well-formed and still returns a completion.
			assert(
				afterOpenAI[0].path.endsWith("/chat/completions"),
				`openai inbound must be served natively, went to ${afterOpenAI[0].path}`,
			)

			upstream.reset()

			// An Anthropic-shaped request against the same channel.
			const antRes = await fetch(`${gw.url}/v1/messages`, {
				method: "POST",
				headers: { ...clientHeaders(key), "anthropic-version": "2023-06-01" },
				body: JSON.stringify({
					model: MODEL,
					max_tokens: 64,
					messages: [{ role: "user", content: "hi" }],
				}),
			})
			const antBody = await antRes.json()
			assertEquals(antRes.status, 200, `anthropic inbound failed: ${JSON.stringify(antBody)}`)

			// Native Anthropic shape: `content` blocks and a `stop_reason`, not
			// `choices` and `finish_reason`.
			assertEquals(antBody.type, "message")
			assertEquals(antBody.role, "assistant")
			assertEquals(antBody.content[0].text, "anthropic messages reply")
			assertEquals(antBody.stop_reason, "end_turn")
			assertEquals(antBody.choices, undefined)

			const afterAnthropic = upstream.inferenceRequests()
			assertEquals(
				afterAnthropic.length,
				1,
				`expected one upstream call, saw ${afterAnthropic.length}`,
			)
			assert(
				afterAnthropic[0].path.endsWith("/messages"),
				`anthropic inbound must be served natively, went to ${afterAnthropic[0].path}`,
			)
		})
	}, { openai: true })
})
