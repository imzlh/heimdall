import { assertEquals, assertExists, assertStringIncludes } from "@std/assert"
import { setCapabilities } from "../store/capabilities.ts"
import { getHealth, upsertChannel } from "../store/channels.ts"
import { KV_KEYS, setKvForTesting } from "../store/kv.ts"
import { getLogSink, type LogSinkRecord, setLogSink } from "../util/log.ts"
import type { ChannelHealth } from "../types/stats.ts"
import type { Channel } from "../types/channel.ts"
import type { EndpointKind, WireProtocol } from "../types/protocol.ts"
import { forwardInference, type ForwardOutcome } from "./forward.ts"
import { parseInbound } from "./request.ts"

const encoder = new TextEncoder()

type InferenceEndpoint = Exclude<EndpointKind, "openai.models" | "anthropic.models">

function endpointPath(endpoint: InferenceEndpoint): string {
	switch (endpoint) {
		case "openai.chat":
			return "/v1/chat/completions"
		case "openai.completions":
			return "/v1/completions"
		case "openai.responses":
			return "/v1/responses"
		case "openai.embeddings":
			return "/v1/embeddings"
		case "openai.images":
			return "/v1/images/generations"
		case "anthropic.messages":
			return "/v1/messages"
	}
}

function inbound(endpoint: InferenceEndpoint, model: string) {
	const parsed = parseInbound({
		method: "POST",
		path: endpointPath(endpoint),
		headers: new Headers({ "content-type": "application/json" }),
		bodyBytes: encoder.encode(JSON.stringify({
			model,
			messages: [{ role: "user", content: "hello" }],
			prompt: "hello",
			input: "hello",
			max_tokens: 16,
		})),
	})
	assertExists(parsed)
	return parsed
}

function makeChannel(
	id: string,
	model: string,
	protocol: WireProtocol,
	priority = 1,
	apiKey = `key-${id}`,
): Channel {
	return {
		id,
		name: id,
		enabled: true,
		priority,
		apiKey,
		compat: protocol === "openai"
			? { openai: { baseUrl: `https://${id}.invalid`, models: [model] } }
			: { anthropic: { baseUrl: `https://${id}.invalid`, models: [model] } },
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	}
}

function endpointCapability(endpoint: InferenceEndpoint): Record<string, boolean> {
	return { [endpoint.slice(endpoint.indexOf(".") + 1)]: true }
}

async function seedEndpoint(
	kv: Deno.Kv,
	channel: Channel,
	endpoint: InferenceEndpoint,
): Promise<void> {
	setKvForTesting(kv)
	await upsertChannel(channel)
	const protocol = endpoint.startsWith("anthropic.") ? "anthropic" : "openai"
	await setCapabilities(channel.id, {
		probedAt: Date.now(),
		[protocol]: {
			reachable: true,
			endpoints: endpointCapability(endpoint),
			models: channel.compat[protocol]?.models,
		},
	})
}

/**
 * Collect the records a forward emits, keeping only the one message under test.
 *
 * Background work elsewhere in the suite (probe loops, health drop reporting)
 * also logs, so filtering by message is what keeps these assertions stable. The
 * previously registered sink is restored rather than cleared: the real file
 * logger installs itself from `configureLogger` and may legitimately own it.
 */
async function recordsFor(msg: string, run: () => Promise<void>): Promise<LogSinkRecord[]> {
	const records: LogSinkRecord[] = []
	const previous = getLogSink()
	setLogSink((record) => {
		if (record.msg.includes(msg)) records.push(record)
	})
	try {
		await run()
	} finally {
		setLogSink(previous)
	}
	return records
}

