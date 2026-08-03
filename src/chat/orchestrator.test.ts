import {
	assert,
	assertEquals,
	assertExists,
	assertRejects,
	assertStringIncludes,
} from "@std/assert"
import type { ChatContentPart, ChatServerEvent } from "../types/chat.ts"
import type { ForwardHooks } from "../proxy/forward.ts"
import type { Usage } from "../types/stats.ts"
import {
	type ChatForwarder,
	downloadGeneratedImageUrlForTesting,
	isForbiddenGeneratedImageAddress,
	isSafeGeneratedImageUrl,
	type PinnedConnection,
	validateGeneratedImageUrl,
} from "./orchestrator.ts"
import { setKvForTesting } from "../store/kv.ts"
import { getDailyStats } from "../store/stats.ts"
import { clearRecentRequests } from "../services/logger.ts"
import { relayWithUsage } from "../streaming/pump.ts"

async function freshStore(): Promise<{ dir: string; kv: Deno.Kv }> {
	const { initChatStore, resetChatStoreForTesting } = await import("../store/chat.ts")
	const { invalidateModelCatalog } = await import("../core/models/discovery.ts")
	resetChatStoreForTesting()
	const dir = await Deno.makeTempDir()
	await initChatStore({
		dbPath: `${dir}/chat.sqlite3`,
		filesDir: `${dir}/files`,
	})
	const kv = await Deno.openKv(":memory:")
	setKvForTesting(kv)
	// The model catalog is a process-wide TTL cache, so a catalog another test
	// built would otherwise decide whether this run is offered the image tool.
	invalidateModelCatalog()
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

/** Raw SSE frames, for bodies that carry tool-call fragments as well as text. */
function sseFrames(frames: unknown[]): Response {
	const body = frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") +
		"data: [DONE]\n\n"
	return new Response(body, { headers: { "content-type": "text/event-stream" } })
}

function textFrame(text: string): unknown {
	return { choices: [{ delta: { content: text } }] }
}

/**
 * A `generate_image` call split across fragments, the way a provider streams one:
 * the opening fragment names the call and each later one carries a slice of the
 * JSON arguments.
 */
function toolCallFrames(prompt: string, id = "call_1", index = 0): unknown[] {
	const args = JSON.stringify({ prompt })
	const half = Math.ceil(args.length / 2)
	return [
		{
			choices: [{
				delta: {
					tool_calls: [{
						index,
						id,
						type: "function",
						function: { name: "generate_image", arguments: "" },
					}],
				},
			}],
		},
		{
			choices: [{
				delta: { tool_calls: [{ index, function: { arguments: args.slice(0, half) } }] },
			}],
		},
		{
			choices: [{
				delta: { tool_calls: [{ index, function: { arguments: args.slice(half) } }] },
			}],
		},
		{ choices: [{ delta: {}, finish_reason: "tool_calls" }] },
	]
}

/** A 4-byte PNG stand-in; the store only needs bytes it can hash and write. */
const PNG_B64 = btoa(String.fromCharCode(...new Uint8Array([137, 80, 78, 71])))

function imageGenerationResponse(): Response {
	return jsonResponse({ data: [{ b64_json: PNG_B64 }] })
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

interface DialRecord {
	ip: string
	port: number
	hostname: string
}

/** Byte-per-char encoding, so canned responses stay raw bytes (not UTF-8). */
function latin1Bytes(text: string): Uint8Array {
	return Uint8Array.from(text, (char) => char.charCodeAt(0) & 0xff)
}

/**
 * Fake TLS connection that replays a canned HTTP/1.1 response and records the
 * address it was dialed on, so tests can assert the *connected* IP.
 */
function fakePinnedConnection(
	raw: string,
	remoteHostname: string,
): PinnedConnection & { written: string[]; closed: () => boolean } {
	const written: string[] = []
	let isClosed = false
	return {
		readable: new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(latin1Bytes(raw))
				controller.close()
			},
		}),
		writable: new WritableStream<Uint8Array>({
			write(chunk) {
				written.push(new TextDecoder().decode(chunk))
			},
		}),
		remoteAddr: { transport: "tcp", hostname: remoteHostname, port: 443 },
		close() {
			isClosed = true
		},
		written,
		closed: () => isClosed,
	}
}

