import { assertEquals, assertNotEquals } from "@std/assert"
import { createChatApi } from "./chat.ts"

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0])
const GIF_BYTES = new TextEncoder().encode("GIF89a\u0000\u0000")
const WEBP_BYTES = (() => {
	const bytes = new Uint8Array(16)
	bytes.set(new TextEncoder().encode("RIFF"), 0)
	bytes.set(new TextEncoder().encode("WEBP"), 8)
	return bytes
})()

/** Post one file to the upload route exactly as a browser multipart form would. */
async function upload(
	app: ReturnType<typeof createChatApi>,
	name: string,
	type: string,
	bytes: Uint8Array<ArrayBuffer>,
): Promise<Response> {
	const form = new FormData()
	form.set("file", new File([bytes], name, { type }), name)
	return await app.request("/assets", { method: "POST", body: form })
}

async function withChatStore(
	fn: (app: ReturnType<typeof createChatApi>) => Promise<void>,
	options: { maxStoredAssetBytes?: number } = {},
) {
	const { initChatStore, resetChatStoreForTesting } = await import("../store/chat.ts")
	resetChatStoreForTesting()
	const dir = await Deno.makeTempDir()
	try {
		await initChatStore({
			dbPath: `${dir}/chat.sqlite3`,
			filesDir: `${dir}/files`,
			...options,
		})
		await fn(createChatApi())
	} finally {
		resetChatStoreForTesting()
		await Deno.remove(dir, { recursive: true })
	}
}

Deno.test({
	name: "chat asset uploads report exhausted server storage as 507",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		await withChatStore(async (app) => {
			assertEquals((await upload(app, "first.png", "image/png", PNG_BYTES)).status, 200)

			const full = await upload(app, "second.png", "image/png", PNG_BYTES)
			assertEquals(full.status, 507)
			const body = await full.json()
			assertEquals(body.error.type, "insufficient_storage")
			assertEquals(String(body.error.message).includes("store is full"), true)
		}, { maxStoredAssetBytes: PNG_BYTES.byteLength })
	},
})

Deno.test({
	name: "chat asset uploads report storage failures as server errors",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		await withChatStore(async (app) => {
			const { closeChatStore } = await import("../store/chat.ts")
			closeChatStore()

			const failed = await upload(app, "image.png", "image/png", PNG_BYTES)
			assertEquals(failed.status, 500)
			assertEquals(await failed.json(), {
				error: { message: "internal server error", type: "server_error" },
			})
		})
	},
})

Deno.test("chat asset uploads keep malformed multipart input as a client error", () => {
	return withChatStore(async (app) => {
		const response = await app.request("/assets", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "{}",
		})
		assertEquals(response.status, 400)
		assertEquals((await response.json()).error.type, "invalid_request_error")
	})
})

Deno.test({
	name: "chat request bodies time out instead of holding a connection indefinitely",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		await withChatStore(async () => {
			const app = createChatApi({ requestBodyTimeoutMs: 5 })
			const stalledBody = () =>
				new ReadableStream<Uint8Array>({
					start(controller) {
						controller.enqueue(new TextEncoder().encode("{"))
					},
				})

			for (const path of ["/conversations", "/assets"]) {
				const response = await app.request(path, { method: "POST", body: stalledBody() })
				assertEquals(response.status, 408)
				const body = await response.json()
				assertEquals(body.error.type, "request_timeout")
				assertEquals(String(body.error.message).includes("timed out"), true)
			}
		})
	},
})

/**
 * Seed a KV with one image-capable channel, one text-only channel, and one the
 * probe marked unreachable, then serve `/models` from it.
 */