Deno.test({
	name: "a 200 carrying no completion fails over to a healthy sibling",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const model = "retired-relay-model"
		// The retired relay outranks the working channel, so it is tried first.
		const broken = makeChannel("retired-relay", model, "openai", 100)
		const working = makeChannel("healthy-sibling", model, "openai", 10)
		await seedEndpoint(kv, broken, "openai.chat")
		await seedEndpoint(kv, working, "openai.chat")

		const originalFetch = globalThis.fetch
		const hits: string[] = []
		globalThis.fetch = ((input: string | URL | Request) => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
			hits.push(url)
			// The shape a retired relay actually returns: HTTP 200, no `choices`,
			// no usage, and its own status envelope in place of a completion.
			if (url.includes("retired-relay")) {
				return Promise.resolve(
					Response.json({
						code: 0,
						msg: "该接口未接入公益站独立网关，旧转发链路已关闭",
						data: null,
					}),
				)
			}
			return Promise.resolve(Response.json({
				id: "ok",
				object: "chat.completion",
				choices: [{
					index: 0,
					message: { role: "assistant", content: "hi" },
					finish_reason: "stop",
				}],
				usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
			}))
		}) as typeof fetch
		try {
			const outcomes: ForwardOutcome[] = []
			const response = await forwardInference(inbound("openai.chat", model), {
				onResult: (outcome) => {
					outcomes.push(outcome)
				},
			})
			// A relay answering 200-with-garbage must not fail the request while a
			// healthy channel sits behind it in the ranking.
			assertEquals(response.status, 200)
			assertEquals((await response.json()).choices[0].message.content, "hi")
			assertEquals(hits.length, 2)
			assertEquals(hits[0].includes("retired-relay"), true)
			assertEquals(hits[1].includes("healthy-sibling"), true)
			// The client sees one successful outcome, attributed to the channel that
			// actually served it.
			assertEquals(outcomes.length, 1)
			assertEquals(outcomes[0]?.terminal, "success")
			assertEquals(outcomes[0]?.channelId, "healthy-sibling")
			// The relay is still penalized, and its record carries the upstream's own
			// words so an operator can see why it was skipped.
			const health = await getHealth(broken.id)
			assertEquals(health?.status, "cooldown")
			assertStringIncludes(health?.lastError ?? "", "该接口未接入公益站独立网关")
		} finally {
			globalThis.fetch = originalFetch
			kv.close()
		}
	},
})

Deno.test({
	name:
		"Responses-only routing uploads images on the selected channel and fails over before inference",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const model = "responses-vision-model"
		const unavailable = makeChannel("responses-upload-down", model, "openai", 100)
		const working = makeChannel("responses-upload-ok", model, "openai", 10)
		await seedEndpoint(kv, unavailable, "openai.responses")
		await seedEndpoint(kv, working, "openai.responses")

		const image = btoa(String.fromCharCode(137, 80, 78, 71))
		const request = parseInbound({
			method: "POST",
			path: "/v1/chat/completions",
			headers: new Headers({ "content-type": "application/json" }),
			bodyBytes: encoder.encode(JSON.stringify({
				model,
				messages: [{
					role: "user",
					content: [
						{ type: "text", text: "inspect it" },
						{ type: "image_url", image_url: { url: `data:image/png;base64,${image}` } },
					],
				}],
			})),
		})
		assertExists(request)

		const calls: string[] = []
		const originalFetch = globalThis.fetch
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = new URL(String(input))
			const method = init?.method ?? "GET"
			calls.push(`${method} ${url.host}${url.pathname}`)
			if (url.host === "responses-upload-down.invalid") {
				assertEquals(url.pathname, "/v1/files")
				return Response.json({ error: { message: "file service unavailable" } }, { status: 503 })
			}
			if (method === "POST" && url.pathname === "/v1/files") {
				const form = init?.body as FormData
				assertEquals(form.get("purpose"), "vision")
				const file = form.get("file") as File
				assertEquals([...new Uint8Array(await file.arrayBuffer())], [137, 80, 78, 71])
				return Response.json({ id: "file_route_test" })
			}
			if (method === "POST" && url.pathname === "/v1/responses") {
				const body = JSON.parse(new TextDecoder().decode(init?.body as ArrayBuffer))
				const serialized = JSON.stringify(body)
				assertEquals(serialized.includes("data:image"), false)
				assertEquals(body.input[0].content[1], {
					type: "input_image",
					file_id: "file_route_test",
				})
				return Response.json({
					id: "resp_route_test",
					model,
					output: [{
						type: "message",
						content: [{ type: "output_text", text: "I can see it" }],
					}],
				})
			}
			if (method === "DELETE" && url.pathname === "/v1/files/file_route_test") {
				return Response.json({ id: "file_route_test", deleted: true })
			}
			throw new Error(`unexpected request: ${method} ${url.href}`)
		}) as typeof fetch
		try {
			const response = await forwardInference(request)
			assertEquals(response.status, 200)
			const body = await response.json()
			assertEquals(body.choices[0].message.content, "I can see it")
			assertEquals(calls, [
				"POST responses-upload-down.invalid/v1/files",
				"POST responses-upload-ok.invalid/v1/files",
				"POST responses-upload-ok.invalid/v1/responses",
				"DELETE responses-upload-ok.invalid/v1/files/file_route_test",
			])
		} finally {
			globalThis.fetch = originalFetch
			kv.close()
		}
	},
})

