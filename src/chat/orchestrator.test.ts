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