async function modelsRouteBody(): Promise<{
	object: string
	data: Array<{ id: string; object: string; created: number; owned_by: string }>
}> {
	const { closeKv, setKvForTesting } = await import("../store/kv.ts")
	const { upsertChannel } = await import("../store/channels.ts")
	const { setCapabilities } = await import("../store/capabilities.ts")
	const { invalidateModelCatalog } = await import("../core/models/discovery.ts")
	const kv = await Deno.openKv(":memory:")
	setKvForTesting(kv)
	try {
		const channel = (id: string, baseUrl: string) => ({
			id,
			name: id,
			enabled: true,
			priority: 0,
			apiKey: "sk-test",
			compat: { openai: { baseUrl } },
			createdAt: "",
			updatedAt: "",
		})
		await upsertChannel(channel("imaging", "https://imaging.example"))
		await setCapabilities("imaging", {
			probedAt: 0,
			openai: {
				reachable: true,
				endpoints: { models: true, chat: true, images: true },
				models: ["dall-e-3"],
				modelModalities: { "dall-e-3": { output: ["image"] } },
			},
		})
		await upsertChannel(channel("text", "https://text.example"))
		await setCapabilities("text", {
			probedAt: 0,
			openai: { reachable: true, endpoints: { models: true, chat: true }, models: ["gpt-4o"] },
		})
		await upsertChannel(channel("broken", "https://broken.example"))
		await setCapabilities("broken", {
			probedAt: 0,
			openai: {
				reachable: false,
				endpoints: { models: true, chat: true, images: true },
				models: ["ghost-model"],
			},
		})
		// The catalog is cached behind a TTL, so a test seeding KV afterwards must
		// invalidate or it would assert against an unrelated snapshot.
		invalidateModelCatalog()
		const res = await createChatApi().request("/models")
		assertEquals(res.status, 200)
		return await res.json()
	} finally {
		invalidateModelCatalog()
		closeKv()
	}
}

Deno.test({
	name: "chat models route excludes a model the upstream declares image-only",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const { closeKv, setKvForTesting } = await import("../store/kv.ts")
		const { upsertChannel } = await import("../store/channels.ts")
		const { setCapabilities } = await import("../store/capabilities.ts")
		const { invalidateModelCatalog } = await import("../core/models/discovery.ts")
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		try {
			await upsertChannel({
				id: "both",
				name: "both",
				enabled: true,
				priority: 0,
				apiKey: "sk-test",
				compat: { openai: { baseUrl: "https://both.example" } },
				createdAt: "",
				updatedAt: "",
			})
			await setCapabilities("both", {
				probedAt: 0,
				openai: {
					reachable: true,
					endpoints: { models: true, chat: true, images: true },
					models: ["chatty", "painter", "undeclared"],
					modelModalities: {
						chatty: { output: ["text"] },
						painter: { output: ["image"] },
					},
				},
			})
			invalidateModelCatalog()
			const res = await createChatApi().request("/models")
			assertEquals(res.status, 200)
			const body = await res.json() as { data: Array<{ id: string }> }
			// A dedicated generator answers "model is not found" for a completion, so
			// offering it as a chat model is an offer that cannot be taken. The model
			// the upstream said nothing about stays available: absence of modality
			// data is not a denial.
			assertEquals(body.data.map((entry) => entry.id), ["chatty", "undeclared"])
			// Image execution is configured in the admin settings, never offered as a
			// second model picker on the chat page.
			assertEquals(Object.hasOwn(body, "imageModels"), false)
		} finally {
			invalidateModelCatalog()
			closeKv()
		}
	},
})