Deno.test({
	name: "a 200 carrying no completion is still a 502 when it is the only channel",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const model = "lone-relay-model"
		const broken = makeChannel("lone-relay", model, "openai")
		await seedEndpoint(kv, broken, "openai.chat")
		const originalFetch = globalThis.fetch
		globalThis.fetch = (() =>
			Promise.resolve(Response.json({ code: 0, msg: "closed", data: null }))) as typeof fetch
		try {
			const outcomes: ForwardOutcome[] = []
			const response = await forwardInference(inbound("openai.chat", model), {
				onResult: (outcome) => {
					outcomes.push(outcome)
				},
			})
			// With nothing to fail over to, the upstream's uselessness is the most
			// accurate answer available — a 503 would imply an exhausted pool.
			assertEquals(response.status, 502)
			assertEquals(outcomes.length, 1)
			assertEquals(outcomes[0]?.terminal, "upstream_error")
			assertEquals(outcomes[0]?.channelId, "lone-relay")
		} finally {
			globalThis.fetch = originalFetch
			kv.close()
		}
	},
})

Deno.test({
	name: "unknown HTTP 200 negative wrappers are terminal failures and are not replayed",
	permissions: { env: true, read: true, write: true },
	fn: async (t) => {
		const cases: Array<[string, Record<string, unknown>]> = [
			["success false", { success: false, message: "success flag failed" }],
			["ok false", { ok: false, message: "ok flag failed" }],
			["failed status", { status: "failed", message: "failed status" }],
			["error status", { status: "ERROR", message: "error status" }],
			["cancelled status", { status: "cancelled", message: "cancelled status" }],
			["canceled status", { status: "canceled", message: "canceled status" }],
		]

		for (const [label, payload] of cases) {
			await t.step(label, async () => {
				const kv = await Deno.openKv(":memory:")
				const model = `wrapper-${label.replaceAll(" ", "-")}`
				const primary = makeChannel("wrapper-primary", model, "openai", 2)
				const fallback = makeChannel("wrapper-fallback", model, "openai", 1)
				await seedEndpoint(kv, primary, "openai.chat")
				await seedEndpoint(kv, fallback, "openai.chat")
				const originalFetch = globalThis.fetch
				let calls = 0
				globalThis.fetch = (() => {
					calls++
					return Promise.resolve(Response.json(payload))
				}) as typeof fetch
				try {
					const outcomes: ForwardOutcome[] = []
					const response = await forwardInference(inbound("openai.chat", model), {
						onResult: (outcome) => {
							outcomes.push(outcome)
						},
					})
					assertEquals(response.status, 502)
					assertEquals(await response.json(), {
						error: {
							message: payload.message,
							type: "upstream_error",
						},
					})
					assertEquals(calls, 1)
					assertEquals(outcomes.map(({ status, terminal }) => ({ status, terminal })), [{
						status: 502,
						terminal: "upstream_error",
					}])
					assertEquals((await getHealth(primary.id))?.status, "cooldown")
					const protocolHealth = await kv.get<ChannelHealth>(
						KV_KEYS.protocolHealth(primary.id, "openai"),
					)
					assertEquals(protocolHealth.value?.status, "cooldown")
					assertEquals(await getHealth(fallback.id), null)
				} finally {
					globalThis.fetch = originalFetch
					kv.close()
				}
			})
		}
	},
})

