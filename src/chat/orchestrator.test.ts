import {
	assert,
	assertEquals,
	assertExists,
	assertRejects,
	assertStringIncludes,
} from "@std/assert"
import type { ChatServerEvent } from "../types/chat.ts"
import type { ForwardHooks } from "../proxy/forward.ts"
import type { Usage } from "../types/stats.ts"
import {
	type ChatForwarder,
	isForbiddenGeneratedImageAddress,
	isSafeGeneratedImageUrl,
	validateGeneratedImageUrl,
} from "./orchestrator.ts"
import { setKvForTesting } from "../store/kv.ts"
import { getDailyStats } from "../store/stats.ts"
import { clearRecentRequests } from "../services/logger.ts"
import { relayWithUsage } from "../streaming/pump.ts"

async function freshStore(): Promise<{ dir: string; kv: Deno.Kv }> {
	const { initChatStore, resetChatStoreForTesting } = await import("../store/chat.ts")
	resetChatStoreForTesting()
	const dir = await Deno.makeTempDir()
	await initChatStore({
		dbPath: `${dir}/chat.sqlite3`,
		filesDir: `${dir}/files`,
	})
	const kv = await Deno.openKv(":memory:")
	setKvForTesting(kv)
	clearRecentRequests()
	return { dir, kv }
}

async function cleanupStore(dir: string, kv: Deno.Kv): Promise<void> {
	const { resetChatStoreForTesting } = await import("../store/chat.ts")
	const { drainStatsSinkForTesting } = await import("../proxy/stats-hooks.ts")
	// Stats writes are fire-and-forget; let them land before closing the KV so a
	// late write cannot hit a closed resource and leak into another test.
	await drainStatsSinkForTesting()
	resetChatStoreForTesting()
	kv.close()
	await Deno.remove(dir, { recursive: true })
}

/**
 * Stats are persisted fire-and-forget, so a fixed sleep is load-sensitive: under
 * full-suite parallelism the sink may not have flushed yet. Poll until the
 * expected request count lands (or a generous deadline expires) so the assertion
 * describes the intent rather than a timing guess.
 */
async function waitForDailyStats(
	predicate: (counters: Awaited<ReturnType<typeof getDailyStats>>["counters"]) => boolean,
	timeoutMs = 5_000,
): Promise<Awaited<ReturnType<typeof getDailyStats>>> {
	const deadline = Date.now() + timeoutMs
	let latest = await getDailyStats()
	while (!predicate(latest.counters) && Date.now() < deadline) {
		await new Promise((r) => setTimeout(r, 10))
		latest = await getDailyStats()
	}
	return latest
}

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	})
}

function sseResponse(chunks: string[]): Response {
	const body = chunks
		.map((text) => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`)
		.join("") + "data: [DONE]\n\n"
	return new Response(body, {
		headers: { "content-type": "text/event-stream" },
	})
}

/** Fake upstream that relays SSE through `relayWithUsage` and fires forward hooks (real stats path). */
function sseForwarderWithUsage(
	chunks: string[],
	usage: Usage,
	requestedModel = "m",
): ChatForwarder {
	return async (_inbound, hooks?: ForwardHooks) => {
		const frames = chunks
			.map((text) => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`)
			.join("") +
			`data: ${
				JSON.stringify({
					choices: [],
					usage: {
						prompt_tokens: usage.promptTokens,
						completion_tokens: usage.completionTokens,
						total_tokens: usage.totalTokens,
					},
				})
			}\n\n` +
			"data: [DONE]\n\n"
		const upstream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(frames))
				controller.close()
			},
		})
		const out = relayWithUsage(upstream, {
			onComplete: async (sniffed, reason) => {
				await hooks?.onResult?.({
					channelId: "ch-test",
					channelName: "TestChannel",
					requestedModel,
					upstreamProtocol: "openai",
					stream: true,
					status: reason === "complete" ? 200 : 502,
					terminal: reason === "complete"
						? "success"
						: reason === "cancel"
						? "client_cancel"
						: "upstream_error",
					usage: sniffed ?? usage,
				})
			},
		})
		return new Response(out, { headers: { "content-type": "text/event-stream" } })
	}
}