Deno.test({
	name: "chat routes are metered, with a tighter budget for uploads",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const { resetRateLimits } = await import("../util/ratelimit.ts")
		const { CHAT_RATE_LIMIT_PER_MIN, CHAT_UPLOAD_RATE_LIMIT_PER_MIN } = await import(
			"../config/constants.ts"
		)
		// The upload budget has to be the smaller of the two or it would never be
		// the binding constraint and the disk-write path would go unbounded.
		assertEquals(CHAT_UPLOAD_RATE_LIMIT_PER_MIN < CHAT_RATE_LIMIT_PER_MIN, true)
		await withChatStore(async (app) => {
			resetRateLimits()
			try {
				// Uploads exhaust their own bucket first, while the general chat
				// allowance is still far from spent.
				let limited = 0
				for (let i = 0; i < CHAT_UPLOAD_RATE_LIMIT_PER_MIN + 3; i++) {
					const res = await upload(app, "a.png", "image/png", PNG_BYTES)
					if (res.status === 429) limited++
					else await res.body?.cancel()
				}
				assertEquals(limited, 3)
				// A read is not an upload, so it draws only on the general budget and
				// still succeeds: a burst of attachments must not lock the page.
				const read = await app.request("/conversations")
				assertEquals(read.status, 200)
				await read.body?.cancel()

				// Spending the general budget then closes everything, including reads.
				resetRateLimits()
				for (let i = 0; i < CHAT_RATE_LIMIT_PER_MIN; i++) {
					const res = await app.request("/conversations")
					await res.body?.cancel()
				}
				const exhausted = await app.request("/conversations")
				assertEquals(exhausted.status, 429)
				const body = await exhausted.json()
				assertEquals(body.error.type, "rate_limit_error")
			} finally {
				resetRateLimits()
			}
		})
	},
})

Deno.test({
	name: "chat models route keeps the OpenAI listing shape byte-for-byte",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const body = await modelsRouteBody()
		// `data` must stay exactly the OpenAI listing every existing reader parses.
		// Narrowing or re-keying it would break the chat picker and any other
		// consumer that has not been updated in step.
		assertEquals(body.object, "list")
		assertEquals(body.data, [
			{ id: "gpt-4o", object: "model", created: 0, owned_by: "heimdall" },
		])
	},
})

Deno.test({
	name: "chat models route excludes unreachable and image-only models",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const body = await modelsRouteBody()
		// The unreachable channel's model is absent: routing refuses it, so
		// advertising it would promise an entry that answers 503.
		assertEquals(body.data.map((entry) => entry.id), ["gpt-4o"])
		assertEquals(Object.hasOwn(body, "imageModels"), false)
	},
})

Deno.test({
	name: "chat models route never exposes an image-model side channel",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const { closeKv, setKvForTesting } = await import("../store/kv.ts")
		const { upsertChannel } = await import("../store/channels.ts")
		const { setCapabilities } = await import("../store/capabilities.ts")
		const { invalidateModelCatalog } = await import("../core/models/discovery.ts")
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		try {
			await upsertChannel({
				id: "text",
				name: "text",
				enabled: true,
				priority: 0,
				apiKey: "sk-test",
				compat: { openai: { baseUrl: "https://text.example" } },
				createdAt: "",
				updatedAt: "",
			})
			await setCapabilities("text", {
				probedAt: 0,
				openai: { reachable: true, endpoints: { models: true, chat: true }, models: ["gpt-4o"] },
			})
			invalidateModelCatalog()
			const body = await (await createChatApi().request("/models")).json()
			assertEquals(body.data.map((entry: { id: string }) => entry.id), ["gpt-4o"])
			assertEquals(Object.hasOwn(body, "imageModels"), false)
		} finally {
			invalidateModelCatalog()
			closeKv()
		}
	},
})

Deno.test({
	name: "chat API returns client errors for malformed JSON and field types",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: () =>
		withChatStore(async (app) => {
			assertEquals((await app.request("/conversations", { method: "POST", body: "{" })).status, 400)
			assertEquals(
				(await app.request("/conversations", {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ reasoningEffort: "extreme" }),
				})).status,
				400,
			)
			assertEquals(
				(await app.request("/conversations", { method: "POST", body: "null" })).status,
				400,
			)
			const created = await app.request("/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ title: "valid" }),
			})
			assertEquals(created.status, 201)
			const id = (await created.json()).conversation.id
			assertEquals(
				(await app.request(`/conversations/${id}`, {
					method: "PUT",
					body: JSON.stringify({ title: 42 }),
				})).status,
				400,
			)
			assertEquals(
				(await app.request(`/conversations/${id}/fork`, {
					method: "POST",
					body: JSON.stringify({ messageId: [], includeMessage: "yes" }),
				})).status,
				400,
			)
		}),
})