Deno.test({
	name: "machine-readable retryable HTTP 200 errors can fail over without losing their fallback",
	permissions: { env: true, read: true, write: true },
	fn: async (t) => {
		const cases: Array<[string, Record<string, unknown>]> = [
			["numeric 503", { code: 503, message: "numeric overload" }],
			["string 429", { code: "429", message: "string rate limit" }],
			["OpenAI rate limit", {
				error: { type: "rate_limit_error", message: "OpenAI admission rejected" },
			}],
			["Anthropic overload", {
				type: "error",
				error: { type: "overloaded_error", message: "Anthropic admission rejected" },
			}],
		]

		for (const [label, payload] of cases) {
			await t.step(`${label} reaches a healthy sibling`, async () => {
				const kv = await Deno.openKv(":memory:")
				const model = `retryable-wrapper-${label.replaceAll(" ", "-")}`
				const primary = makeChannel("retryable-wrapper-primary", model, "openai", 2)
				const fallback = makeChannel("retryable-wrapper-fallback", model, "openai", 1)
				await seedEndpoint(kv, primary, "openai.chat")
				await seedEndpoint(kv, fallback, "openai.chat")
				const originalFetch = globalThis.fetch
				let calls = 0
				globalThis.fetch = ((input: RequestInfo | URL) => {
					calls++
					return Promise.resolve(
						new URL(String(input)).hostname.startsWith(primary.id)
							? Response.json(payload)
							: Response.json({
								choices: [{ message: { role: "assistant", content: "fallback served" } }],
							}),
					)
				}) as typeof fetch
				try {
					const response = await forwardInference(inbound("openai.chat", model))
					assertEquals(response.status, 200)
					assertEquals((await response.json()).choices[0].message.content, "fallback served")
					assertEquals(calls, 2)
					assertEquals((await getHealth(primary.id))?.status, "cooldown")
				} finally {
					globalThis.fetch = originalFetch
					kv.close()
				}
			})
		}

		await t.step("the first provider error remains final when every candidate fails", async () => {
			const kv = await Deno.openKv(":memory:")
			const model = "retryable-wrapper-all-fail"
			await seedEndpoint(
				kv,
				makeChannel("retryable-wrapper-first", model, "openai", 2),
				"openai.chat",
			)
			await seedEndpoint(
				kv,
				makeChannel("retryable-wrapper-second", model, "openai", 1),
				"openai.chat",
			)
			const originalFetch = globalThis.fetch
			let calls = 0
			globalThis.fetch = (() => {
				calls++
				return Promise.resolve(Response.json({
					error: { type: "rate_limit_error", message: `rejected-${calls}` },
				}))
			}) as typeof fetch
			try {
				const response = await forwardInference(inbound("openai.chat", model))
				assertEquals(response.status, 502)
				assertEquals((await response.json()).error.message, "rejected-1")
				assertEquals(calls, 2)
			} finally {
				globalThis.fetch = originalFetch
				kv.close()
			}
		})

		for (
			const [label, endpoint, payload] of [
				["usage-bearing", "openai.chat", {
					error: { type: "rate_limit_error", message: "ambiguous after usage" },
					usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
				}],
				["billable image", "openai.images", {
					error: { type: "rate_limit_error", message: "image admission rejected" },
				}],
			] as const
		) {
			await t.step(`${label} errors remain single-attempt`, async () => {
				const kv = await Deno.openKv(":memory:")
				const model = `retryable-wrapper-${label}`
				const id = label.replaceAll(" ", "-")
				await seedEndpoint(kv, makeChannel(`${id}-primary`, model, "openai", 2), endpoint)
				await seedEndpoint(kv, makeChannel(`${id}-fallback`, model, "openai", 1), endpoint)
				const originalFetch = globalThis.fetch
				let calls = 0
				globalThis.fetch = (() => {
					calls++
					return Promise.resolve(Response.json(payload))
				}) as typeof fetch
				try {
					const response = await forwardInference(inbound(endpoint, model))
					assertEquals(response.status, 502)
					assertEquals(calls, 1)
				} finally {
					globalThis.fetch = originalFetch
					kv.close()
				}
			})
		}
	},
})

