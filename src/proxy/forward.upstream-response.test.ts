import { assertEquals, assertExists } from "@std/assert"
import { setCapabilities } from "../store/capabilities.ts"
import { getHealth, upsertChannel } from "../store/channels.ts"
import { KV_KEYS, setKvForTesting } from "../store/kv.ts"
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

Deno.test({
	name: "HTTP 200 negative wrappers are terminal upstream failures and are not replayed",
	permissions: { env: true, read: true, write: true },
	fn: async (t) => {
		const cases: Array<[string, Record<string, unknown>]> = [
			["success false", { success: false, message: "success flag failed" }],
			["ok false", { ok: false, message: "ok flag failed" }],
			["numeric 5xx code", { code: 503, message: "numeric code failed" }],
			["string 4xx code", { code: "429", message: "string code failed" }],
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
					assertEquals(await response.json(), {
						error: "upstream returned an incompatible response",
					})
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
					error: "upstream returned an incompatible response",
				})
				assertEquals((await getHealth(channel.id))?.status, "cooldown")
			} finally {
				globalThis.fetch = originalFetch
				kv.close()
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