function jsonForwarderWithUsage(body: unknown, usage?: Usage, requestedModel = "m"): ChatForwarder {
	return async (_inbound, hooks?: ForwardHooks) => {
		await hooks?.onResult?.({
			channelId: "ch-test",
			channelName: "TestChannel",
			requestedModel,
			upstreamProtocol: "openai",
			stream: false,
			status: 200,
			terminal: "success",
			usage,
		})
		return jsonResponse(body)
	}
}

function eventsOfType<T extends ChatServerEvent["type"]>(
	events: ChatServerEvent[],
	type: T,
): Array<Extract<ChatServerEvent, { type: T }>> {
	return events.filter((event): event is Extract<ChatServerEvent, { type: T }> =>
		event.type === type
	)
}

function bodyJson(inbound: Parameters<ChatForwarder>[0]): Record<string, unknown> {
	return JSON.parse(new TextDecoder().decode(inbound.bodyBytes ?? new Uint8Array())) as Record<
		string,
		unknown
	>
}

Deno.test("generated image URLs reject obvious local-network targets", () => {
	assertEquals(isSafeGeneratedImageUrl("https://cdn.example.com/image.png"), true)
	assertEquals(isSafeGeneratedImageUrl("http://cdn.example.com/image.png"), false)
	assertEquals(isSafeGeneratedImageUrl("https://localhost/image.png"), false)
	assertEquals(isSafeGeneratedImageUrl("https://127.0.0.1/image.png"), false)
	assertEquals(isSafeGeneratedImageUrl("https://169.254.169.254/latest/meta-data"), false)
	assertEquals(isSafeGeneratedImageUrl("https://[::ffff:127.0.0.1]/image.png"), false)
	assertEquals(isForbiddenGeneratedImageAddress("fc00::1"), true)
	assertEquals(isForbiddenGeneratedImageAddress("2606:4700:4700::1111"), false)
})

Deno.test("generated image URL DNS validation rejects hostnames resolving to private IPs", async () => {
	await assertRejects(
		() =>
			validateGeneratedImageUrl(
				"https://cdn.example/image.png",
				async (_hostname, type) => type === "A" ? ["10.0.0.8"] : [],
			),
		Error,
		"disallowed address",
	)
	const url = await validateGeneratedImageUrl(
		"https://cdn.example/image.png",
		async (_hostname, type) => type === "A" ? ["203.1.2.3"] : [],
	)
	assertEquals(url.hostname, "cdn.example")
})

Deno.test({
	name: "forwardV1ChatMessage: rejects invalid lightweight messages payload",
	permissions: { env: true, ffi: true, read: true },
	fn: async () => {
		const { forwardV1ChatMessage } = await import("./orchestrator.ts")
		const res = await forwardV1ChatMessage({ messages: [] })
		assertEquals(res.status, 400)
		const body = await res.json()
		assertEquals(body.error.type, "invalid_request_error")
	},
})

Deno.test({
	name: "forwardV1ChatMessage: forwards lightweight messages payload through chat completions",
	permissions: { env: true, ffi: true, read: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		let captured: unknown
		const orchestrator = new ChatOrchestrator(async (inbound) => {
			assertEquals(inbound.endpoint, "openai.chat")
			captured = bodyJson(inbound)
			return jsonResponse({ ok: true })
		})

		const res = await orchestrator.forwardV1ChatMessage({
			model: "m",
			messages: [{ role: "user", content: "hi" }],
			stream: true,
		})
		assertEquals(res.status, 200)
		const got = captured as Record<string, unknown>
		assertEquals(got.model, "m")
		assertEquals(got.stream, true)
	},
})