Deno.test({
	name: "non-stream successes require the endpoint-specific array before conversion",
	permissions: { env: true, read: true, write: true },
	fn: async (t) => {
		const cases: Array<[InferenceEndpoint, string]> = [
			["openai.chat", "choices"],
			["openai.completions", "choices"],
			["openai.responses", "output"],
			["openai.embeddings", "data"],
			["openai.images", "data"],
			["anthropic.messages", "content"],
		]

		for (const [endpoint, field] of cases) {
			await t.step(endpoint, async () => {
				const kv = await Deno.openKv(":memory:")
				const model = `invalid-shape-${endpoint.replace(".", "-")}`
				const protocol = endpoint.startsWith("anthropic.") ? "anthropic" : "openai"
				const channel = makeChannel("invalid-shape", model, protocol)
				await seedEndpoint(kv, channel, endpoint)
				const originalFetch = globalThis.fetch
				let calls = 0
				globalThis.fetch = (() => {
					calls++
					return Promise.resolve(Response.json({ [field]: {} }))
				}) as typeof fetch
				try {
					const outcomes: ForwardOutcome[] = []
					const response = await forwardInference(inbound(endpoint, model), {
						onResult: (outcome) => {
							outcomes.push(outcome)
						},
					})
					assertEquals(response.status, 502)
					// The envelope has to match the protocol the client spoke: an
					// Anthropic SDK looks for the top-level `type: "error"` wrapper and
					// reads nothing from an OpenAI-shaped body.
					assertEquals(
						await response.json(),
						protocol === "anthropic"
							? {
								type: "error",
								error: {
									message: "upstream returned an incompatible response",
									type: "api_error",
								},
							}
							: {
								error: {
									message: "upstream returned an incompatible response",
									type: "upstream_error",
								},
							},
					)
					assertEquals(calls, 1)
					assertEquals(outcomes[0]?.terminal, "upstream_error")
					const health = await getHealth(channel.id)
					assertEquals(health?.status, "cooldown")
					assertEquals(health?.lastError, `upstream response is missing a valid ${field} array`)
				} finally {
					globalThis.fetch = originalFetch
					kv.close()
				}
			})
		}

		await t.step("cross-protocol conversion cannot synthesize a success", async () => {
			const kv = await Deno.openKv(":memory:")
			const model = "invalid-shape-before-conversion"
			const channel = makeChannel("invalid-conversion-shape", model, "anthropic")
			await seedEndpoint(kv, channel, "anthropic.messages")
			const originalFetch = globalThis.fetch
			globalThis.fetch = (() =>
				Promise.resolve(Response.json({ id: "msg_missing_content" }))) as typeof fetch
			try {
				const response = await forwardInference(inbound("openai.chat", model))
				assertEquals(response.status, 502)
				assertEquals(await response.json(), {
					error: {
						message: "upstream returned an incompatible response",
						type: "upstream_error",
					},
				})
				assertEquals((await getHealth(channel.id))?.status, "cooldown")
			} finally {
				globalThis.fetch = originalFetch
				kv.close()
			}
		})

		await t.step("an empty result array is not a completion", async () => {
			const kv = await Deno.openKv(":memory:")
			const model = "empty-result-array"
			const channel = makeChannel("empty-result-array", model, "openai")
			await seedEndpoint(kv, channel, "openai.chat")
			const originalFetch = globalThis.fetch
			globalThis.fetch = (() => Promise.resolve(Response.json({ choices: [] }))) as typeof fetch
			try {
				const response = await forwardInference(inbound("openai.chat", model))
				assertEquals(response.status, 502)
				assertEquals(await response.json(), {
					error: {
						message: "upstream returned an incompatible response",
						type: "upstream_error",
					},
				})
				assertEquals(
					(await getHealth(channel.id))?.lastError,
					"upstream response returned an empty choices array",
				)
			} finally {
				globalThis.fetch = originalFetch
				kv.close()
			}
		})

		await t.step("placeholder result objects are not completions", async (t) => {
			const cases: Array<[InferenceEndpoint, string]> = [
				["openai.chat", "choices"],
				["openai.completions", "choices"],
				["openai.responses", "output"],
				["openai.embeddings", "data"],
				["openai.images", "data"],
				["anthropic.messages", "content"],
			]
			for (const [endpoint, field] of cases) {
				await t.step(endpoint, async () => {
					const kv = await Deno.openKv(":memory:")
					const model = `placeholder-${endpoint.replace(".", "-")}`
					const protocol = endpoint.startsWith("anthropic.") ? "anthropic" : "openai"
					const channel = makeChannel("placeholder-result", model, protocol)
					await seedEndpoint(kv, channel, endpoint)
					const originalFetch = globalThis.fetch
					globalThis.fetch = (() =>
						Promise.resolve(Response.json({ [field]: [{}] }))) as typeof fetch
					try {
						const response = await forwardInference(inbound(endpoint, model))
						assertEquals(response.status, 502)
						assertEquals(
							(await getHealth(channel.id))?.lastError,
							`upstream response returned invalid ${field} items`,
						)
					} finally {
						globalThis.fetch = originalFetch
						kv.close()
					}
				})
			}
		})

		await t.step("known result types require their indispensable payload", async (t) => {
			const cases: Array<[InferenceEndpoint, string, Record<string, unknown>]> = [
				["openai.chat", "choices", { message: {} }],
				["openai.completions", "choices", { text: 42 }],
				["openai.responses", "output", { type: "message" }],
				["openai.embeddings", "data", { embedding: [] }],
				["openai.images", "data", { url: "" }],
				["anthropic.messages", "content", { type: "text" }],
			]
			for (const [endpoint, field, item] of cases) {
				await t.step(endpoint, async () => {
					const kv = await Deno.openKv(":memory:")
					const model = `empty-payload-${endpoint.replace(".", "-")}`
					const protocol = endpoint.startsWith("anthropic.") ? "anthropic" : "openai"
					const channel = makeChannel("empty-result-payload", model, protocol)
					await seedEndpoint(kv, channel, endpoint)
					const originalFetch = globalThis.fetch
					globalThis.fetch = (() =>
						Promise.resolve(Response.json({ [field]: [item] }))) as typeof fetch
					try {
						const response = await forwardInference(inbound(endpoint, model))
						assertEquals(response.status, 502)
						assertEquals(
							(await getHealth(channel.id))?.lastError,
							`upstream response returned invalid ${field} items`,
						)
					} finally {
						globalThis.fetch = originalFetch
						kv.close()
					}
				})
			}
		})
	},
})

