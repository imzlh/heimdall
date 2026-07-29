import { assertEquals, assertExists, assertRejects, assertThrows } from "@std/assert"
import { MAX_CHAT_ASSET_BYTES } from "../config/constants.ts"
import { Database } from "./sqlite.ts"

async function freshStore(): Promise<string> {
	const { initChatStore, resetChatStoreForTesting } = await import("./chat.ts")
	resetChatStoreForTesting()
	const dir = await Deno.makeTempDir()
	await initChatStore({
		dbPath: `${dir}/chat.sqlite3`,
		filesDir: `${dir}/files`,
	})
	return dir
}

Deno.test({
	name: "chat store: conversation and messages round-trip",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const {
			addChatMessage,
			createChatConversation,
			getChatConversationDetail,
			listChatConversations,
			resetChatStoreForTesting,
			updateChatConversation,
			updateChatMessage,
		} = await import("./chat.ts")
		const dir = await freshStore()
		try {
			const conv = createChatConversation({
				title: "T",
				model: "m",
				systemPrompt: "sys",
				mode: "image",
				imageModel: "img",
			})
			const user = addChatMessage({
				conversationId: conv.id,
				role: "user",
				content: [{ type: "text", text: "hello" }],
			})
			const assistant = addChatMessage({
				conversationId: conv.id,
				role: "assistant",
				status: "streaming",
				content: [],
			})
			updateChatMessage(assistant.id, {
				status: "complete",
				content: [{ type: "text", text: "world" }],
			})

			const detail = getChatConversationDetail(conv.id)
			assertExists(detail)
			assertEquals(detail.systemPrompt, "sys")
			assertEquals(detail.mode, "image")
			assertEquals(detail.imageModel, "img")
			assertEquals(detail.messages.map((m) => m.id), [user.id, assistant.id])
			assertEquals(detail.messages[1].content, [{ type: "text", text: "world" }])

			const summaries = listChatConversations()
			assertEquals(summaries.length, 1)
			assertEquals(summaries[0].messageCount, 2)
			assertEquals(summaries[0].lastMessagePreview, "world")
			assertEquals(summaries[0].mode, "image")
			assertEquals(summaries[0].imageModel, "img")

			updateChatConversation(conv.id, { mode: "text", imageModel: "" })
			const updated = getChatConversationDetail(conv.id)
			assertEquals(updated?.mode, "text")
			assertEquals(updated?.imageModel, "")
		} finally {
			resetChatStoreForTesting()
			await Deno.remove(dir, { recursive: true })
		}
	},
})

Deno.test({
	name: "chat store: migrates legacy conversations for per-context settings",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { createChatConversation, initChatStore, resetChatStoreForTesting } = await import(
			"./chat.ts"
		)
		resetChatStoreForTesting()
		const dir = await Deno.makeTempDir()
		const dbPath = `${dir}/chat.sqlite3`
		const legacy = new Database(dbPath)
		legacy.exec(`
			create table conversations (
				id text primary key,
				title text not null,
				model text not null,
				system_prompt text not null default '',
				created_at integer not null,
				updated_at integer not null
			)
		`)
		legacy.close()
		try {
			await initChatStore({ dbPath, filesDir: `${dir}/files` })
			const conv = createChatConversation({
				model: "m",
				mode: "image",
				imageModel: "img",
			})
			assertEquals(conv.mode, "image")
			assertEquals(conv.imageModel, "img")
		} finally {
			resetChatStoreForTesting()
			await Deno.remove(dir, { recursive: true })
		}
	},
})

Deno.test({
	name: "chat store: assets are persisted and conversation delete cascades links",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const {
			addChatMessage,
			createChatAsset,
			createChatConversation,
			deleteChatConversation,
			getChatConversationDetail,
			readChatAsset,
			resetChatStoreForTesting,
		} = await import("./chat.ts")
		const dir = await freshStore()
		try {
			const conv = createChatConversation({ model: "m" })
			const asset = await createChatAsset({
				bytes: new TextEncoder().encode("png-ish"),
				mime: "image/png",
				name: "a.png",
			})
			addChatMessage({
				conversationId: conv.id,
				role: "user",
				content: [{
					type: "asset",
					assetId: asset.id,
					kind: asset.kind,
					mime: asset.mime,
					name: asset.name,
					url: asset.url,
				}],
			})

			const read = await readChatAsset(asset.id)
			assertExists(read)
			assertEquals(new TextDecoder().decode(read.bytes), "png-ish")

			assertEquals(await deleteChatConversation(conv.id), true)
			assertEquals(getChatConversationDetail(conv.id), null)
		} finally {
			resetChatStoreForTesting()
			await Deno.remove(dir, { recursive: true })
		}
	},
})