function httpResponse(body: Uint8Array, headers: string[] = []): string {
	const head = [
		"HTTP/1.1 200 OK",
		"content-type: image/png",
		`content-length: ${body.length}`,
		...headers,
	].join("\r\n")
	return `${head}\r\n\r\n${String.fromCharCode(...body)}`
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

Deno.test("generated image address filter rejects private, loopback and metadata ranges", () => {
	for (
		const address of [
			"127.0.0.1",
			"10.1.2.3",
			"172.16.0.1",
			"192.168.1.1",
			"169.254.169.254", // cloud metadata
			"100.64.0.1", // CGNAT
			"0.0.0.0",
			"224.0.0.1",
			"::1",
			"fc00::1",
			"fe80::1",
			"::ffff:169.254.169.254",
			"2002::1", // 6to4
			"not-an-ip",
		]
	) {
		assertEquals(
			isForbiddenGeneratedImageAddress(address),
			true,
			`${address} must be rejected`,
		)
	}
	for (const address of ["203.0.114.5", "8.8.8.8", "2606:4700:4700::1111"]) {
		assertEquals(
			isForbiddenGeneratedImageAddress(address),
			false,
			`${address} must be allowed`,
		)
	}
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

Deno.test("generated image download connects to the validated IP with hostname SNI", async () => {
	const dials: DialRecord[] = []
	const png = new Uint8Array([137, 80, 78, 71])
	const result = await downloadGeneratedImageUrlForTesting("https://cdn.example/img.png", {
		resolveDns: async (_hostname, type) => type === "A" ? ["203.1.2.3"] : [],
		connect: async (ip, port, hostname) => {
			dials.push({ ip, port, hostname })
			return fakePinnedConnection(httpResponse(png), ip)
		},
	})
	assertEquals(result.mime, "image/png")
	assertEquals(Array.from(result.bytes), Array.from(png))
	// Pinned to the validated address, but TLS/SNI still uses the real hostname
	// so certificate verification is unaffected.
	assertEquals(dials, [{ ip: "203.1.2.3", port: 443, hostname: "cdn.example" }])
})

Deno.test("generated image download never re-resolves DNS after validation (rebinding closed)", async () => {
	// Attacker flips the record to cloud metadata right after validation. Because
	// the connection is pinned to the validated IP, the second answer is never used.
	let lookups = 0
	const dials: string[] = []
	const png = new Uint8Array([137, 80, 78, 71])
	const result = await downloadGeneratedImageUrlForTesting("https://rebind.example/img.png", {
		resolveDns: async (_hostname, type) => {
			if (type !== "A") return []
			lookups++
			return lookups === 1 ? ["203.1.2.3"] : ["169.254.169.254"]
		},
		connect: async (ip) => {
			dials.push(ip)
			return fakePinnedConnection(httpResponse(png), ip)
		},
	})
	assertEquals(result.mime, "image/png")
	assertEquals(lookups, 1, "exactly one resolution; no second lookup to rebind")
	assertEquals(dials, ["203.1.2.3"], "connected only to the validated address")
})

Deno.test("generated image download rejects a connection that lands on a private address", async () => {
	// Defence in depth: even if the resolver is honest, a socket whose peer address
	// is internal must not be read from.
	await assertRejects(
		() =>
			downloadGeneratedImageUrlForTesting("https://cdn.example/img.png", {
				resolveDns: async (_hostname, type) => type === "A" ? ["203.1.2.3"] : [],
				connect: async () =>
					fakePinnedConnection(httpResponse(new Uint8Array([1])), "169.254.169.254"),
			}),
		Error,
		"disallowed address",
	)
})

Deno.test("generated image download re-validates every redirect hop against pinned IPs", async () => {
	const dials: string[] = []
	await assertRejects(
		() =>
			downloadGeneratedImageUrlForTesting("https://cdn.example/img.png", {
				resolveDns: async (hostname, type) => {
					if (type !== "A") return []
					return hostname === "cdn.example" ? ["203.1.2.3"] : ["10.0.0.5"]
				},
				connect: async (ip) => {
					dials.push(ip)
					return fakePinnedConnection(
						"HTTP/1.1 302 Found\r\nlocation: https://internal.example/img.png\r\n" +
							"content-length: 0\r\n\r\n",
						ip,
					)
				},
			}),
		Error,
		"disallowed address",
	)
	assertEquals(dials, ["203.1.2.3"], "redirect target was rejected before dialing")
})

Deno.test("generated image download rejects unsupported content types and encodings", async () => {
	await assertRejects(
		() =>
			downloadGeneratedImageUrlForTesting("https://cdn.example/img.png", {
				resolveDns: async (_h, type) => type === "A" ? ["203.1.2.3"] : [],
				connect: async (ip) =>
					fakePinnedConnection(
						"HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-length: 2\r\n\r\nhi",
						ip,
					),
			}),
		Error,
		"unsupported content type",
	)
	await assertRejects(
		() =>
			downloadGeneratedImageUrlForTesting("https://cdn.example/img.png", {
				resolveDns: async (_h, type) => type === "A" ? ["203.1.2.3"] : [],
				connect: async (ip) =>
					fakePinnedConnection(
						"HTTP/1.1 200 OK\r\ncontent-type: image/png\r\ncontent-encoding: gzip\r\n" +
							"content-length: 2\r\n\r\nhi",
						ip,
					),
			}),
		Error,
		"unsupported encoding",
	)
})

Deno.test("generated image download decodes chunked bodies", async () => {
	const result = await downloadGeneratedImageUrlForTesting("https://cdn.example/img.png", {
		resolveDns: async (_h, type) => type === "A" ? ["203.1.2.3"] : [],
		connect: async (ip) =>
			fakePinnedConnection(
				"HTTP/1.1 200 OK\r\ncontent-type: image/png\r\ntransfer-encoding: chunked\r\n\r\n" +
					"2\r\n\x89P\r\n2\r\nNG\r\n0\r\n\r\n",
				ip,
			),
	})
	assertEquals(Array.from(result.bytes), [137, 80, 78, 71])
})

Deno.test("generated image download falls back to the next validated address", async () => {
	const dials: string[] = []
	const png = new Uint8Array([137, 80, 78, 71])
	const result = await downloadGeneratedImageUrlForTesting("https://cdn.example/img.png", {
		resolveDns: async (_h, type) => type === "A" ? ["203.1.2.3", "203.1.2.4"] : [],
		connect: async (ip) => {
			dials.push(ip)
			if (ip === "203.1.2.3") throw new Error("connection refused")
			return fakePinnedConnection(httpResponse(png), ip)
		},
	})
	assertEquals(Array.from(result.bytes), Array.from(png))
	assertEquals(dials, ["203.1.2.3", "203.1.2.4"])
})

Deno.test({
	name: "a failed run reports a sentence, not the gateway's JSON envelope",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { createChatConversation, getChatConversationDetail } = await import("../store/chat.ts")
		const { dir, kv } = await freshStore()
		try {
			for (
				const [label, body, status, expected] of [
					[
						"gateway envelope",
						{ error: { message: "model is not found", type: "invalid_request_error" } },
						404,
						"model is not found",
					],
					[
						"anthropic-shaped envelope",
						{ type: "error", error: { message: "overloaded", type: "overloaded_error" } },
						503,
						"overloaded",
					],
					["bare string error", { error: "no available upstream" }, 503, "no available upstream"],
					["plain prose body", "upstream exploded", 502, "upstream exploded"],
					["empty body", "", 502, "HTTP 502"],
				] as const
			) {
				const conv = createChatConversation({ model: "m" })
				const orchestrator = new ChatOrchestrator(() =>
					Promise.resolve(
						new Response(typeof body === "string" ? body : JSON.stringify(body), {
							status,
							headers: {
								"content-type": typeof body === "string" ? "text/plain" : "application/json",
							},
						}),
					)
				)
				const events: ChatServerEvent[] = []
				await orchestrator.send(
					{ conversationId: conv.id, model: "m", text: "hi" },
					(event) => {
						events.push(event)
					},
				)
				const error = events.find((e) => e.type === "error") as { message: string } | undefined
				assertExists(error, `${label}: expected an error event`)
				// The reader sees the reason, not the machinery that carried it.
				assertEquals(error.message, expected, label)
				assertEquals(error.message.includes("{"), false, `${label}: JSON leaked into the message`)

				// The persisted transcript must carry the same sentence, since that is
				// what a reload renders.
				const detail = getChatConversationDetail(conv.id)
				const last = detail?.messages.at(-1)
				assertEquals(last?.status, "error", label)
				const errorPart = last?.content.find((p: ChatContentPart) => p.type === "error") as
					| { message: string }
					| undefined
				assertExists(errorPart, `${label}: expected a persisted error part`)
				assertEquals(errorPart.message.includes("{"), false, label)
			}
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "buildOpenAIMessages: trims long history, keeps system prompt and newest turns",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { addChatMessage, createChatConversation } = await import("../store/chat.ts")
		const { dir, kv } = await freshStore()
		try {
			const conv = createChatConversation({
				model: "m",
				systemPrompt: "stay terse",
			})
			// 120 prior turns: well past both the message-count window and the
			// unbounded read this replaced.
			for (let i = 0; i < 60; i++) {
				addChatMessage({
					conversationId: conv.id,
					role: "user",
					content: [{ type: "text", text: `q${i}` }],
				})
				addChatMessage({
					conversationId: conv.id,
					role: "assistant",
					status: "complete",
					content: [{ type: "text", text: `a${i}` }],
				})
			}

			let captured: unknown
			const orchestrator = new ChatOrchestrator(async (inbound) => {
				captured = bodyJson(inbound)
				return jsonResponse({ choices: [{ message: { content: "ok" } }] })
			})
			await orchestrator.send({ conversationId: conv.id, model: "m", text: "newest" }, () => {})

			const messages = (captured as { messages: Array<{ role: string; content: unknown }> })
				.messages
			// Trimmed: nowhere near the full 121-message history.
			assert(
				messages.length < 60,
				`history must be trimmed, got ${messages.length} messages`,
			)
			// System prompt survives trimming and stays first.
			assertEquals(messages[0].role, "system")
			assertEquals(messages[0].content, "stay terse")
			assertEquals(messages.filter((m) => m.role === "system").length, 1)
			// Newest user turn is always present.
			assertEquals(messages.at(-1)?.content, "newest")
			// Oldest turns were dropped, newest prior turns retained.
			const texts = messages.map((m) => String(m.content))
			assertEquals(texts.includes("q0"), false, "oldest turn must be dropped")
			assertEquals(texts.includes("a59"), true, "newest prior turn must be kept")
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "buildOpenAIMessages: only recent images inline as data URLs, older degrade to text",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { addChatMessage, createChatAsset, createChatConversation } = await import(
			"../store/chat.ts"
		)
		const { dir, kv } = await freshStore()
		try {
			const conv = createChatConversation({ model: "m" })
			// Six historical user turns, each carrying an image.
			for (let i = 0; i < 6; i++) {
				const asset = await createChatAsset({
					bytes: new Uint8Array([1, 2, 3, i]),
					mime: "image/png",
					name: `old${i}.png`,
				})
				addChatMessage({
					conversationId: conv.id,
					role: "user",
					content: [
						{ type: "text", text: `turn${i}` },
						{
							type: "asset",
							assetId: asset.id,
							kind: asset.kind,
							mime: asset.mime,
							name: asset.name,
							url: asset.url,
						},
					],
				})
				addChatMessage({
					conversationId: conv.id,
					role: "assistant",
					status: "complete",
					content: [{ type: "text", text: `saw${i}` }],
				})
			}

			let captured: unknown
			const orchestrator = new ChatOrchestrator(async (inbound) => {
				captured = bodyJson(inbound)
				return jsonResponse({ choices: [{ message: { content: "ok" } }] })
			})
			await orchestrator.send({ conversationId: conv.id, model: "m", text: "latest" }, () => {})

			const messages = (captured as {
				messages: Array<{ role: string; content: unknown }>
			}).messages
			const serialized = JSON.stringify(messages)
			const inlined = (serialized.match(/data:image\/png;base64,/g) ?? []).length
			// Old images must not all be re-read and re-encoded every turn.
			assert(
				inlined <= 2,
				`at most the recent window may inline images, got ${inlined}`,
			)
			// Degraded images keep a textual placeholder rather than vanishing.
			assertStringIncludes(serialized, "[image]")
			const placeholders = (serialized.match(/\[image\]/g) ?? []).length
			assert(placeholders >= 4, `older images must degrade, got ${placeholders}`)
			// Text of the degraded turns is preserved.
			assertStringIncludes(serialized, "turn0")
			assertEquals(messages.at(-1)?.content, "latest")
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "buildOpenAIMessages: the newest turn's image still inlines for vision requests",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { addChatMessage, createChatConversation } = await import("../store/chat.ts")
		const { createChatAsset } = await import("../store/chat.ts")
		const { dir, kv } = await freshStore()
		try {
			const conv = createChatConversation({ model: "m" })
			for (let i = 0; i < 30; i++) {
				addChatMessage({
					conversationId: conv.id,
					role: "user",
					content: [{ type: "text", text: `filler${i}` }],
				})
			}
			const asset = await createChatAsset({
				bytes: new Uint8Array([9, 9, 9]),
				mime: "image/png",
				name: "new.png",
			})
			let captured: unknown
			const orchestrator = new ChatOrchestrator(async (inbound) => {
				captured = bodyJson(inbound)
				return jsonResponse({ choices: [{ message: { content: "ok" } }] })
			})
			await orchestrator.send(
				{ conversationId: conv.id, model: "m", text: "what is this", assetIds: [asset.id] },
				() => {},
			)
			const messages = (captured as {
				messages: Array<{ role: string; content: unknown }>
			}).messages
			const last = messages.at(-1)
			assertExists(last)
			const content = last.content as Array<{ type: string; image_url?: { url: string } }>
			assert(
				Array.isArray(content) &&
					content.some((part) =>
						part.type === "image_url" &&
						part.image_url?.url.startsWith("data:image/png;base64,")
					),
				"the current turn's attachment must still be sent as a data URL",
			)
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "sendChatMessage: persists the effective imageModel, not the raw input",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { getChatConversation } = await import("../store/chat.ts")
		const { dir, kv } = await freshStore()
		try {
			const png = btoa(String.fromCharCode(...new Uint8Array([137, 80, 78, 71])))
			let forwardedModel = ""
			const orchestrator = new ChatOrchestrator(async (inbound) => {
				forwardedModel = String(bodyJson(inbound).model ?? "")
				return jsonResponse({ data: [{ b64_json: png }] })
			})
			const events: ChatServerEvent[] = []
			// No imageModel override: the run falls back to `model`, and that same
			// effective value must be what lands in the store.
			await orchestrator.send(
				{ model: "grok-4.5", mode: "image", text: "draw" },
				(event) => {
					events.push(event)
				},
			)
			const conv = eventsOfType(events, "conversation")[0]?.conversation
			assertExists(conv)
			assertEquals(forwardedModel, "grok-4.5")
			assertEquals(
				getChatConversation(conv.id)?.imageModel,
				"grok-4.5",
				"stored imageModel must equal the model actually used",
			)
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "sendChatMessage: an explicit imageModel is stored and reused on later turns",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { getChatConversation } = await import("../store/chat.ts")
		const { dir, kv } = await freshStore()
		try {
			const png = btoa(String.fromCharCode(...new Uint8Array([137, 80, 78, 71])))
			const forwarded: string[] = []
			const orchestrator = new ChatOrchestrator(async (inbound) => {
				forwarded.push(String(bodyJson(inbound).model ?? ""))
				return jsonResponse({ data: [{ b64_json: png }] })
			})
			const events: ChatServerEvent[] = []
			await orchestrator.send(
				{ model: "text-m", mode: "image", imageModel: "dall-e-3", text: "draw" },
				(event) => {
					events.push(event)
				},
			)
			const conv = eventsOfType(events, "conversation")[0]?.conversation
			assertExists(conv)
			assertEquals(forwarded[0], "dall-e-3")
			assertEquals(getChatConversation(conv.id)?.imageModel, "dall-e-3")

			// A later turn that omits imageModel must not silently lose the choice.
			await orchestrator.send(
				{ conversationId: conv.id, model: "text-m", mode: "image", text: "again" },
				() => {},
			)
			assertEquals(forwarded[1], "dall-e-3")
			assertEquals(getChatConversation(conv.id)?.imageModel, "dall-e-3")
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "sendChatMessage: content after [DONE] is ignored and the reader is released once",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { getChatConversationDetail } = await import("../store/chat.ts")
		const { dir, kv } = await freshStore()
		try {
			let cancelCount = 0
			// A trailing frame after [DONE], plus an unterminated residual frame.
			const body = 'data: {"choices":[{"delta":{"content":"good"}}]}\n\n' +
				"data: [DONE]\n\n" +
				'data: {"choices":[{"delta":{"content":"AFTER"}}]}\n\n' +
				'data: {"choices":[{"delta":{"content":"RESIDUAL"}}]}'
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new TextEncoder().encode(body))
					controller.close()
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

			assertEquals(eventsOfType(events, "delta").map((e) => e.text), ["good"])
			const conv = eventsOfType(events, "conversation")[0]?.conversation
			assertExists(conv)
			const stored = getChatConversationDetail(conv.id)?.messages[1]
			assertEquals(stored?.content, [{ type: "text", text: "good" }])
			// Exactly one terminal event, and no post-[DONE] leakage.
			assertEquals(eventsOfType(events, "done").length, 1)
			assertEquals(eventsOfType(events, "error").length, 0)
			assertEquals(eventsOfType(events, "stopped").length, 0)
			assert(cancelCount <= 1, `reader cancelled at most once, got ${cancelCount}`)
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "sendChatMessage: a throwing emit on done does not produce a second terminal event",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { dir, kv } = await freshStore()
		try {
			const orchestrator = new ChatOrchestrator(async () => sseResponse(["ok"]))
			const seen: string[] = []
			// A transport failure while delivering `done` must not be converted into
			// a second terminal (`error`) event for the same run.
			await assertRejects(
				() =>
					orchestrator.send({ model: "m", text: "hi" }, (event) => {
						seen.push(event.type)
						if (event.type === "done") throw new Error("socket closed")
					}),
				Error,
				"socket closed",
			)
			assertEquals(seen.filter((type) => type === "done").length, 1)
			assertEquals(seen.filter((type) => type === "error").length, 0)
			assertEquals(seen.filter((type) => type === "stopped").length, 0)
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "sendChatMessage: a text completion is sent with a bounded max_tokens",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { dir, kv } = await freshStore()
		try {
			let captured: Record<string, unknown> = {}
			const orchestrator = new ChatOrchestrator(async (inbound) => {
				captured = bodyJson(inbound)
				return jsonResponse({ choices: [{ message: { content: "ok" } }] })
			})
			await orchestrator.send({ model: "m", text: "hi" }, () => {})
			// Without an explicit cap the only limit on a generation is the provider's
			// own, so a looping model bills an unbounded completion and appends to one
			// assistant row for as long as it keeps talking.
			const cap = captured.max_tokens
			assertEquals(typeof cap, "number", `max_tokens must be sent, got ${JSON.stringify(cap)}`)
			assert(typeof cap === "number" && cap > 0 && cap <= 32_000, `implausible cap: ${cap}`)
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "sendChatMessage: a wall-clock deadline ends a run that keeps resetting the idle timer",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { getChatConversationDetail } = await import("../store/chat.ts")
		const { dir, kv } = await freshStore()
		try {
			// A provider that never idles: one delta at a time, forever. The idle
			// timeout is reset by every frame, so before the deadline existed this
			// stream had no bound at all and wrote a database row per delta.
			let chunks = 0
			const stream = new ReadableStream<Uint8Array>({
				async pull(controller) {
					await new Promise((resolve) => setTimeout(resolve, 5))
					chunks++
					controller.enqueue(
						new TextEncoder().encode(
							`data: ${JSON.stringify({ choices: [{ delta: { content: "x" } }] })}\n\n`,
						),
					)
				},
			})
			const orchestrator = new ChatOrchestrator(
				async () => new Response(stream, { headers: { "content-type": "text/event-stream" } }),
				{ runDeadlineMs: 150 },
			)
			const events: ChatServerEvent[] = []
			let timer: ReturnType<typeof setTimeout> | undefined
			try {
				await Promise.race([
					orchestrator.send({ model: "m", text: "hi" }, (event) => {
						events.push(event)
					}),
					new Promise<never>((_, reject) => {
						timer = setTimeout(
							() => reject(new Error("run outlived its wall-clock deadline")),
							5_000,
						)
					}),
				])
			} finally {
				if (timer) clearTimeout(timer)
			}
			assert(chunks > 1, "the provider must have streamed past one frame")
			// Ended through the abort path: exactly one terminal, partial text kept.
			const stopped = eventsOfType(events, "stopped")
			assertEquals(stopped.length, 1, "the deadline must produce exactly one terminal event")
			assertEquals(eventsOfType(events, "done").length, 0)
			const conv = eventsOfType(events, "conversation")[0]?.conversation
			assertExists(conv)
			const assistant = getChatConversationDetail(conv.id)?.messages[1]
			assertEquals(assistant?.status, "complete", "the partial answer must be finalized")
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "sendChatMessage: an unknown conversation id is an error, not a new conversation",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { listChatConversations } = await import("../store/chat.ts")
		const { dir, kv } = await freshStore()
		try {
			let forwarded = 0
			const orchestrator = new ChatOrchestrator(async () => {
				forwarded++
				return jsonResponse({ choices: [{ message: { content: "ok" } }] })
			})
			// Naming a deleted conversation used to yield a brand new one with a
			// different id and no error, so the client believed it had appended to the
			// conversation it named while the server had written somewhere else.
			await assertRejects(
				() =>
					orchestrator.send({ conversationId: "conv_missing", model: "m", text: "hi" }, () => {}),
				Error,
				"conversation not found",
			)
			assertEquals(listChatConversations().length, 0, "no conversation may be forked into being")
			assertEquals(forwarded, 0, "an unknown conversation must not reach the provider")
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "sendChatMessage: the conversation event is a bounded page, not the whole history",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { addChatMessage, createChatConversation } = await import("../store/chat.ts")
		const { dir, kv } = await freshStore()
		try {
			const conv = createChatConversation({ model: "m" })
			// 600 stored messages: past any per-send snapshot a client needs.
			for (let i = 0; i < 300; i++) {
				addChatMessage({
					conversationId: conv.id,
					role: "user",
					content: [{ type: "text", text: `q${i}` }],
				})
				addChatMessage({
					conversationId: conv.id,
					role: "assistant",
					status: "complete",
					content: [{ type: "text", text: `a${i}` }],
				})
			}
			const orchestrator = new ChatOrchestrator(async () =>
				jsonResponse({ choices: [{ message: { content: "ok" } }] })
			)
			const events: ChatServerEvent[] = []
			await orchestrator.send({ conversationId: conv.id, model: "m", text: "newest" }, (event) => {
				events.push(event)
			})
			const emitted = eventsOfType(events, "conversation")[0]?.conversation
			assertExists(emitted)
			// Every message was previously read, JSON-parsed and written to the socket
			// on every single send, so the cost of one message grew with the age of the
			// conversation in both memory and bandwidth.
			assert(
				emitted.messages.length <= 200,
				`the resume snapshot must be bounded, got ${emitted.messages.length} messages`,
			)
			// A bound is only useful if it keeps the newest turns the client needs.
			assertEquals(emitted.messages.at(-1)?.content, [{ type: "text", text: "a299" }])
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "sendChatMessage: a failure recording a finished run cannot destroy the completion",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { getChatConversationDetail } = await import("../store/chat.ts")
		const { dir, kv } = await freshStore()
		try {
			// Run status and the event log are written after the assistant message is
			// already durable. A full disk or a busy database there used to fall into
			// the error branch and overwrite a delivered answer with an error.
			const orchestrator = new ChatOrchestrator(async () => sseResponse(["hel", "lo"]), {
				bookkeeping: {
					finishRun: () => {
						throw new Error("database is locked")
					},
					recordEvent: () => {
						throw new Error("database is locked")
					},
				},
			})
			const events: ChatServerEvent[] = []
			await orchestrator.send({ model: "m", text: "hi" }, (event) => {
				events.push(event)
			})

			const done = eventsOfType(events, "done")
			assertEquals(done.length, 1, "the completion must still be delivered")
			assertEquals(eventsOfType(events, "error").length, 0, "bookkeeping must not fail the run")
			assertEquals(done[0].message.content, [{ type: "text", text: "hello" }])
			const conv = eventsOfType(events, "conversation")[0]?.conversation
			assertExists(conv)
			const assistant = getChatConversationDetail(conv.id)?.messages[1]
			assertEquals(assistant?.status, "complete", "the generated text must survive")
			assertEquals(assistant?.content, [{ type: "text", text: "hello" }])
		} finally {
			await cleanupStore(dir, kv)
		}
	},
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
			let generationRequest: Record<string, unknown> | undefined
			const orchestrator = new ChatOrchestrator(async (inbound) => {
				assertEquals(inbound.endpoint, "openai.images")
				generationRequest = bodyJson(inbound) as Record<string, unknown>
				return jsonResponse({ data: [{ b64_json: png }] })
			})

			await orchestrator.send(
				{ model: "m", mode: "image", imageModel: "img", text: "draw" },
				(event) => {
					events.push(event)
				},
			)

			// No fixed dimension is imposed. A provider whose model accepts only its
			// own set of aspect ratios rejects a hardcoded size for every request,
			// which makes generation look unsupported when the model works fine.
			assertExists(generationRequest)
			assertEquals("size" in generationRequest, false)
			assertEquals(generationRequest.prompt, "draw")
			assertEquals(generationRequest.model, "img")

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
	name: "an illustrated assistant turn is replayed in order with its prompt",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { getChatConversationDetail } = await import("../store/chat.ts")
		const { dir, kv } = await freshStore()
		try {
			const events: ChatServerEvent[] = []
			let round = 0
			let secondTurnMessages: Array<{ role: string; content: unknown }> | undefined
			const orchestrator = new ChatOrchestrator((inbound) => {
				if (inbound.endpoint === "openai.images") {
					return Promise.resolve(imageGenerationResponse())
				}
				round++
				if (round === 1) {
					return Promise.resolve(
						sseFrames([textFrame("Here is one: "), ...toolCallFrames("a red bicycle")]),
					)
				}
				if (round === 2) return Promise.resolve(sseResponse(["Hope that helps."]))
				// The turn after the illustrated one: capture the history it is sent.
				secondTurnMessages = bodyJson(inbound).messages as Array<
					{ role: string; content: unknown }
				>
				return Promise.resolve(sseResponse(["sure."]))
			}, { imageModels: () => Promise.resolve(["img-m"]) })

			await orchestrator.send({ model: "m", text: "draw a bike" }, (event) => {
				events.push(event)
			})
			const conv = eventsOfType(events, "conversation")[0]?.conversation
			assertExists(conv)
			const illustrated = getChatConversationDetail(conv.id)?.messages[1]
			assertEquals(illustrated?.content.map((part) => part.type), ["text", "asset", "text"])

			await orchestrator.send(
				{ conversationId: conv.id, model: "m", text: "make it blue" },
				() => {},
			)

			assertExists(secondTurnMessages)
			const prior = secondTurnMessages.filter((message) => message.role === "assistant")[0]
			assertExists(prior)
			const text = String(prior.content)
			// The image is described where it occurred, between the two prose runs, so
			// the model can see which paragraph it belonged to. Flattening the turn to
			// its prose alone left no trace an image was ever produced, and the model
			// would then offer to draw what it had already drawn.
			const imageAt = text.indexOf("生成了一张图片")
			assert(imageAt > 0, `expected an image marker in: ${text}`)
			assert(text.indexOf("Here is one: ") < imageAt, "prose before the image must come first")
			assert(text.indexOf("Hope that helps.") > imageAt, "prose after the image must follow it")
			// The prompt travels with it: asked to revise, the model can see what it
			// asked for last time rather than guessing.
			assertStringIncludes(text, "a red bicycle")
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
	name: "the image tool is offered only when a model can actually generate one",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { dir, kv } = await freshStore()
		try {
			const bodies: Array<Record<string, unknown>> = []
			const forwarder: ChatForwarder = (inbound) => {
				bodies.push(bodyJson(inbound))
				return Promise.resolve(sseResponse(["ok"]))
			}

			// Nothing can generate: offering a tool the gateway cannot execute would
			// invite the model to promise an image that never arrives.
			const withoutImages = new ChatOrchestrator(forwarder, {
				imageModels: () => Promise.resolve([]),
			})
			await withoutImages.send({ model: "m", text: "hi" }, () => {})
			assertEquals("tools" in bodies[0], false)

			const withImages = new ChatOrchestrator(forwarder, {
				imageModels: () => Promise.resolve(["img-m"]),
			})
			await withImages.send({ model: "m", text: "hi" }, () => {})
			const tools = bodies[1].tools as Array<{ type: string; function: { name: string } }>
			assertEquals(Array.isArray(tools), true)
			assertEquals(tools.length, 1)
			assertEquals(tools[0].type, "function")
			assertEquals(tools[0].function.name, "generate_image")
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "a tool call interleaves text, image and text in the persisted content",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { getChatConversationDetail } = await import("../store/chat.ts")
		const { dir, kv } = await freshStore()
		try {
			const events: ChatServerEvent[] = []
			let round = 0
			let generationBody: Record<string, unknown> | undefined
			const orchestrator = new ChatOrchestrator((inbound) => {
				if (inbound.endpoint === "openai.images") {
					generationBody = bodyJson(inbound)
					return Promise.resolve(imageGenerationResponse())
				}
				round++
				if (round === 1) {
					return Promise.resolve(
						sseFrames([textFrame("Here it is: "), ...toolCallFrames("a red bicycle")]),
					)
				}
				return Promise.resolve(sseResponse(["and that ", "is the bicycle."]))
			}, { imageModels: () => Promise.resolve(["img-m"]) })

			await orchestrator.send({ model: "m", text: "draw a bike" }, (event) => {
				events.push(event)
			})

			// The tool runs against the image-capable model, not the chat model.
			assertExists(generationBody)
			assertEquals(generationBody.model, "img-m")
			assertEquals(generationBody.prompt, "a red bicycle")

			const conv = eventsOfType(events, "conversation")[0]?.conversation
			assertExists(conv)
			const assistant = getChatConversationDetail(conv.id)?.messages[1]
			assertExists(assistant)
			assertEquals(assistant.status, "complete")
			assertEquals(assistant.content.map((part) => part.type), ["text", "asset", "text"])
			assertEquals((assistant.content[0] as { text: string }).text, "Here it is: ")
			assertEquals((assistant.content[2] as { text: string }).text, "and that is the bicycle.")
			// The assistant row keeps the chat model even though the image came from
			// another one; that model is what holds the conversation.
			assertEquals(assistant.model, "m")

			// Emitted mid-run so the page can show the image while prose still streams.
			const assetEvent = eventsOfType(events, "asset")[0]
			assertExists(assetEvent)
			assertEquals(assetEvent.messageId, assistant.id)
			const doneMessage = eventsOfType(events, "done")[0]?.message
			assertEquals(doneMessage?.content.map((part) => part.type), ["text", "asset", "text"])
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "an image URL the model invents after generating is not rendered",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { getChatConversationDetail } = await import("../store/chat.ts")
		const { dir, kv } = await freshStore()
		try {
			const events: ChatServerEvent[] = []
			let round = 0
			// Observed against a real upstream: handed any identifier, the model wrote
			// a markdown image around it. The page admits any https URL as an <img
			// src>, so that renders a broken image beside the working one and fetches
			// a host that does not exist.
			const orchestrator = new ChatOrchestrator((inbound) => {
				if (inbound.endpoint === "openai.images") {
					return Promise.resolve(imageGenerationResponse())
				}
				round++
				if (round === 1) {
					return Promise.resolve(sseFrames([...toolCallFrames("a triangle")]))
				}
				return Promise.resolve(
					sseResponse([
						"![三角形示意图](https://invented.example/a.png)",
						"\n\nIt has three sides.",
					]),
				)
			}, { imageModels: () => Promise.resolve(["img-m"]) })

			await orchestrator.send({ model: "m", text: "draw" }, (event) => {
				events.push(event)
			})

			const conv = eventsOfType(events, "conversation")[0]?.conversation
			assertExists(conv)
			const assistant = getChatConversationDetail(conv.id)?.messages[1]
			assertExists(assistant)
			const text = assistant.content.filter((part) => part.type === "text")
				.map((part) => (part as { text: string }).text).join("")
			// The invented URL is gone and cannot become an <img src>.
			assertEquals(text.includes("invented.example"), false)
			assertEquals(text.includes("]("), false)
			// The caption it wrote is worth keeping, and so is the prose after it.
			assertStringIncludes(text, "三角形示意图")
			assertStringIncludes(text, "It has three sides.")
			// The real image is still there, exactly once.
			assertEquals(assistant.content.filter((part) => part.type === "asset").length, 1)
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "a model that restates its answer after a tool call is not stored twice",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { getChatConversationDetail } = await import("../store/chat.ts")
		const { dir, kv } = await freshStore()
		try {
			const events: ChatServerEvent[] = []
			let round = 0
			// Observed against a real upstream: rather than continuing, the model
			// resends everything it already wrote and appends the rest. Appending that
			// verbatim stores the opening prose twice with the image stranded between
			// the copies.
			const orchestrator = new ChatOrchestrator((inbound) => {
				if (inbound.endpoint === "openai.images") {
					return Promise.resolve(imageGenerationResponse())
				}
				round++
				if (round === 1) {
					return Promise.resolve(
						sseFrames([textFrame("A triangle has three sides. "), ...toolCallFrames("a triangle")]),
					)
				}
				return Promise.resolve(
					sseResponse(["A triangle has three sides. ", "All three angles are equal."]),
				)
			}, { imageModels: () => Promise.resolve(["img-m"]) })

			await orchestrator.send({ model: "m", text: "explain and draw" }, (event) => {
				events.push(event)
			})

			const conv = eventsOfType(events, "conversation")[0]?.conversation
			assertExists(conv)
			const assistant = getChatConversationDetail(conv.id)?.messages[1]
			assertExists(assistant)
			assertEquals(assistant.status, "complete")
			// The restated opening was recognised, so only the genuinely new sentence
			// was appended — and it stays after the image, where the model put it.
			assertEquals(assistant.content.map((part) => part.type), ["text", "asset", "text"])
			assertEquals(
				(assistant.content[0] as { text: string }).text,
				"A triangle has three sides. ",
			)
			assertEquals(
				(assistant.content[2] as { text: string }).text,
				"All three angles are equal.",
			)
			// One asset, still linked and still present.
			assertEquals(eventsOfType(events, "asset").length, 1)
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "streaming deltas after a generated image keep the asset linked",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { getChatConversationDetail, readChatAsset } = await import("../store/chat.ts")
		const { dir, kv } = await freshStore()
		try {
			const events: ChatServerEvent[] = []
			let round = 0
			const orchestrator = new ChatOrchestrator((inbound) => {
				if (inbound.endpoint === "openai.images") {
					return Promise.resolve(imageGenerationResponse())
				}
				round++
				if (round === 1) return Promise.resolve(sseFrames(toolCallFrames("a cat")))
				// Many deltas after the image: each one rewrites the message content,
				// which is exactly the path that used to erase the asset and unlink it.
				return Promise.resolve(sseResponse(["a", "b", "c", "d", "e", "f"]))
			}, { imageModels: () => Promise.resolve(["img-m"]) })

			await orchestrator.send({ model: "m", text: "draw a cat" }, (event) => {
				events.push(event)
			})

			const asset = eventsOfType(events, "asset")[0]?.asset
			assertExists(asset)
			const conv = eventsOfType(events, "conversation")[0]?.conversation
			assertExists(conv)
			const assistant = getChatConversationDetail(conv.id)?.messages[1]
			assertExists(assistant)
			const assetParts = assistant.content.filter((part) => part.type === "asset")
			assertEquals(assetParts.length, 1)
			assertEquals((assetParts[0] as { assetId: string }).assetId, asset.id)
			assertEquals((assistant.content.at(-1) as { text: string }).text, "abcdef")
			// Still linked, so the file survives: an unlinked asset becomes eligible
			// for reclamation and the image disappears from a delivered answer.
			assertExists(await readChatAsset(asset.id))
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "the tool-round cap withdraws the tool and still finishes the run",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { getChatConversationDetail } = await import("../store/chat.ts")
		const { dir, kv } = await freshStore()
		try {
			const events: ChatServerEvent[] = []
			const offered: boolean[] = []
			let generations = 0
			// Always asks for another image; only the cap can end this.
			const orchestrator = new ChatOrchestrator((inbound) => {
				if (inbound.endpoint === "openai.images") {
					generations++
					return Promise.resolve(imageGenerationResponse())
				}
				const body = bodyJson(inbound)
				offered.push("tools" in body)
				if (!("tools" in body)) return Promise.resolve(sseResponse(["done drawing."]))
				return Promise.resolve(
					sseFrames(toolCallFrames("again", `call_${offered.length}`)),
				)
			}, { imageModels: () => Promise.resolve(["img-m"]) })

			await orchestrator.send({ model: "m", text: "draw" }, (event) => {
				events.push(event)
			})

			// Three rounds carry the tool, then it is withdrawn and the model is left
			// to finish in prose rather than the run being failed.
			assertEquals(offered, [true, true, true, false])
			assertEquals(generations, 3)
			const conv = eventsOfType(events, "conversation")[0]?.conversation
			assertExists(conv)
			const assistant = getChatConversationDetail(conv.id)?.messages[1]
			assertEquals(assistant?.status, "complete")
			assertEquals(eventsOfType(events, "error").length, 0)
			assertEquals((assistant?.content.at(-1) as { text: string }).text, "done drawing.")
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "the per-run image cap bounds generations even across parallel tool calls",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { getChatConversationDetail } = await import("../store/chat.ts")
		const { dir, kv } = await freshStore()
		try {
			const events: ChatServerEvent[] = []
			let generations = 0
			let round = 0
			const orchestrator = new ChatOrchestrator((inbound) => {
				if (inbound.endpoint === "openai.images") {
					generations++
					return Promise.resolve(imageGenerationResponse())
				}
				const body = bodyJson(inbound)
				if (!("tools" in body)) return Promise.resolve(sseResponse(["that is all."]))
				round++
				// Four calls in one round: the round cap alone would not bound this.
				return Promise.resolve(sseFrames([
					...toolCallFrames("one", `r${round}-a`, 0),
					...toolCallFrames("two", `r${round}-b`, 1),
					...toolCallFrames("three", `r${round}-c`, 2),
					...toolCallFrames("four", `r${round}-d`, 3),
				]))
			}, { imageModels: () => Promise.resolve(["img-m"]) })

			await orchestrator.send({ model: "m", text: "draw lots" }, (event) => {
				events.push(event)
			})

			assertEquals(generations, 4)
			assertEquals(eventsOfType(events, "asset").length, 4)
			const conv = eventsOfType(events, "conversation")[0]?.conversation
			assertExists(conv)
			const assistant = getChatConversationDetail(conv.id)?.messages[1]
			assertEquals(assistant?.status, "complete")
			assertEquals(eventsOfType(events, "error").length, 0)
			assertEquals(assistant?.content.filter((part) => part.type === "asset").length, 4)
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "a failed generation is reported to the model and does not fail the run",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { getChatConversationDetail } = await import("../store/chat.ts")
		const { dir, kv } = await freshStore()
		try {
			const events: ChatServerEvent[] = []
			let round = 0
			let toolResult: string | undefined
			const orchestrator = new ChatOrchestrator((inbound) => {
				if (inbound.endpoint === "openai.images") {
					return Promise.resolve(
						jsonResponse({ error: { message: "image model is overloaded" } }, 503),
					)
				}
				round++
				if (round === 1) return Promise.resolve(sseFrames(toolCallFrames("a dog")))
				const messages = bodyJson(inbound).messages as Array<
					{ role: string; content: string }
				>
				toolResult = messages.find((message) => message.role === "tool")?.content
				return Promise.resolve(sseResponse(["Sorry, the image failed."]))
			}, { imageModels: () => Promise.resolve(["img-m"]) })

			await orchestrator.send({ model: "m", text: "draw a dog" }, (event) => {
				events.push(event)
			})

			// The model is told, so it can tell the user, instead of the run dying and
			// discarding an answer that is already part-written.
			assertExists(toolResult)
			const parsed = JSON.parse(toolResult) as { ok: boolean; error: string }
			assertEquals(parsed.ok, false)
			assertStringIncludes(parsed.error, "overloaded")
			assertEquals(eventsOfType(events, "asset").length, 0)
			assertEquals(eventsOfType(events, "error").length, 0)
			const conv = eventsOfType(events, "conversation")[0]?.conversation
			assertExists(conv)
			const assistant = getChatConversationDetail(conv.id)?.messages[1]
			assertEquals(assistant?.status, "complete")
			assertEquals(assistant?.content, [{ type: "text", text: "Sorry, the image failed." }])
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "a tool result never carries image bytes or a data URL back to the model",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { dir, kv } = await freshStore()
		try {
			let round = 0
			let toolResult: string | undefined
			const orchestrator = new ChatOrchestrator((inbound) => {
				if (inbound.endpoint === "openai.images") {
					return Promise.resolve(imageGenerationResponse())
				}
				round++
				if (round === 1) return Promise.resolve(sseFrames(toolCallFrames("a tree")))
				const messages = bodyJson(inbound).messages as Array<
					{ role: string; content: string }
				>
				toolResult = messages.find((message) => message.role === "tool")?.content
				return Promise.resolve(sseResponse(["there."]))
			}, { imageModels: () => Promise.resolve(["img-m"]) })

			await orchestrator.send({ model: "m", text: "draw a tree" }, () => {})

			assertExists(toolResult)
			const parsed = JSON.parse(toolResult) as { ok: boolean; placed: boolean }
			assertEquals(parsed.ok, true)
			assertEquals(parsed.placed, true)
			// Bytes or a data URL here would consume the model's context window for an
			// image it has already been told the reader can see.
			assertEquals(toolResult.includes("data:image/"), false)
			assertEquals(toolResult.includes(PNG_B64), false)
			// Nor any identifier: given one, a model writes a markdown image around it
			// and the reader gets a broken image pointing at an invented host.
			assertEquals(/asset_[0-9a-f]/.test(toolResult), false)
			assertEquals(toolResult.includes("http"), false)
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "a model that rejects tools falls back once and is remembered afterwards",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { getChatConversationDetail } = await import("../store/chat.ts")
		const { dir, kv } = await freshStore()
		try {
			const carriedTools: boolean[] = []
			const orchestrator = new ChatOrchestrator((inbound) => {
				const body = bodyJson(inbound)
				const withTools = "tools" in body
				carriedTools.push(withTools)
				// The upstream refuses an unexpected `tools` field outright. Without the
				// fallback this would take ordinary text chat down for this model.
				if (withTools) {
					return Promise.resolve(
						jsonResponse({ error: { message: "unrecognized request argument: tools" } }, 400),
					)
				}
				return Promise.resolve(sseResponse(["plain answer"]))
			}, { imageModels: () => Promise.resolve(["img-m"]) })

			const events: ChatServerEvent[] = []
			await orchestrator.send({ model: "picky", text: "hi" }, (event) => {
				events.push(event)
			})

			assertEquals(carriedTools, [true, false])
			const conv = eventsOfType(events, "conversation")[0]?.conversation
			assertExists(conv)
			const assistant = getChatConversationDetail(conv.id)?.messages[1]
			assertEquals(assistant?.status, "complete")
			assertEquals(assistant?.content, [{ type: "text", text: "plain answer" }])
			assertEquals(eventsOfType(events, "error").length, 0)

			// The rejection is remembered, so the next run does not spend a round trip
			// rediscovering it.
			await orchestrator.send({ conversationId: conv.id, model: "picky", text: "again" }, () => {})
			assertEquals(carriedTools, [true, false, false])
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "a 4xx on a later tool round is surfaced rather than retried without tools",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { getChatConversationDetail } = await import("../store/chat.ts")
		const { dir, kv } = await freshStore()
		try {
			let round = 0
			const orchestrator = new ChatOrchestrator((inbound) => {
				if (inbound.endpoint === "openai.images") {
					return Promise.resolve(imageGenerationResponse())
				}
				round++
				if (round === 1) return Promise.resolve(sseFrames(toolCallFrames("a house")))
				// A 4xx here is about this conversation's content. Retrying it without
				// tools would drop the transcript the model is mid-way through using.
				return Promise.resolve(jsonResponse({ error: { message: "context too long" } }, 400))
			}, { imageModels: () => Promise.resolve(["img-m"]) })

			const events: ChatServerEvent[] = []
			await orchestrator.send({ model: "m", text: "draw a house" }, (event) => {
				events.push(event)
			})

			assertEquals(round, 2)
			const failure = eventsOfType(events, "error")[0]
			assertExists(failure)
			assertStringIncludes(failure.message, "context too long")
			const conv = eventsOfType(events, "conversation")[0]?.conversation
			assertExists(conv)
			assertEquals(getChatConversationDetail(conv.id)?.messages[1].status, "error")
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "the tool transcript is sent upstream but never persisted as chat messages",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { getChatConversationDetail } = await import("../store/chat.ts")
		const { dir, kv } = await freshStore()
		try {
			let round = 0
			let secondRound: Array<{ role: string; tool_calls?: unknown; tool_call_id?: string }> = []
			const orchestrator = new ChatOrchestrator((inbound) => {
				if (inbound.endpoint === "openai.images") {
					return Promise.resolve(imageGenerationResponse())
				}
				round++
				if (round === 1) {
					return Promise.resolve(sseFrames([textFrame("one moment "), ...toolCallFrames("a ship")]))
				}
				secondRound = bodyJson(inbound).messages as typeof secondRound
				return Promise.resolve(sseResponse(["done."]))
			}, { imageModels: () => Promise.resolve(["img-m"]) })

			const events: ChatServerEvent[] = []
			await orchestrator.send({ model: "m", text: "draw a ship" }, (event) => {
				events.push(event)
			})

			// Upstream sees the assistant(tool_calls) / tool(result) exchange.
			const assistantWithCalls = secondRound.find((message) => message.tool_calls !== undefined)
			assertExists(assistantWithCalls)
			assertEquals(assistantWithCalls.role, "assistant")
			const toolReply = secondRound.find((message) => message.role === "tool")
			assertExists(toolReply)
			assertEquals(toolReply.tool_call_id, "call_1")

			// The store keeps only the resulting text and asset parts: ChatContentPart
			// has no shape for a tool call, and inventing one would change the stored
			// schema and every renderer.
			const conv = eventsOfType(events, "conversation")[0]?.conversation
			assertExists(conv)
			const detail = getChatConversationDetail(conv.id)
			assertEquals(detail?.messages.map((message) => message.role), ["user", "assistant"])
			assertEquals(
				detail?.messages[1].content.map((part) => part.type),
				["text", "asset", "text"],
			)
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "an image-only answer is a complete run, not an empty completion",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { getChatConversationDetail } = await import("../store/chat.ts")
		const { dir, kv } = await freshStore()
		try {
			let round = 0
			const orchestrator = new ChatOrchestrator((inbound) => {
				if (inbound.endpoint === "openai.images") {
					return Promise.resolve(imageGenerationResponse())
				}
				round++
				// A call with no prose, then a round that adds none either.
				if (round === 1) return Promise.resolve(sseFrames(toolCallFrames("a moon")))
				return Promise.resolve(sseFrames([]))
			}, { imageModels: () => Promise.resolve(["img-m"]) })

			const events: ChatServerEvent[] = []
			await orchestrator.send({ model: "m", text: "draw the moon" }, (event) => {
				events.push(event)
			})

			// Requiring text would fail this run and discard the image it produced.
			assertEquals(eventsOfType(events, "error").length, 0)
			const conv = eventsOfType(events, "conversation")[0]?.conversation
			assertExists(conv)
			const assistant = getChatConversationDetail(conv.id)?.messages[1]
			assertEquals(assistant?.status, "complete")
			assertEquals(assistant?.content.map((part) => part.type), ["asset"])
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "the tool executes against a capable model when the conversation's cannot generate",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { dir, kv } = await freshStore()
		try {
			let generationModel: unknown
			let round = 0
			const orchestrator = new ChatOrchestrator((inbound) => {
				if (inbound.endpoint === "openai.images") {
					generationModel = bodyJson(inbound).model
					return Promise.resolve(imageGenerationResponse())
				}
				round++
				// Odd rounds open a run and request an image; even rounds close it.
				if (round % 2 === 1) return Promise.resolve(sseFrames(toolCallFrames("a lake")))
				return Promise.resolve(sseResponse(["there."]))
			}, { imageModels: () => Promise.resolve(["capable-a", "capable-b"]) })

			// The requested image model cannot generate, so the first capable model is
			// used instead of sending a request that comes back "model is not found".
			await orchestrator.send(
				{ model: "m", imageModel: "text-only", text: "draw a lake" },
				() => {},
			)
			assertEquals(generationModel, "capable-a")

			// An explicit choice that IS capable is honoured.
			await orchestrator.send(
				{ model: "m", imageModel: "capable-b", text: "draw a lake" },
				() => {},
			)
			assertEquals(generationModel, "capable-b")
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "explicit image mode still performs a single direct generation",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { getChatConversationDetail } = await import("../store/chat.ts")
		const { dir, kv } = await freshStore()
		try {
			const endpoints: string[] = []
			// The tool is the additional path, not a replacement: a user who picks
			// image mode gets one generation and no completion at all.
			const orchestrator = new ChatOrchestrator((inbound) => {
				endpoints.push(inbound.endpoint)
				return Promise.resolve(imageGenerationResponse())
			}, { imageModels: () => Promise.resolve(["img-m"]) })

			const events: ChatServerEvent[] = []
			await orchestrator.send(
				{ model: "m", mode: "image", imageModel: "img-m", text: "draw" },
				(event) => {
					events.push(event)
				},
			)

			assertEquals(endpoints, ["openai.images"])
			const conv = eventsOfType(events, "conversation")[0]?.conversation
			assertExists(conv)
			const assistant = getChatConversationDetail(conv.id)?.messages[1]
			assertEquals(assistant?.status, "complete")
			assertEquals(assistant?.content.map((part) => part.type), ["text", "asset"])
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "a non-streamed tool call is honoured the same as a streamed one",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { ChatOrchestrator } = await import("./orchestrator.ts")
		const { getChatConversationDetail } = await import("../store/chat.ts")
		const { dir, kv } = await freshStore()
		try {
			let round = 0
			const orchestrator = new ChatOrchestrator((inbound) => {
				if (inbound.endpoint === "openai.images") {
					return Promise.resolve(imageGenerationResponse())
				}
				round++
				// An upstream may answer a stream request with one JSON body; whether
				// the tool works must not depend on how the reply was framed.
				if (round === 1) {
					return Promise.resolve(jsonResponse({
						choices: [{
							message: {
								content: "one sec ",
								tool_calls: [{
									id: "call_json",
									type: "function",
									function: {
										name: "generate_image",
										arguments: JSON.stringify({ prompt: "a river" }),
									},
								}],
							},
							finish_reason: "tool_calls",
						}],
					}))
				}
				return Promise.resolve(sseResponse(["all done."]))
			}, { imageModels: () => Promise.resolve(["img-m"]) })

			const events: ChatServerEvent[] = []
			await orchestrator.send({ model: "m", text: "draw a river" }, (event) => {
				events.push(event)
			})

			const conv = eventsOfType(events, "conversation")[0]?.conversation
			assertExists(conv)
			const assistant = getChatConversationDetail(conv.id)?.messages[1]
			assertEquals(assistant?.content.map((part) => part.type), ["text", "asset", "text"])
			assertEquals(eventsOfType(events, "asset").length, 1)
		} finally {
			await cleanupStore(dir, kv)
		}
	},
})

Deno.test({
	name: "ui/chat.js: streamed text is appended after an inline image, not before it",
	fn: async () => {
		const source = await Deno.readTextFile(new URL("../../ui/chat.js", import.meta.url))
		// Appending to the first text part would render prose that follows a
		// generated image above it, so the buffer must extend the trailing part.
		assertStringIncludes(source, "msg.content[msg.content.length - 1]")
		assert(
			!/let textPart = msg\.content\.find\(\(p\) => p\.type === "text"\)/.test(source),
			"delta flushing must not target the first text part",
		)
		// An asset arriving mid-answer is placed in the message, not just toasted.
		assertStringIncludes(source, "appendAssetPart(event.messageId, event.asset)")
		assertStringIncludes(source, 'part.type === "asset" && part.assetId === asset.id')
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