Deno.test({
	name: "chat API ignores legacy direct-image fields on create and update",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: () =>
		withChatStore(async (app) => {
			const createdResponse = await app.request("/conversations", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					model: "chat-model",
					mode: "image",
					imageModel: "client-selected-image-model",
				}),
			})
			assertEquals(createdResponse.status, 201)
			const created = (await createdResponse.json()).conversation
			assertEquals(created.mode, "text")
			assertEquals(created.imageModel, "")

			const updatedResponse = await app.request(`/conversations/${created.id}`, {
				method: "PUT",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ mode: "image", imageModel: "another-image-model" }),
			})
			assertEquals(updatedResponse.status, 200)
			const updated = (await updatedResponse.json()).conversation
			assertEquals(updated.mode, "text")
			assertEquals(updated.imageModel, "")
		}),
})

Deno.test({
	name: "chat API rejects cross-origin writes and active-run destructive changes",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: () =>
		withChatStore(async (app) => {
			const crossOrigin = await app.request("http://localhost/conversations", {
				method: "POST",
				headers: { origin: "https://evil.example" },
				body: "{}",
			})
			assertEquals(crossOrigin.status, 403)

			const { createChatConversation, createChatRun, finishChatRun } = await import(
				"../store/chat.ts"
			)
			const conversation = createChatConversation({ model: "m" })
			const runId = createChatRun(conversation.id, "m")
			assertEquals(
				(await app.request(`/conversations/${conversation.id}`, { method: "DELETE" })).status,
				409,
			)
			finishChatRun(runId, "complete")
			assertEquals(
				(await app.request(`/conversations/${conversation.id}`, { method: "DELETE" })).status,
				200,
			)
		}),
})

Deno.test({
	name: "chat API lets clients remove an unlinked upload",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: () =>
		withChatStore(async (app) => {
			const { createChatAsset } = await import("../store/chat.ts")
			const asset = await createChatAsset({
				bytes: new Uint8Array([1, 2, 3]),
				mime: "image/png",
				name: "unused.png",
			})
			assertEquals((await app.request(`/assets/${asset.id}`, { method: "DELETE" })).status, 200)
			assertEquals((await app.request(`/assets/${asset.id}`)).status, 404)
		}),
})

Deno.test({
	name: "a signed asset link is honoured, and a bad signature is refused outright",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: () =>
		withChatStore(async (app) => {
			const { createChatAsset } = await import("../store/chat.ts")
			const { signedAssetPath } = await import("../store/asset-links.ts")
			const asset = await createChatAsset({
				bytes: new Uint8Array([137, 80, 78, 71]),
				mime: "image/png",
				name: "shared.png",
			})

			// The page itself sends no signature — `asset.url` is a plain relative path —
			// so the unsigned path must keep working exactly as before.
			assertEquals((await app.request(`/assets/${asset.id}`)).status, 200)

			// A link minted for an upstream to fetch off-origin. The minted path is
			// absolute on the gateway (`/api/chat/assets/...`) while this test app is
			// mounted at the chat root, so only the query is reused here.
			const url = new URL(await signedAssetPath(asset.id), "http://x")
			const exp = url.searchParams.get("exp")
			const sig = url.searchParams.get("sig")
			assertEquals((await app.request(`/assets/${asset.id}?exp=${exp}&sig=${sig}`)).status, 200)

			// A present-but-wrong signature is refused rather than falling through to the
			// unsigned path. Otherwise the expiry would be decoration: anyone could drop
			// the query string and get the bytes anyway.
			const tampered = `/assets/${asset.id}?exp=${exp}&sig=wrong`
			assertEquals((await app.request(tampered)).status, 403)

			// An extended deadline must not verify, or the TTL bounds nothing.
			const extended = `/assets/${asset.id}?exp=${Number(exp) + 600_000}&sig=${sig}`
			assertEquals((await app.request(extended)).status, 403)

			// An expiry with no signature is still a signed-link attempt, and refused.
			assertEquals((await app.request(`/assets/${asset.id}?exp=${exp}`)).status, 403)
		}),
})