Deno.test({
	name: "upstream 4xx responses are safe inbound-protocol JSON envelopes",
	permissions: { env: true, read: true, write: true },
	fn: async (t) => {
		for (const mediaType of ["text/html", "image/svg+xml"]) {
			await t.step(mediaType, async () => {
				const kv = await Deno.openKv(":memory:")
				const model = `unsafe-client-error-${mediaType.replaceAll(/[^a-z]/g, "-")}`
				const channel = makeChannel("unsafe-client-error", model, "openai")
				await seedEndpoint(kv, channel, "openai.chat")
				const originalFetch = globalThis.fetch
				const unsafeBody = "<svg><script>alert('upstream')</script></svg>"
				globalThis.fetch = (() =>
					Promise.resolve(
						new Response(unsafeBody, {
							status: 400,
							headers: { "content-type": mediaType },
						}),
					)) as typeof fetch
				try {
					const response = await forwardInference(inbound("openai.chat", model))
					assertEquals(response.status, 400)
					assertEquals(response.headers.get("content-type"), "application/json")
					assertEquals(response.headers.get("x-content-type-options"), "nosniff")
					const text = await response.text()
					assertEquals(text.includes("<svg>"), false)
					assertEquals(JSON.parse(text), {
						error: {
							message: "upstream rejected the request (HTTP 400)",
							type: "invalid_request_error",
						},
					})
					assertEquals(await getHealth(channel.id), null)
				} finally {
					globalThis.fetch = originalFetch
					kv.close()
				}
			})
		}

		await t.step("Anthropic upstream to OpenAI inbound", async () => {
			const kv = await Deno.openKv(":memory:")
			const model = "cross-protocol-client-error"
			const channel = makeChannel("anthropic-client-error", model, "anthropic")
			await seedEndpoint(kv, channel, "anthropic.messages")
			const originalFetch = globalThis.fetch
			globalThis.fetch = (() =>
				Promise.resolve(
					new Response(
						JSON.stringify({
							type: "error",
							error: { type: "invalid_request_error", message: "bad anthropic request" },
						}),
						{
							status: 400,
							headers: { "content-type": "application/json" },
						},
					),
				)) as typeof fetch
			try {
				const outcomes: ForwardOutcome[] = []
				const response = await forwardInference(inbound("openai.chat", model), {
					onResult: (outcome) => {
						outcomes.push(outcome)
					},
				})
				assertEquals(response.status, 400)
				assertEquals(await response.json(), {
					error: {
						message: "bad anthropic request",
						type: "invalid_request_error",
					},
				})
				assertEquals(outcomes[0]?.terminal, "client_error")
				assertEquals(await getHealth(channel.id), null)
			} finally {
				globalThis.fetch = originalFetch
				kv.close()
			}
		})
	},
})