Deno.test({
	name: "sendChatMessage: rejects empty user messages before persistence",
	permissions: { env: true, ffi: true, read: true },
	fn: async () => {
		const { sendChatMessage } = await import("./orchestrator.ts")
		await assertRejects(
			() => sendChatMessage({ model: "m", text: "" }, () => {}),
			Error,
			"message is empty",
		)
	},
})

Deno.test("sendChatMessage: rejects a missing model instead of fabricating one", async () => {
	const { sendChatMessage } = await import("./orchestrator.ts")
	await assertRejects(
		() => sendChatMessage({ model: "", text: "hi" }, () => {}),
		Error,
		"model is required",
	)
})

Deno.test({
	name: "sendChatMessage: rejects image mode without prompt before persistence",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { sendChatMessage } = await import("./orchestrator.ts")
		const { createChatAsset } = await import("../store/chat.ts")
		const { dir, kv } = await freshStore()
		try {
			const asset = await createChatAsset({
				bytes: new Uint8Array([1]),
				mime: "image/png",
				name: "input.png",
			})
			await assertRejects(
				() =>
					sendChatMessage({ model: "m", mode: "image", text: "", assetIds: [asset.id] }, () => {}),
				Error,
				"image prompt is required",
			)
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "sendChatMessage: rejects missing assets before creating messages",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { createChatConversation, getChatConversationDetail } = await import("../store/chat.ts")
		const { dir, kv } = await freshStore()
		try {
			const conv = createChatConversation({ model: "m" })
			const orchestrator = new ChatOrchestrator(async () => jsonResponse({ ok: true }))
			await assertRejects(
				() =>
					orchestrator.send({
						conversationId: conv.id,
						model: "m",
						text: "look",
						assetIds: ["asset_missing"],
					}, () => {}),
				Error,
				"asset not found",
			)
			assertEquals(getChatConversationDetail(conv.id)?.messages.length, 0)
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "sendChatMessage: streams text deltas and persists final assistant message",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { getChatConversationDetail } = await import("../store/chat.ts")
		const { dir, kv } = await freshStore()
		try {
			const events: ChatServerEvent[] = []
			const orchestrator = new ChatOrchestrator(async () => sseResponse(["hel", "lo"]))

			await orchestrator.send({ model: "m", text: "hi" }, (event) => {
				events.push(event)
			})

			const conv = eventsOfType(events, "conversation")[0]?.conversation
			assertExists(conv)
			const detail = getChatConversationDetail(conv.id)
			assertExists(detail)
			assertEquals(eventsOfType(events, "delta").map((e) => e.text), ["hel", "lo"])
			assertEquals(detail.messages.map((m) => m.role), ["user", "assistant"])
			assertEquals(detail.messages[1].status, "complete")
			assertEquals(detail.messages[1].content, [{ type: "text", text: "hello" }])
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "sendChatMessage: accepts CRLF SSE and a final frame without a blank line",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { getChatConversationDetail } = await import("../store/chat.ts")
		const { dir, kv } = await freshStore()
		try {
			const first = JSON.stringify({ choices: [{ delta: { content: "A" } }] })
			const last = JSON.stringify({ choices: [{ delta: { content: "B" } }] })
			const orchestrator = new ChatOrchestrator(() =>
				Promise.resolve(
					new Response(`data: ${first}\r\n\r\ndata: ${last}`, {
						headers: { "content-type": "text/event-stream" },
					}),
				)
			)
			const events: ChatServerEvent[] = []
			await orchestrator.send({ model: "m", text: "hi" }, (event) => {
				events.push(event)
			})
			const conv = eventsOfType(events, "conversation")[0]?.conversation
			assertExists(conv)
			assertEquals(getChatConversationDetail(conv.id)?.messages[1].content, [{
				type: "text",
				text: "AB",
			}])
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "sendChatMessage: uploaded image assets become OpenAI image_url data URLs",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { createChatAsset } = await import("../store/chat.ts")
		const { dir, kv } = await freshStore()
		try {
			const asset = await createChatAsset({
				bytes: new Uint8Array([1, 2, 3]),
				mime: "image/png",
				name: "input.png",
			})
			let captured: unknown
			const orchestrator = new ChatOrchestrator(async (inbound) => {
				captured = bodyJson(inbound)
				return jsonResponse({ choices: [{ message: { content: "seen" } }] })
			})

			await orchestrator.send({ model: "m", text: "look", assetIds: [asset.id] }, () => {})

			const messages = (captured as Record<string, unknown>).messages as Array<{
				role: string
				content: unknown
			}>
			const user = messages.find((m) => m.role === "user")
			assertExists(user)
			const content = user.content as Array<{ type: string; image_url?: { url: string } }>
			assert(
				content.some((part) =>
					part.type === "image_url" && part.image_url?.url.startsWith("data:image/png;base64,")
				),
			)
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "sendChatMessage: image generation stores generated asset on assistant message",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { getChatConversationDetail, readChatAsset } = await import(
			"../store/chat.ts"
		)
		const { dir, kv } = await freshStore()
		try {
			const png = btoa(String.fromCharCode(...new Uint8Array([137, 80, 78, 71])))
			const events: ChatServerEvent[] = []
			const orchestrator = new ChatOrchestrator(async (inbound) => {
				assertEquals(inbound.endpoint, "openai.images")
				return jsonResponse({ data: [{ b64_json: png }] })
			})

			await orchestrator.send(
				{ model: "m", mode: "image", imageModel: "img", text: "draw" },
				(event) => {
					events.push(event)
				},
			)

			const assetEvent = eventsOfType(events, "asset")[0]
			assertExists(assetEvent)
			const stored = await readChatAsset(assetEvent.asset.id)
			assertExists(stored)
			const conv = eventsOfType(events, "conversation")[0]?.conversation
			assertExists(conv)
			const detail = getChatConversationDetail(conv.id)
			assertEquals(detail?.messages[1].content.at(-1)?.type, "asset")
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "sendChatMessage: asset-only assistant turns stay in next-completion history",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const {
			addChatMessage,
			createChatAsset,
			createChatConversation,
		} = await import("../store/chat.ts")
		const { dir, kv } = await freshStore()
		try {
			const conv = createChatConversation({ model: "m" })
			const asset = await createChatAsset({
				bytes: new Uint8Array([1, 2, 3, 4]),
				mime: "image/png",
				name: "gen.png",
				kind: "generated_image",
			})
			addChatMessage({
				conversationId: conv.id,
				role: "user",
				content: [{ type: "text", text: "draw a cat" }],
			})
			// Complete assistant with image asset only (no text) — previously dropped.
			addChatMessage({
				conversationId: conv.id,
				role: "assistant",
				status: "complete",
				content: [{
					type: "asset",
					assetId: asset.id,
					kind: asset.kind,
					mime: asset.mime,
					name: asset.name,
					url: asset.url,
				}],
			})

			let captured: unknown
			const orchestrator = new ChatOrchestrator(async (inbound) => {
				captured = bodyJson(inbound)
				return jsonResponse({ choices: [{ message: { content: "ok" } }] })
			})
			await orchestrator.send(
				{ conversationId: conv.id, model: "m", text: "thanks" },
				() => {},
			)

			const messages = (captured as { messages: Array<{ role: string; content: unknown }> })
				.messages
			const assistants = messages.filter((m) => m.role === "assistant")
			assert(
				assistants.length >= 1,
				"expected prior asset-only assistant turn in outbound history",
			)
			const prior = assistants[0]
			assertEquals(typeof prior.content, "string")
			assert(
				String(prior.content).length > 0,
				"asset-only assistant must emit non-empty stand-in content",
			)
			// Role order: user (draw) → assistant (placeholder) → user (thanks)
			const roles = messages.filter((m) => m.role !== "system").map((m) => m.role)
			assertEquals(roles.slice(0, 3), ["user", "assistant", "user"])
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "sendChatMessage: finalized stale streaming partial text re-enters history",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const {
			addChatMessage,
			createChatConversation,
			finalizeStaleStreamingMessages,
			getChatMessage,
		} = await import("../store/chat.ts")
		const { dir, kv } = await freshStore()
		try {
			const conv = createChatConversation({ model: "m" })
			addChatMessage({
				conversationId: conv.id,
				role: "user",
				content: [{ type: "text", text: "hello" }],
			})
			const stuck = addChatMessage({
				conversationId: conv.id,
				role: "assistant",
				status: "streaming",
				content: [{ type: "text", text: "partial reply" }],
			})
			// Shipped recovery: force-finalize abandoned streams (age-gated path
			// is covered in store tests; force exercises the same status flip).
			finalizeStaleStreamingMessages(conv.id, { force: true })
			assertEquals(getChatMessage(stuck.id)?.status, "complete")

			let captured: unknown
			const orchestrator = new ChatOrchestrator(async (inbound) => {
				captured = bodyJson(inbound)
				return jsonResponse({ choices: [{ message: { content: "next" } }] })
			})
			await orchestrator.send(
				{ conversationId: conv.id, model: "m", text: "continue" },
				() => {},
			)

			const messages = (captured as { messages: Array<{ role: string; content: unknown }> })
				.messages
			const assistantTexts = messages
				.filter((m) => m.role === "assistant")
				.map((m) => m.content)
			assert(
				assistantTexts.some((c) => c === "partial reply"),
				`expected partial text in history, got ${JSON.stringify(assistantTexts)}`,
			)
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "sendChatMessage: image mode uses the selected model when no override is set",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { dir, kv } = await freshStore()
		try {
			const png = btoa(String.fromCharCode(...new Uint8Array([137, 80, 78, 71])))
			let forwardedModel = ""
			const orchestrator = new ChatOrchestrator(async (inbound) => {
				forwardedModel = String(bodyJson(inbound).model ?? "")
				return jsonResponse({ data: [{ b64_json: png }] })
			})

			await orchestrator.send(
				{ model: "grok-4.5", mode: "image", text: "draw" },
				() => {},
			)

			assertEquals(forwardedModel, "grok-4.5")
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "sendChatMessage: upstream errors are persisted as assistant error messages",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { getChatConversationDetail } = await import("../store/chat.ts")
		const { dir, kv } = await freshStore()
		try {
			const events: ChatServerEvent[] = []
			const orchestrator = new ChatOrchestrator(async () =>
				new Response("bad upstream", { status: 502 })
			)

			await orchestrator.send({ model: "m", text: "hi" }, (event) => {
				events.push(event)
			})

			const errorEvent = eventsOfType(events, "error")[0]
			assertExists(errorEvent)
			assertEquals(errorEvent.message, "bad upstream")
			const conv = eventsOfType(events, "conversation")[0]?.conversation
			assertExists(conv)
			const detail = getChatConversationDetail(conv.id)
			assertEquals(detail?.messages[1].status, "error")
			assertEquals(detail?.messages[1].content, [{ type: "error", message: "bad upstream" }])
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "sendChatMessage: a provider error after a delta is not persisted as success",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { getChatConversationDetail } = await import("../store/chat.ts")
		const { dir, kv } = await freshStore()
		try {
			let cancelCount = 0
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new TextEncoder().encode(
						'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n' +
							'data: {"error":{"type":"rate_limit","message":"quota exhausted"}}\n\n',
					))
				},
				cancel() {
					cancelCount++
				},
			})
			const orchestrator = new ChatOrchestrator(async () =>
				new Response(stream, { headers: { "content-type": "text/event-stream" } })
			)
			const events: ChatServerEvent[] = []
			await orchestrator.send({ model: "m", text: "hi" }, (event) => {
				events.push(event)
			})

			assertEquals(eventsOfType(events, "delta").map((event) => event.text), ["partial"])
			const error = eventsOfType(events, "error")[0]
			assertExists(error)
			assertStringIncludes(error.message, "quota exhausted")
			assertEquals(eventsOfType(events, "stopped").length, 0)
			assertEquals(cancelCount, 1)
			const conversation = eventsOfType(events, "conversation")[0]?.conversation
			assertExists(conversation)
			const assistant = getChatConversationDetail(conversation.id)?.messages[1]
			assertEquals(assistant?.status, "error")
			assertEquals(
				assistant?.content[0]?.type === "error" &&
					assistant.content[0].message.includes("quota exhausted"),
				true,
			)
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "sendChatMessage: abort stops a streaming run and preserves partial text",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { getChatConversationDetail } = await import("../store/chat.ts")
		const { dir, kv } = await freshStore()
		try {
			// Same ownership as the WebSocket stop path: client/API only aborts;
			// orchestrator is the sole emitter of terminal `stopped` + store finalize.
			// Hang after first delta so abort fires while blocked on reader.read()
			// (cancel → done:true must still surface as AbortError → stopped, not done).
			const aborter = new AbortController()
			const events: ChatServerEvent[] = []
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(
						new TextEncoder().encode(
							`data: ${JSON.stringify({ choices: [{ delta: { content: "partial" } }] })}\n\n`,
						),
					)
					// Do not close — next read stays pending until abort cancels the body.
				},
				cancel() {},
			})
			const orchestrator = new ChatOrchestrator(async () =>
				new Response(stream, { headers: { "content-type": "text/event-stream" } })
			)

			const sendPromise = orchestrator.send(
				{ model: "m", text: "hi" },
				(event) => {
					events.push(event)
					// Abort after the delta handler returns so parse is blocked on next read.
					if (event.type === "delta") {
						setTimeout(() => aborter.abort(), 5)
					}
				},
				{ signal: aborter.signal },
			)
			await sendPromise

			const stopped = eventsOfType(events, "stopped")
			assertEquals(stopped.length, 1, "exactly one terminal stopped event")
			assertExists(stopped[0].message, "stopped must carry finalized message")
			assertEquals(stopped[0].message?.status, "complete")
			assertEquals(stopped[0].message?.content, [{ type: "text", text: "partial" }])
			// No empty early terminal, no done after stop
			assertEquals(eventsOfType(events, "done").length, 0)

			const conv = eventsOfType(events, "conversation")[0]?.conversation
			assertExists(conv)
			const detail = getChatConversationDetail(conv.id)
			assertEquals(detail?.messages[1].status, "complete")
			assertEquals(detail?.messages[1].status !== "streaming", true)
			assertEquals(detail?.messages[1].content, [{ type: "text", text: "partial" }])
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "sendChatMessage: records request counters and token usage into stats store",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { dir, kv } = await freshStore()
		try {
			const usage = { promptTokens: 11, completionTokens: 7, totalTokens: 18 }
			const orchestrator = new ChatOrchestrator(
				sseForwarderWithUsage(["hel", "lo"], usage, "stats-model"),
			)
			const events: ChatServerEvent[] = []
			await orchestrator.send({ model: "stats-model", text: "hi" }, (e) => {
				events.push(e)
			})
			// Drain stream consumer so onComplete / recordStat finish.
			const daily = await waitForDailyStats((c) => c.requests >= 1 && c.totalTokens >= 18)
			assertEquals(daily.counters.requests, 1)
			assertEquals(daily.counters.successes, 1)
			assertEquals(daily.counters.promptTokens, 11)
			assertEquals(daily.counters.completionTokens, 7)
			assertEquals(daily.counters.totalTokens, 18)
			const deltas = eventsOfType(events, "delta").map((e) => e.text)
			assertEquals(deltas, ["hel", "lo"])
			assertEquals(deltas.join(""), "hello")
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name:
		"sendChatMessage: final stored text equals single concatenation of deltas (no double-append)",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { getChatConversationDetail } = await import("../store/chat.ts")
		const { dir, kv } = await freshStore()
		try {
			const parts = ["The ", "quick ", "brown ", "fox"]
			const events: ChatServerEvent[] = []
			const orchestrator = new ChatOrchestrator(async () => sseResponse(parts))
			await orchestrator.send({ model: "m", text: "hi" }, (e) => {
				events.push(e)
			})
			const deltas = eventsOfType(events, "delta").map((e) => e.text)
			const expected = parts.join("")
			assertEquals(deltas.join(""), expected)
			assertEquals(deltas.join(""), expected) // not expected+expected
			const conv = eventsOfType(events, "conversation")[0]?.conversation
			assertExists(conv)
			const detail = getChatConversationDetail(conv.id)
			assertEquals(detail?.messages[1].content, [{ type: "text", text: expected }])
			// Explicit anti-regression: doubled content must not appear.
			assert(detail?.messages[1].content[0].type === "text")
			const stored = (detail!.messages[1].content[0] as { text: string }).text
			assertEquals(stored.includes(expected + expected), false)
			assertEquals(stored, expected)
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "forwardV1ChatMessage: records stats for successful lightweight completions",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { dir, kv } = await freshStore()
		try {
			const usage = { promptTokens: 4, completionTokens: 6, totalTokens: 10 }
			const orchestrator = new ChatOrchestrator(
				jsonForwarderWithUsage(
					{ choices: [{ message: { content: "ok" } }] },
					usage,
					"lite-model",
				),
			)
			const res = await orchestrator.forwardV1ChatMessage({
				model: "lite-model",
				messages: [{ role: "user", content: "hi" }],
				stream: false,
			})
			assertEquals(res.status, 200)
			const daily = await waitForDailyStats((c) => c.requests >= 1 && c.totalTokens >= 10)
			assertEquals(daily.counters.requests, 1)
			assertEquals(daily.counters.successes, 1)
			assertEquals(daily.counters.totalTokens, 10)
			assertEquals(daily.counters.promptTokens, 4)
			assertEquals(daily.counters.completionTokens, 6)
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "chat error responses do not wait for stalled stats persistence",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { dir, kv } = await freshStore()
		let releaseStats!: () => void
		const statsGate = new Promise<void>((resolve) => {
			releaseStats = resolve
		})
		const atomic = {
			check() {
				return atomic
			},
			set() {
				return atomic
			},
			commit() {
				return Promise.resolve({ ok: true, versionstamp: "test" })
			},
		}
		const stalledKv = {
			async get(key: Deno.KvKey) {
				await statsGate
				return { key, value: null, versionstamp: null }
			},
			atomic() {
				return atomic
			},
		} as unknown as Deno.Kv
		setKvForTesting(stalledKv)

		const pending: Promise<unknown>[] = []
		const withinDeadline = async <T>(promise: Promise<T>): Promise<T> => {
			pending.push(promise)
			let timer: ReturnType<typeof setTimeout> | undefined
			try {
				return await Promise.race([
					promise,
					new Promise<never>((_, reject) => {
						timer = setTimeout(() => reject(new Error("chat response waited for stats")), 500)
					}),
				])
			} finally {
				if (timer) clearTimeout(timer)
			}
		}

		try {
			const upstreamFailure = () => Promise.resolve(jsonResponse({ error: "unavailable" }, 503))
			const orchestrator = new ChatOrchestrator(upstreamFailure)
			await withinDeadline(orchestrator.send({ model: "text-m", text: "hi" }, () => {}))
			await withinDeadline(
				orchestrator.send({ model: "image-m", text: "draw", mode: "image" }, () => {}),
			)
			const res = await withinDeadline(orchestrator.forwardV1ChatMessage({
				model: "lite-m",
				messages: [{ role: "user", content: "hi" }],
			}))
			assertEquals(res.status, 503)
		} finally {
			releaseStats()
			await Promise.allSettled(pending)
			await new Promise((resolve) => setTimeout(resolve, 0))
			setKvForTesting(kv)
			await cleanupStore(dir, kv)
		}
	},
})