Deno.test({
	name: "chat API accepts only real image bytes for the four supported formats",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: () =>
		withChatStore(async (app) => {
			const cases: Array<[string, string, Uint8Array<ArrayBuffer>, string]> = [
				["a.png", "image/png", PNG_BYTES, ".png"],
				["a.jpg", "image/jpeg", JPEG_BYTES, ".jpg"],
				["a.gif", "image/gif", GIF_BYTES, ".gif"],
				["a.webp", "image/webp", WEBP_BYTES, ".webp"],
			]
			for (const [name, type, bytes, ext] of cases) {
				const res = await upload(app, name, type, bytes)
				assertEquals(res.status, 200, `${name} was rejected`)
				const { asset } = await res.json()
				assertEquals(asset.mime, type)
				assertEquals(asset.kind, "image")
				assertEquals(asset.path.endsWith(ext), true, `${name} stored as ${asset.path}`)
			}

			// A jpeg announced as image/jpg is the same format under a common alias,
			// so it is normalized rather than refused.
			const alias = await upload(app, "alias.jpg", "image/jpg", JPEG_BYTES)
			assertEquals(alias.status, 200)
			assertEquals((await alias.json()).asset.mime, "image/jpeg")
		}),
})

Deno.test({
	name: "chat API rejects declared image types whose bytes are not that image",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: () =>
		withChatStore(async (app) => {
			// Bytes that are no supported image at all, however they are declared.
			const html = new TextEncoder().encode("<html>not a png</html>")
			const lying = await upload(app, "x.png", "image/png", html)
			assertEquals(lying.status, 400)
			assertEquals(
				(await lying.json()).error.message.includes("not a supported image"),
				true,
			)

			// Cross-format lies reach the mismatch check: real PNG bytes, declared gif.
			const crossed = await upload(app, "x.gif", "image/gif", PNG_BYTES)
			assertEquals(crossed.status, 400)
			assertEquals((await crossed.json()).error.message.includes("do not match"), true)

			// Truncated headers cannot pass as a valid image either.
			const stub = await upload(app, "x.png", "image/png", PNG_BYTES.subarray(0, 3))
			assertEquals(stub.status, 400)

			const empty = await upload(app, "x.png", "image/png", new Uint8Array())
			assertEquals(empty.status, 400)

			// Nothing was stored for any rejected upload.
			const { listChatConversations } = await import("../store/chat.ts")
			assertEquals(listChatConversations().length, 0)
		}),
})

Deno.test({
	name: "chat API refuses upload types the chat product cannot send to a provider",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: () =>
		withChatStore(async (app) => {
			const text = new TextEncoder().encode("plain")
			const refused: Array<[string, string]> = [
				["x.html", "text/html"],
				["x.svg", "image/svg+xml"],
				["x.exe", "application/octet-stream"],
				["x.php", "application/x-httpd-php"],
				["x.js", "text/javascript"],
				["x.pdf", "application/pdf"],
			]
			for (const [name, type] of refused) {
				const res = await upload(app, name, type, text)
				assertEquals(res.status, 400, `${name} (${type}) was accepted`)
				const message = (await res.json()).error.message
				assertNotEquals(message, "")
			}
		}),
})

Deno.test({
	name: "chat API stores the extension of the verified type, not of the upload name",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: () =>
		withChatStore(async (app) => {
			// Real PNG bytes under an executable name: the name must not decide what
			// lands on disk, or filesDir accumulates attacker-chosen extensions.
			const res = await upload(app, "payload.exe", "image/png", PNG_BYTES)
			assertEquals(res.status, 200)
			const { asset } = await res.json()
			assertEquals(asset.path.endsWith(".png"), true, `stored as ${asset.path}`)
			assertEquals(asset.path.includes(".exe"), false)
		}),
})