Deno.test({
	name: "an upstream 4xx reason reaches the operator log while the client envelope stays generic",
	permissions: { env: true, read: true, write: true },
	fn: async (t) => {
		await t.step("vendor msg/code keys the client envelope never shows", async () => {
			const kv = await Deno.openKv(":memory:")
			const model = "vendor-client-error"
			const channel = makeChannel("vendor-client-error", model, "openai")
			await seedEndpoint(kv, channel, "openai.chat")
			const originalFetch = globalThis.fetch
			globalThis.fetch = (() =>
				Promise.resolve(
					new Response(JSON.stringify({ msg: "invalid api key", code: 40001 }), {
						status: 400,
						headers: { "content-type": "application/json" },
					}),
				)) as typeof fetch
			let body = ""
			let status = 0
			try {
				const records = await recordsFor("upstream returned a client error", async () => {
					const response = await forwardInference(inbound("openai.chat", model))
					status = response.status
					body = await response.text()
				})

				// The whole point: the one detail that identifies the failure must be
				// somewhere an operator can read it.
				assertEquals(records.length, 1)
				assertEquals(records[0].level, "warn")
				assertEquals(records[0].meta?.channel, channel.id)
				assertEquals(records[0].meta?.status, 400)
				assertEquals(records[0].meta?.upstreamMessage, "invalid api key")
				assertEquals(records[0].meta?.upstreamCode, "40001")

				// ...while the client still gets the bounded, generic envelope. Vendor
				// keys are not promoted into a client-visible message.
				assertEquals(status, 400)
				assertEquals(JSON.parse(body), {
					error: {
						message: "upstream rejected the request (HTTP 400)",
						type: "invalid_request_error",
					},
				})
				assertEquals(await getHealth(channel.id), null)
			} finally {
				globalThis.fetch = originalFetch
				kv.close()
			}
		})

		await t.step("logged reason is redacted and length-bounded", async () => {
			const kv = await Deno.openKv(":memory:")
			const model = "vendor-client-error-bounded"
			const channel = makeChannel("vendor-client-error-bounded", model, "openai")
			await seedEndpoint(kv, channel, "openai.chat")
			const originalFetch = globalThis.fetch
			const leaked = "sk-upstream-secret-value"
			const providerMessage = `credential ${leaked} rejected: ${"x".repeat(3_000)}`
			globalThis.fetch = (() =>
				Promise.resolve(
					new Response(JSON.stringify({ msg: providerMessage, error_code: "E_AUTH_9001" }), {
						status: 400,
						headers: { "content-type": "application/json" },
					}),
				)) as typeof fetch
			let body = ""
			try {
				const records = await recordsFor("upstream returned a client error", async () => {
					const response = await forwardInference(inbound("openai.chat", model))
					body = await response.text()
				})

				assertEquals(records.length, 1)
				const logged = records[0].meta?.upstreamMessage
				assertEquals(typeof logged, "string")
				const reason = logged as string
				// An untrusted body is masked and capped exactly like the HTTP 200 path.
				assertEquals(reason.includes(leaked), false)
				assertStringIncludes(reason, "[redacted]")
				assertStringIncludes(reason, "...(+")
				assertEquals(reason.slice(0, reason.indexOf("...(+")).length, 200)
				assertEquals(records[0].meta?.upstreamCode, "E_AUTH_9001")

				// The client envelope neither grows nor leaks with the body.
				assertEquals(body.includes(leaked), false)
				assertEquals(JSON.parse(body), {
					error: {
						message: "upstream rejected the request (HTTP 400)",
						type: "invalid_request_error",
					},
				})
			} finally {
				globalThis.fetch = originalFetch
				kv.close()
			}
		})
	},
})

