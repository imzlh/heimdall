import { assertEquals } from "@std/assert"
import { createChatApi } from "./chat.ts"

async function withChatStore(fn: (app: ReturnType<typeof createChatApi>) => Promise<void>) {
	const { initChatStore, resetChatStoreForTesting } = await import("../store/chat.ts")
	resetChatStoreForTesting()
	const dir = await Deno.makeTempDir()
	try {
		await initChatStore({ dbPath: `${dir}/chat.sqlite3`, filesDir: `${dir}/files` })
		await fn(createChatApi())
	} finally {
		resetChatStoreForTesting()
		await Deno.remove(dir, { recursive: true })
	}
}

Deno.test({
	name: "chat API returns client errors for malformed JSON and field types",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: () =>
		withChatStore(async (app) => {
			assertEquals((await app.request("/conversations", { method: "POST", body: "{" })).status, 400)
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