Deno.test({
	name: "chat store: message delete and fork persist server-side history edits",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const {
			addChatMessage,
			createChatAsset,
			createChatConversation,
			deleteChatMessage,
			forkChatConversation,
			getChatConversationDetail,
			readChatAsset,
			resetChatStoreForTesting,
		} = await import("./chat.ts")
		const dir = await freshStore()
		try {
			const conv = createChatConversation({ title: "Root", model: "m" })
			const asset = await createChatAsset({
				bytes: new TextEncoder().encode("asset"),
				mime: "image/png",
				name: "a.png",
			})
			const first = addChatMessage({
				conversationId: conv.id,
				role: "user",
				content: [{ type: "text", text: "one" }],
			})
			const second = addChatMessage({
				conversationId: conv.id,
				role: "assistant",
				content: [
					{ type: "text", text: "two" },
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
				role: "user",
				content: [{ type: "text", text: "three" }],
			})

			const fork = forkChatConversation({
				sourceConversationId: conv.id,
				throughMessageId: second.id,
				replacementText: "edited two",
			})
			assertExists(fork)
			assertEquals(fork.messages.length, 2)
			assertEquals(fork.messages[0].content, first.content)
			assertEquals(fork.messages[1].content[0], { type: "text", text: "edited two" })
			assertEquals(fork.messages[1].content[1], second.content[1])

			const afterDelete = await deleteChatMessage(second.id, conv.id)
			assertExists(afterDelete)
			assertEquals(afterDelete.messages.length, 2)
			assertExists(await readChatAsset(asset.id))

			assertEquals(await deleteChatMessage(fork.messages[1].id, conv.id), null)
			assertExists(await deleteChatMessage(fork.messages[1].id, fork.id))
			assertEquals(await readChatAsset(asset.id), null)
			assertEquals(getChatConversationDetail(conv.id)?.messages.length, 2)
		} finally {
			resetChatStoreForTesting()
			await Deno.remove(dir, { recursive: true })
		}
	},
})

Deno.test({
	name: "chat store: paginates conversations and messages deterministically",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const {
			addChatMessage,
			createChatConversation,
			listChatConversations,
			listChatMessages,
			resetChatStoreForTesting,
		} = await import("./chat.ts")
		const dir = await freshStore()
		try {
			const first = createChatConversation({ title: "first" })
			for (const text of ["a", "b", "c"]) {
				addChatMessage({
					conversationId: first.id,
					role: "user",
					content: [{ type: "text", text }],
				})
			}
			await new Promise((resolve) => setTimeout(resolve, 2))
			const second = createChatConversation({ title: "second" })

			assertEquals(listChatConversations({ limit: 1 })[0].id, second.id)
			assertEquals(listChatConversations({ limit: 1, offset: 1 })[0].id, first.id)
			// Newest window: limit 2 → b,c (chronological ASC within page)
			assertEquals(
				listChatMessages(first.id, { limit: 2 }).map((m) => m.content),
				[
					[{ type: "text", text: "b" }],
					[{ type: "text", text: "c" }],
				],
			)
			// offset steps further into older history: next page is just a
			assertEquals(
				listChatMessages(first.id, { limit: 2, offset: 1 }).map((m) => m.content),
				[
					[{ type: "text", text: "a" }],
					[{ type: "text", text: "b" }],
				],
			)
			assertEquals(
				listChatMessages(first.id, { limit: 2, offset: 2 }).map((m) => m.content),
				[[{ type: "text", text: "a" }]],
			)
		} finally {
			resetChatStoreForTesting()
			await Deno.remove(dir, { recursive: true })
		}
	},
})

Deno.test({
	name: "chat store: finalizeStaleStreamingMessages recovers abandoned streams",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const {
			addChatMessage,
			createChatConversation,
			finalizeStaleStreamingMessages,
			getChatConversationDetail,
			getChatMessage,
			listChatMessages,
			resetChatStoreForTesting,
		} = await import("./chat.ts")
		const dir = await freshStore()
		try {
			const conv = createChatConversation({ model: "m" })
			const stuck = addChatMessage({
				conversationId: conv.id,
				role: "assistant",
				status: "streaming",
				content: [{ type: "text", text: "partial" }],
			})
			const fresh = addChatMessage({
				conversationId: conv.id,
				role: "assistant",
				status: "streaming",
				content: [],
			})
			// Default grace leaves recently-updated streams alone (needs int64 timestamps).
			assertEquals(finalizeStaleStreamingMessages(conv.id).length, 0)
			assertEquals(getChatMessage(stuck.id)?.status, "streaming")
			assertEquals(getChatConversationDetail(conv.id)?.messages[0].status, "streaming")

			// Age-gated path: olderThanMs: 0 finalizes everything still streaming.
			const aged = finalizeStaleStreamingMessages(conv.id, { olderThanMs: 0 })
			assertEquals(aged.length, 2)
			assertEquals(getChatMessage(stuck.id)?.status, "complete")
			assertEquals(getChatMessage(stuck.id)?.content, [{ type: "text", text: "partial" }])
			assertEquals(getChatMessage(fresh.id)?.status, "complete")
			assertEquals(listChatMessages(conv.id).every((m) => m.status !== "streaming"), true)

			// force is equivalent for open streams
			const again = addChatMessage({
				conversationId: conv.id,
				role: "assistant",
				status: "streaming",
				content: [{ type: "text", text: "x" }],
			})
			assertEquals(finalizeStaleStreamingMessages(conv.id, { force: true }).map((m) => m.id), [
				again.id,
			])
		} finally {
			resetChatStoreForTesting()
			await Deno.remove(dir, { recursive: true })
		}
	},
})