Deno.test({
	name: "the HTTP 200 status-envelope reason still reaches the operator log",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		const model = "status-envelope-reason"
		const channel = makeChannel("status-envelope-reason", model, "openai")
		await seedEndpoint(kv, channel, "openai.chat")
		const originalFetch = globalThis.fetch
		// The exact production body: an upstream that retired a forwarding route and
		// says so under `msg`, with HTTP 200 and no completion in sight.
		const reason = "该接口未接入公益站独立网关，旧转发链路已关闭"
		globalThis.fetch = (() =>
			Promise.resolve(
				new Response(JSON.stringify({ code: 0, msg: reason, data: null }), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
			)) as typeof fetch
		let body = ""
		try {
			const records = await recordsFor("upstream response had no result array", async () => {
				const response = await forwardInference(inbound("openai.chat", model))
				assertEquals(response.status, 502)
				body = await response.text()
			})

			assertEquals(records.length, 1)
			assertEquals(records[0].meta?.upstreamMessage, reason)
			assertEquals(records[0].meta?.upstreamCode, "0")

			// The upstream's envelope is not the gateway's error contract.
			assertEquals(body.includes(reason), false)
			assertEquals(body.includes('"msg"'), false)
			assertEquals(JSON.parse(body), {
				error: { message: "upstream returned an incompatible response", type: "upstream_error" },
			})
		} finally {
			globalThis.fetch = originalFetch
			kv.close()
		}
	},
})

Deno.test({
	name: "upstream messages redact channel credentials before responses and health writes",
	permissions: { env: true, read: true, write: true },
	fn: async (t) => {
		for (const status of [200, 400]) {
			await t.step(`HTTP ${status}`, async () => {
				const kv = await Deno.openKv(":memory:")
				const model = `redacted-message-${status}`
				const secret = "sk-upstream-secret"
				const channel = makeChannel("redacted-message", model, "openai", 1, secret)
				await seedEndpoint(kv, channel, "openai.chat")
				const originalFetch = globalThis.fetch
				const providerMessage = `credential ${secret} rejected: ${"x".repeat(3_000)}`
				globalThis.fetch = (() =>
					Promise.resolve(
						new Response(
							JSON.stringify(
								status === 200
									? { success: false, message: providerMessage }
									: { error: { message: providerMessage } },
							),
							{
								status,
								headers: { "content-type": "application/json" },
							},
						),
					)) as typeof fetch
				try {
					const response = await forwardInference(inbound("openai.chat", model))
					assertEquals(response.status, status === 200 ? 502 : 400)
					const body = await response.text()
					assertEquals(body.includes(secret), false)
					const parsed = JSON.parse(body) as { error: { message: string } }
					assertEquals(parsed.error.message.includes("[REDACTED]"), true)
					assertEquals(parsed.error.message.length, 2_048)
					const health = await getHealth(channel.id)
					if (status === 200) {
						assertEquals(health?.status, "cooldown")
						assertEquals(health?.lastError?.includes(secret), false)
						assertEquals(health?.lastError?.includes("[REDACTED]"), true)
						assertEquals(health?.lastError?.length, 2_048)
					} else {
						assertEquals(health, null)
					}
				} finally {
					globalThis.fetch = originalFetch
					kv.close()
				}
			})
		}
	},
})