Deno.test({
	name: "chat store: rejects oversized assets before writing metadata",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { createChatAsset, resetChatStoreForTesting } = await import("./chat.ts")
		const dir = await freshStore()
		try {
			await assertRejects(
				() =>
					createChatAsset({
						bytes: new Uint8Array(MAX_CHAT_ASSET_BYTES + 1),
						mime: "application/octet-stream",
						name: "too-large.bin",
					}),
				Error,
				"asset exceeds",
			)
		} finally {
			resetChatStoreForTesting()
			await Deno.remove(dir, { recursive: true })
		}
	},
})

Deno.test({
	name: "chat store: enforces one active run and protects active conversation history",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const {
			ChatRunConflictError,
			createChatConversation,
			createChatRun,
			deleteChatConversation,
			finishChatRun,
			hasActiveChatRun,
			resetChatStoreForTesting,
			updateChatConversation,
		} = await import("./chat.ts")
		const dir = await freshStore()
		try {
			const conv = createChatConversation({ model: "m" })
			const runId = createChatRun(conv.id, "m")
			assertEquals(hasActiveChatRun(conv.id), true)
			assertThrows(() => createChatRun(conv.id, "m"), ChatRunConflictError)
			assertThrows(
				() => updateChatConversation(conv.id, { title: "changed" }),
				ChatRunConflictError,
			)
			await assertRejects(() => deleteChatConversation(conv.id), ChatRunConflictError)
			finishChatRun(runId, "complete")
			assertEquals(hasActiveChatRun(conv.id), false)
			assertEquals(await deleteChatConversation(conv.id), true)
		} finally {
			resetChatStoreForTesting()
			await Deno.remove(dir, { recursive: true })
		}
	},
})

Deno.test({
	name: "chat store: startup recovers interrupted runs and streaming messages",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const {
			createChatConversation,
			getChatMessage,
			hasActiveChatRun,
			initChatStore,
			resetChatStoreForTesting,
			startChatTurn,
		} = await import("./chat.ts")
		resetChatStoreForTesting()
		const dir = await Deno.makeTempDir()
		const options = { dbPath: `${dir}/chat.sqlite3`, filesDir: `${dir}/files` }
		try {
			await initChatStore(options)
			const conv = createChatConversation({ model: "m" })
			const turn = startChatTurn({
				conversationId: conv.id,
				runModel: "m",
				userContent: [{ type: "text", text: "hello" }],
				userModel: "m",
				assistantModel: "m",
			})
			assertEquals(hasActiveChatRun(conv.id), true)
			resetChatStoreForTesting()
			await initChatStore(options)
			assertEquals(hasActiveChatRun(conv.id), false)
			assertEquals(getChatMessage(turn.assistant.id)?.status, "complete")
		} finally {
			resetChatStoreForTesting()
			await Deno.remove(dir, { recursive: true })
		}
	},
})

Deno.test({
	name: "chat store: attachment linking is atomic and unlinked assets are reclaimable",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const {
			addChatMessage,
			createChatAsset,
			createChatConversation,
			deleteUnlinkedChatAsset,
			getChatConversationDetail,
			pruneUnlinkedChatAssets,
			readChatAsset,
			resetChatStoreForTesting,
		} = await import("./chat.ts")
		const dir = await freshStore()
		try {
			const conv = createChatConversation({ model: "m" })
			assertThrows(() =>
				addChatMessage({
					conversationId: conv.id,
					role: "user",
					content: [{
						type: "asset",
						assetId: "asset_missing",
						kind: "image",
						mime: "image/png",
						url: "/missing",
					}],
				})
			)
			assertEquals(getChatConversationDetail(conv.id)?.messages.length, 0)

			const first = await createChatAsset({
				bytes: new Uint8Array([1]),
				mime: "image/png",
				name: "first.png",
			})
			assertEquals(await deleteUnlinkedChatAsset(first.id), "deleted")
			assertEquals(await readChatAsset(first.id), null)

			const second = await createChatAsset({
				bytes: new Uint8Array([2]),
				mime: "image/png",
				name: "second.png",
			})
			assertEquals(await pruneUnlinkedChatAssets(0), 1)
			assertEquals(await readChatAsset(second.id), null)
		} finally {
			resetChatStoreForTesting()
			await Deno.remove(dir, { recursive: true })
		}
	},
})
