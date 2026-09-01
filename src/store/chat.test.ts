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

/** Backdate a row through a separate connection so the store's own writes are not involved. */
function backdateMessage(dbPath: string, messageId: string, updatedAt: number): void {
	const side = new Database(dbPath)
	try {
		side.prepare("update messages set updated_at = ? where id = ?").run(updatedAt, messageId)
	} finally {
		side.close()
	}
}

function readMessageUpdatedAt(dbPath: string, messageId: string): number | undefined {
	const side = new Database(dbPath)
	try {
		return side.prepare("select updated_at from messages where id = ?").get<
			{ updated_at: number }
		>(messageId)?.updated_at
	} finally {
		side.close()
	}
}

function readConversationUpdatedAt(dbPath: string, conversationId: string): number | undefined {
	const side = new Database(dbPath)
	try {
		return side.prepare("select updated_at from conversations where id = ?").get<
			{ updated_at: number }
		>(conversationId)?.updated_at
	} finally {
		side.close()
	}
}

/**
 * Count rows in `table` through a separate connection, so the assertion sees
 * what is actually committed on disk rather than the store's own view.
 */
function countRows(
	dbPath: string,
	table: "conversations" | "messages" | "runs" | "events",
): number {
	const side = new Database(dbPath)
	try {
		return side.prepare(`select count(*) as n from ${table}`).get<{ n: number }>()?.n ?? -1
	} finally {
		side.close()
	}
}

/** Concatenated event payloads, used to prove message text is really gone. */
function readEventPayloads(dbPath: string): string {
	const side = new Database(dbPath)
	try {
		return side.prepare("select payload_json from events").all<{ payload_json: string }>()
			.map((row) => row.payload_json).join("\n")
	} finally {
		side.close()
	}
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
				reasoningEffort: "high",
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
			assertEquals(detail.reasoningEffort, "high")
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
			assertEquals(summaries[0].reasoningEffort, "high")

			updateChatConversation(conv.id, { mode: "text", imageModel: "", reasoningEffort: "low" })
			const updated = getChatConversationDetail(conv.id)
			assertEquals(updated?.mode, "text")
			assertEquals(updated?.imageModel, "")
			assertEquals(updated?.reasoningEffort, "low")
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
	name: "chat store: an asset table without provenance gains it without losing rows",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const {
			createChatAsset,
			getChatConversationDetail,
			initChatStore,
			readChatAsset,
			resetChatStoreForTesting,
		} = await import("./chat.ts")
		resetChatStoreForTesting()
		const dir = await Deno.makeTempDir()
		const dbPath = `${dir}/chat.sqlite3`
		const now = Date.now()
		const legacy = new Database(dbPath)
		// The schema as it stood before generated images recorded their prompt.
		legacy.exec(`
			create table conversations (
				id text primary key, title text not null, model text not null,
				system_prompt text not null default '', created_at integer not null,
				updated_at integer not null
			);
			create table messages (
				id text primary key,
				conversation_id text not null references conversations(id) on delete cascade,
				role text not null, content_json text not null, status text not null,
				model text, metadata_json text, created_at integer not null,
				updated_at integer not null
			);
			create table assets (
				id text primary key, kind text not null, mime text not null, name text not null,
				size integer not null, sha256 text not null, path text not null,
				created_at integer not null
			);
			create table message_assets (
				message_id text not null references messages(id) on delete cascade,
				asset_id text not null references assets(id) on delete cascade,
				position integer not null, primary key (message_id, asset_id)
			);
		`)
		legacy.prepare(
			"insert into conversations (id,title,model,created_at,updated_at) values (?,?,?,?,?)",
		).run("conv_legacy", "old", "m", now, now)
		const content = JSON.stringify([
			{ type: "text", text: "here you go" },
			{
				type: "asset",
				assetId: "asset_legacy01",
				kind: "generated_image",
				mime: "image/png",
				name: "old.png",
				url: "/api/chat/assets/asset_legacy01",
			},
		])
		legacy.prepare(
			"insert into messages (id,conversation_id,role,content_json,status,created_at,updated_at)" +
				" values (?,?,?,?,?,?,?)",
		).run("msg_legacy", "conv_legacy", "assistant", content, "complete", now, now)
		legacy.prepare(
			"insert into assets (id,kind,mime,name,size,sha256,path,created_at)" +
				" values (?,?,?,?,?,?,?,?)",
		).run("asset_legacy01", "generated_image", "image/png", "old.png", 4, "abcd", "ab/old.png", now)
		legacy.prepare("insert into message_assets (message_id,asset_id,position) values (?,?,?)")
			.run("msg_legacy", "asset_legacy01", 0)
		legacy.close()
		// The file has to exist or orphan reconciliation is what the test measures.
		await Deno.mkdir(`${dir}/files/ab`, { recursive: true })
		await Deno.writeFile(`${dir}/files/ab/old.png`, new Uint8Array([137, 80, 78, 71]))
		try {
			await initChatStore({ dbPath, filesDir: `${dir}/files` })

			// The turn and its image survive the migration intact.
			const detail = getChatConversationDetail("conv_legacy")
			assertEquals(detail?.messages.length, 1)
			assertEquals(detail?.messages[0].content.map((part) => part.type), ["text", "asset"])
			// No prompt is invented for it. Attributing an image to text nobody wrote
			// would put that text in front of the model as its own instruction.
			const stored = await readChatAsset("asset_legacy01")
			assertExists(stored)
			assertEquals(stored.asset.prompt, undefined)

			// A new one records and returns its provenance.
			const fresh = await createChatAsset({
				bytes: new Uint8Array([137, 80, 78, 71, 1]),
				mime: "image/png",
				kind: "generated_image",
				prompt: "a red bicycle in the rain",
			})
			assertEquals(fresh.prompt, "a red bicycle in the rain")
			assertEquals((await readChatAsset(fresh.id))?.asset.prompt, "a red bicycle in the rain")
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
				content: [
					{ type: "text", text: "partial" },
					{
						type: "image_generation",
						generationId: "image_0_0",
						prompt: "a lighthouse",
						status: "generating",
					},
					{
						type: "tool_activity",
						callId: "call_search",
						name: "web_search",
						status: "running",
						detail: "latest release",
					},
				],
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
			assertEquals(getChatMessage(stuck.id)?.content, [
				{ type: "text", text: "partial" },
				{
					type: "image_generation",
					generationId: "image_0_0",
					prompt: "a lighthouse",
					status: "failed",
					message: "生成已中断",
				},
				{
					type: "tool_activity",
					callId: "call_search",
					name: "web_search",
					status: "error",
					detail: "latest release",
					message: "执行已中断",
				},
			])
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
			const { updateChatMessage } = await import("./chat.ts")
			updateChatMessage(turn.assistant.id, {
				content: [{
					type: "tool_activity",
					callId: "call_clock",
					name: "current_time",
					status: "running",
				}],
			})
			assertEquals(hasActiveChatRun(conv.id), true)
			resetChatStoreForTesting()
			await initChatStore(options)
			assertEquals(hasActiveChatRun(conv.id), false)
			assertEquals(getChatMessage(turn.assistant.id)?.status, "complete")
			assertEquals(getChatMessage(turn.assistant.id)?.content, [{
				type: "tool_activity",
				callId: "call_clock",
				name: "current_time",
				status: "error",
				message: "执行已中断",
			}])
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

Deno.test({
	name: "chat store: reading a conversation never writes (stale streams projected in memory)",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const {
			STALE_STREAMING_MS,
			addChatMessage,
			createChatConversation,
			getChatConversationDetail,
			getChatMessage,
			resetChatStoreForTesting,
		} = await import("./chat.ts")
		const dir = await freshStore()
		const dbPath = `${dir}/chat.sqlite3`
		try {
			const conv = createChatConversation({ model: "m" })
			const stuck = addChatMessage({
				conversationId: conv.id,
				role: "assistant",
				status: "streaming",
				content: [{
					type: "image_generation",
					generationId: "image_0_0",
					prompt: "a lighthouse",
					status: "generating",
				}],
			})
			const staleAt = Date.now() - STALE_STREAMING_MS - 5_000
			backdateMessage(dbPath, stuck.id, staleAt)
			const convUpdatedBefore = readConversationUpdatedAt(dbPath, conv.id)

			// Contract preserved: an aged-out stream is not surfaced as "generating".
			const detail = getChatConversationDetail(conv.id)
			assertExists(detail)
			assertEquals(detail.messages.length, 1)
			assertEquals(detail.messages[0].status, "complete")
			assertEquals(detail.messages[0].content, [{
				type: "image_generation",
				generationId: "image_0_0",
				prompt: "a lighthouse",
				status: "failed",
				message: "生成已中断",
			}])

			// ...but the read left the database untouched.
			assertEquals(readMessageUpdatedAt(dbPath, stuck.id), staleAt)
			assertEquals(readConversationUpdatedAt(dbPath, conv.id), convUpdatedBefore)
			assertEquals(getChatMessage(stuck.id)?.status, "streaming")

			// Repeated reads stay stable and still write nothing.
			assertEquals(getChatConversationDetail(conv.id)?.messages[0].status, "complete")
			assertEquals(readMessageUpdatedAt(dbPath, stuck.id), staleAt)
		} finally {
			resetChatStoreForTesting()
			await Deno.remove(dir, { recursive: true })
		}
	},
})

Deno.test({
	name: "chat store: fresh and active-run streams still read as streaming",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const {
			STALE_STREAMING_MS,
			addChatMessage,
			createChatConversation,
			getChatConversationDetail,
			resetChatStoreForTesting,
			startChatTurn,
		} = await import("./chat.ts")
		const dir = await freshStore()
		const dbPath = `${dir}/chat.sqlite3`
		try {
			// In-flight turn: the run is active, so even an aged row stays streaming.
			const active = createChatConversation({ model: "m" })
			const turn = startChatTurn({
				conversationId: active.id,
				runModel: "m",
				userContent: [{ type: "text", text: "hi" }],
				userModel: "m",
				assistantModel: "m",
			})
			backdateMessage(dbPath, turn.assistant.id, Date.now() - STALE_STREAMING_MS - 5_000)
			assertEquals(getChatConversationDetail(active.id)?.messages[1].status, "streaming")

			// No run at all, but inside the grace window: still streaming.
			const fresh = createChatConversation({ model: "m" })
			addChatMessage({
				conversationId: fresh.id,
				role: "assistant",
				status: "streaming",
				content: [],
			})
			assertEquals(getChatConversationDetail(fresh.id)?.messages[0].status, "streaming")
		} finally {
			resetChatStoreForTesting()
			await Deno.remove(dir, { recursive: true })
		}
	},
})

Deno.test({
	name: "chat store: sweepStaleStreamingMessages finalizes across conversations",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const {
			addChatMessage,
			createChatConversation,
			createChatRun,
			getChatMessage,
			resetChatStoreForTesting,
			sweepStaleStreamingMessages,
		} = await import("./chat.ts")
		const dir = await freshStore()
		try {
			const first = createChatConversation({ model: "m" })
			const second = createChatConversation({ model: "m" })
			const guarded = createChatConversation({ model: "m" })
			const a = addChatMessage({
				conversationId: first.id,
				role: "assistant",
				status: "streaming",
				content: [{ type: "text", text: "a" }],
			})
			const b = addChatMessage({
				conversationId: second.id,
				role: "assistant",
				status: "streaming",
				content: [{ type: "text", text: "b" }],
			})
			const c = addChatMessage({
				conversationId: guarded.id,
				role: "assistant",
				status: "streaming",
				content: [{ type: "text", text: "c" }],
			})
			createChatRun(guarded.id, "m")

			// Age gate holds for the sweep too.
			assertEquals(sweepStaleStreamingMessages().length, 0)

			const swept = sweepStaleStreamingMessages({ olderThanMs: 0 })
			assertEquals(swept.map((m) => m.id).sort(), [a.id, b.id].sort())
			assertEquals(getChatMessage(a.id)?.status, "complete")
			assertEquals(getChatMessage(a.id)?.content, [{ type: "text", text: "a" }])
			assertEquals(getChatMessage(b.id)?.status, "complete")
			// Conversation with an active run is skipped.
			assertEquals(getChatMessage(c.id)?.status, "streaming")

			// Idempotent: nothing left to finalize.
			assertEquals(sweepStaleStreamingMessages({ olderThanMs: 0 }).length, 0)
		} finally {
			resetChatStoreForTesting()
			await Deno.remove(dir, { recursive: true })
		}
	},
})

Deno.test({
	name: "chat store: reconcileOrphanAssetFiles reclaims aged DB-less files only",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const {
			addChatMessage,
			createChatAsset,
			createChatConversation,
			reconcileOrphanAssetFiles,
			resetChatStoreForTesting,
		} = await import("./chat.ts")
		const dir = await freshStore()
		const filesDir = `${dir}/files`
		try {
			// Linked asset with a DB row, deliberately aged: must survive.
			const conv = createChatConversation({ model: "m" })
			const linked = await createChatAsset({
				bytes: new TextEncoder().encode("keep-me"),
				mime: "image/png",
				name: "keep.png",
			})
			addChatMessage({
				conversationId: conv.id,
				role: "user",
				content: [{
					type: "asset",
					assetId: linked.id,
					kind: linked.kind,
					mime: linked.mime,
					name: linked.name,
					url: linked.url,
				}],
			})
			const linkedFull = `${filesDir}/${linked.path}`
			const aged = new Date(Date.now() - 10 * 60_000)
			await Deno.utime(linkedFull, aged, aged)

			// Orphan simulating a crash between writeFile and the metadata insert.
			await Deno.mkdir(`${filesDir}/ab`, { recursive: true })
			const oldOrphan = `${filesDir}/ab/asset_old.png`
			await Deno.writeFile(oldOrphan, new Uint8Array([1, 2, 3]))
			await Deno.utime(oldOrphan, aged, aged)

			// Orphan that is still brand new: an upload could be in flight.
			const newOrphan = `${filesDir}/ab/asset_new.png`
			await Deno.writeFile(newOrphan, new Uint8Array([4, 5, 6]))

			assertEquals(await reconcileOrphanAssetFiles(60_000), 1)
			assertEquals(await exists(oldOrphan), false)
			assertEquals(await exists(newOrphan), true)
			assertEquals(await exists(linkedFull), true)
			// The root files dir itself is never removed.
			assertEquals((await Deno.stat(filesDir)).isDirectory, true)

			// Second pass with a zero grace period reclaims the young orphan too.
			assertEquals(await reconcileOrphanAssetFiles(0), 1)
			assertEquals(await exists(newOrphan), false)
			assertEquals(await exists(linkedFull), true)
			assertEquals(await reconcileOrphanAssetFiles(0), 0)
		} finally {
			resetChatStoreForTesting()
			await Deno.remove(dir, { recursive: true })
		}
	},
})

Deno.test({
	name: "chat store: reconcileOrphanAssetFiles recovers files orphaned by failed unlink",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const {
			createChatAsset,
			deleteUnlinkedChatAsset,
			reconcileOrphanAssetFiles,
			resetChatStoreForTesting,
		} = await import("./chat.ts")
		const dir = await freshStore()
		const filesDir = `${dir}/files`
		try {
			const asset = await createChatAsset({
				bytes: new TextEncoder().encode("leaked"),
				mime: "image/png",
				name: "leaked.png",
			})
			const full = `${filesDir}/${asset.path}`
			// Simulate the row being deleted while the file removal failed: put the
			// file back so only the DB side of the delete took effect.
			assertEquals(await deleteUnlinkedChatAsset(asset.id), "deleted")
			await Deno.writeFile(full, new TextEncoder().encode("leaked"))
			const aged = new Date(Date.now() - 10 * 60_000)
			await Deno.utime(full, aged, aged)

			// pruneUnlinkedChatAssets cannot see it: there is no row left to join on.
			const { pruneUnlinkedChatAssets } = await import("./chat.ts")
			assertEquals(await pruneUnlinkedChatAssets(0), 0)
			assertEquals(await exists(full), true)

			assertEquals(await reconcileOrphanAssetFiles(60_000), 1)
			assertEquals(await exists(full), false)
		} finally {
			resetChatStoreForTesting()
			await Deno.remove(dir, { recursive: true })
		}
	},
})

Deno.test({
	name: "chat store: asset extensions cannot smuggle path separators",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { createChatAsset, readChatAsset, resetChatStoreForTesting } = await import("./chat.ts")
		const dir = await freshStore()
		const filesDir = `${dir}/files`
		try {
			const hostile = [
				"a.b/c",
				"a.b\\c",
				"a.../x",
				"evil.p g",
				"dots.a.b/..",
			]
			for (const name of hostile) {
				const asset = await createChatAsset({
					bytes: new TextEncoder().encode(name),
					mime: "image/png",
					name,
				})
				// path is always exactly `<shard>/<id><ext>` with a separator-free ext.
				const segments = asset.path.split("/")
				assertEquals(segments.length, 2, `unexpected nesting for ${name}: ${asset.path}`)
				assertEquals(/^[0-9a-f]{2}$/.test(segments[0]), true, asset.path)
				assertEquals(
					/^asset_[A-Za-z0-9_-]+(\.[a-z0-9]+)?$/.test(segments[1]),
					true,
					`unsafe filename for ${name}: ${segments[1]}`,
				)
				assertEquals(asset.path.includes("\\"), false)
				assertEquals(asset.path.includes(".."), false)
				// Round-trips through the stored path.
				const read = await readChatAsset(asset.id)
				assertExists(read)
				assertEquals(new TextDecoder().decode(read.bytes), name)
			}

			// No stray subdirectories were created: only 2-hex shard dirs exist.
			for await (const entry of Deno.readDir(filesDir)) {
				assertEquals(entry.isDirectory, true, `unexpected entry ${entry.name}`)
				assertEquals(/^[0-9a-f]{2}$/.test(entry.name), true, `unexpected dir ${entry.name}`)
				for await (const child of Deno.readDir(`${filesDir}/${entry.name}`)) {
					assertEquals(child.isFile, true, `unexpected nested dir ${entry.name}/${child.name}`)
				}
			}

			// Legitimate extensions are still honoured.
			const png = await createChatAsset({
				bytes: new Uint8Array([1]),
				mime: "image/png",
				name: "photo.PNG",
			})
			assertEquals(png.path.endsWith(".png"), true)
			const fallback = await createChatAsset({
				bytes: new Uint8Array([2]),
				mime: "image/jpeg",
				name: "no-ext",
			})
			assertEquals(fallback.path.endsWith(".jpg"), true)
		} finally {
			resetChatStoreForTesting()
			await Deno.remove(dir, { recursive: true })
		}
	},
})

Deno.test({
	name: "chat store: stored extension follows the mime, not the upload name",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { createChatAsset, resetChatStoreForTesting } = await import("./chat.ts")
		const dir = await freshStore()
		try {
			// The upload name is attacker-controlled; the mime reaching the store has
			// been verified against the bytes. An `.exe`/`.html`/`.php` name must not
			// be able to choose the extension the file is written under.
			const hostile = ["payload.exe", "page.html", "shell.php", "script.js"]
			for (const name of hostile) {
				const asset = await createChatAsset({
					bytes: new Uint8Array([1, 2, 3]),
					mime: "image/png",
					name,
				})
				assertEquals(asset.path.endsWith(".png"), true, `${name} stored as ${asset.path}`)
			}

			// A name whose extension is a legitimate alias of the mime is honoured.
			const jpeg = await createChatAsset({
				bytes: new Uint8Array([1]),
				mime: "image/jpeg",
				name: "photo.jpeg",
			})
			assertEquals(jpeg.path.endsWith(".jpeg"), true, jpeg.path)

			// A mime the chat product does not serve inline gets no extension at all
			// rather than one taken from the name.
			const opaque = await createChatAsset({
				bytes: new Uint8Array([1]),
				mime: "application/pdf",
				name: "report.pdf",
			})
			assertEquals(/\.[a-z0-9]+$/.test(opaque.path.split("/")[1]), false, opaque.path)
		} finally {
			resetChatStoreForTesting()
			await Deno.remove(dir, { recursive: true })
		}
	},
})

Deno.test({
	name: "chat store: nested transaction rollback leaves the store usable",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const {
			addChatMessage,
			createChatConversation,
			getChatConversationDetail,
			hasActiveChatRun,
			resetChatStoreForTesting,
			startChatTurn,
		} = await import("./chat.ts")
		const dir = await freshStore()
		try {
			// startChatTurn nests createChatRun + addChatMessage inside one outer
			// transaction; a missing conversation trips the FK inside the nested
			// savepoint. Repeat it so a leaked savepoint would stack up and surface.
			for (let i = 0; i < 3; i++) {
				assertThrows(() =>
					startChatTurn({
						conversationId: "conv_missing",
						runModel: "m",
						userContent: [{ type: "text", text: "hi" }],
						userModel: "m",
						assistantModel: "m",
					})
				)
				assertEquals(hasActiveChatRun("conv_missing"), false)
			}

			// The connection is still healthy and fully committing afterwards.
			const conv = createChatConversation({ model: "m" })
			const turn = startChatTurn({
				conversationId: conv.id,
				runModel: "m",
				userContent: [{ type: "text", text: "hello" }],
				userModel: "m",
				assistantModel: "m",
			})
			assertEquals(hasActiveChatRun(conv.id), true)
			const detail = getChatConversationDetail(conv.id)
			assertEquals(detail?.messages.map((m) => m.id), [turn.user.id, turn.assistant.id])

			// And a plain nested write still rolls back cleanly on its own.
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
			assertEquals(getChatConversationDetail(conv.id)?.messages.length, 2)
		} finally {
			resetChatStoreForTesting()
			await Deno.remove(dir, { recursive: true })
		}
	},
})

Deno.test({
	name: "chat store: deleting a conversation destroys its run and event history",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const {
			createChatConversation,
			deleteChatConversation,
			finishChatRun,
			recordChatEvent,
			resetChatStoreForTesting,
			startChatTurn,
		} = await import("./chat.ts")
		const dir = await freshStore()
		const dbPath = `${dir}/chat.sqlite3`
		try {
			const conv = createChatConversation({ model: "m" })
			const turn = startChatTurn({
				conversationId: conv.id,
				runModel: "m",
				userContent: [{ type: "text", text: "my private secret" }],
				userModel: "m",
				assistantModel: "m",
			})
			// The orchestrator persists whole messages as event payloads, so the
			// conversation text lives in `events` as well as in `messages`.
			recordChatEvent(turn.runId, "user_message", { text: "my private secret" })
			recordChatEvent(turn.runId, "assistant_message", { text: "my private answer" })
			finishChatRun(turn.runId, "complete")

			// A second conversation must be completely unaffected by the delete.
			const other = createChatConversation({ model: "m" })
			const otherTurn = startChatTurn({
				conversationId: other.id,
				runModel: "m",
				userContent: [{ type: "text", text: "keep me" }],
				userModel: "m",
				assistantModel: "m",
			})
			recordChatEvent(otherTurn.runId, "user_message", { text: "keep me" })
			finishChatRun(otherTurn.runId, "complete")

			assertEquals(countRows(dbPath, "runs"), 2)
			assertEquals(countRows(dbPath, "events"), 3)

			assertEquals(await deleteChatConversation(conv.id), true)

			// Nothing belonging to the deleted conversation survives anywhere.
			assertEquals(countRows(dbPath, "conversations"), 1)
			assertEquals(countRows(dbPath, "messages"), 2)
			assertEquals(countRows(dbPath, "runs"), 1)
			assertEquals(countRows(dbPath, "events"), 1)
			const payloads = readEventPayloads(dbPath)
			assertEquals(payloads.includes("my private secret"), false)
			assertEquals(payloads.includes("my private answer"), false)
			assertEquals(payloads.includes("keep me"), true)

			// And no run is left dangling with a null conversation.
			const side = new Database(dbPath)
			try {
				assertEquals(
					side.prepare("select count(*) as n from runs where conversation_id is null")
						.get<{ n: number }>()?.n,
					0,
				)
			} finally {
				side.close()
			}
		} finally {
			resetChatStoreForTesting()
			await Deno.remove(dir, { recursive: true })
		}
	},
})

Deno.test({
	name: "chat store: legacy databases migrate to cascading runs and shed orphaned history",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const {
			createChatConversation,
			deleteChatConversation,
			finishChatRun,
			initChatStore,
			recordChatEvent,
			resetChatStoreForTesting,
			startChatTurn,
		} = await import("./chat.ts")
		resetChatStoreForTesting()
		const dir = await Deno.makeTempDir()
		const dbPath = `${dir}/chat.sqlite3`
		// Build the pre-fix schema by hand: runs nulled their conversation on
		// delete, which is exactly what stranded the history.
		const legacy = new Database(dbPath)
		legacy.exec(`
			create table conversations (
				id text primary key,
				title text not null,
				model text not null,
				system_prompt text not null default '',
				mode text not null default 'text',
				image_model text not null default '',
				created_at integer not null,
				updated_at integer not null
			);
			create table runs (
				id text primary key,
				conversation_id text references conversations(id) on delete set null,
				status text not null,
				model text,
				started_at integer not null,
				finished_at integer,
				error text
			);
			create table events (
				id text primary key,
				run_id text not null references runs(id) on delete cascade,
				type text not null,
				payload_json text not null,
				created_at integer not null
			);
			insert into runs (id, conversation_id, status, model, started_at, finished_at)
				values ('run_orphan', null, 'complete', 'm', 1, 2);
			insert into events (id, run_id, type, payload_json, created_at)
				values ('evt_orphan', 'run_orphan', 'user_message', '{"text":"stranded secret"}', 1);
		`)
		legacy.close()
		try {
			await initChatStore({ dbPath, filesDir: `${dir}/files` })

			// The migration repairs the leak the old schema already produced.
			assertEquals(countRows(dbPath, "runs"), 0)
			assertEquals(countRows(dbPath, "events"), 0)

			// And the rebuilt table now cascades, so deletes stay clean.
			const conv = createChatConversation({ model: "m" })
			const turn = startChatTurn({
				conversationId: conv.id,
				runModel: "m",
				userContent: [{ type: "text", text: "hello" }],
				userModel: "m",
				assistantModel: "m",
			})
			recordChatEvent(turn.runId, "user_message", { text: "hello" })
			finishChatRun(turn.runId, "complete")
			assertEquals(countRows(dbPath, "runs"), 1)
			assertEquals(countRows(dbPath, "events"), 1)

			assertEquals(await deleteChatConversation(conv.id), true)
			assertEquals(countRows(dbPath, "runs"), 0)
			assertEquals(countRows(dbPath, "events"), 0)

			// The one-active-run guard survives the table rebuild.
			const guarded = createChatConversation({ model: "m" })
			const { ChatRunConflictError, createChatRun } = await import("./chat.ts")
			createChatRun(guarded.id, "m")
			assertThrows(() => createChatRun(guarded.id, "m"), ChatRunConflictError)
		} finally {
			resetChatStoreForTesting()
			await Deno.remove(dir, { recursive: true })
		}
	},
})

Deno.test({
	name: "chat store: pruneOldChatRuns is bounded, age-gated, and spares active runs",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const {
			createChatConversation,
			createChatRun,
			finishChatRun,
			pruneOldChatRuns,
			recordChatEvent,
			resetChatStoreForTesting,
		} = await import("./chat.ts")
		const dir = await freshStore()
		const dbPath = `${dir}/chat.sqlite3`
		try {
			const conv = createChatConversation({ model: "m" })
			// Three finished runs, one event each.
			for (let i = 0; i < 3; i++) {
				const runId = createChatRun(conv.id, "m")
				recordChatEvent(runId, "assistant_message", { text: `aged ${i}` })
				finishChatRun(runId, "complete")
			}
			// A run that is still generating, plus its event. The sweep must not
			// touch either, or an in-flight turn loses its history mid-stream.
			const active = createChatConversation({ model: "m" })
			const activeRun = createChatRun(active.id, "m")
			recordChatEvent(activeRun, "user_message", { live: true })

			assertEquals(countRows(dbPath, "runs"), 4)
			assertEquals(countRows(dbPath, "events"), 4)

			// Age gate: nothing is old enough under the default retention window.
			const untouched = pruneOldChatRuns()
			assertEquals(untouched.deletedRuns, 0)
			assertEquals(untouched.deletedEvents, 0)
			assertEquals(untouched.done, true)
			assertEquals(countRows(dbPath, "runs"), 4)

			// Bounded: a budget of 2 leaves the third for the next pass.
			const first = pruneOldChatRuns({ olderThanMs: 0, maxDeletes: 2 })
			assertEquals(first.deletedRuns, 2)
			assertEquals(first.deletedEvents, 2)
			assertEquals(first.done, false)
			assertEquals(countRows(dbPath, "runs"), 2)
			assertEquals(countRows(dbPath, "events"), 2)

			const second = pruneOldChatRuns({ olderThanMs: 0, maxDeletes: 2 })
			assertEquals(second.deletedRuns, 1)
			assertEquals(second.deletedEvents, 1)
			assertEquals(second.done, true)

			// Idempotent, and the active run is still fully intact.
			const third = pruneOldChatRuns({ olderThanMs: 0, maxDeletes: 2 })
			assertEquals(third.deletedRuns, 0)
			assertEquals(third.done, true)
			assertEquals(countRows(dbPath, "runs"), 1)
			assertEquals(countRows(dbPath, "events"), 1)
			assertEquals(readEventPayloads(dbPath).includes(`"live":true`), true)

			const side = new Database(dbPath)
			try {
				assertEquals(
					side.prepare("select status from runs").all<{ status: string }>().map((r) => r.status),
					["running"],
				)
			} finally {
				side.close()
			}
		} finally {
			resetChatStoreForTesting()
			await Deno.remove(dir, { recursive: true })
		}
	},
})

Deno.test({
	name: "chat store: conversation retention removes content, spares live runs and shared assets",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const {
			addChatMessage,
			createChatAsset,
			createChatConversation,
			createChatRun,
			finishChatRun,
			forkChatConversation,
			getChatConversation,
			pruneOldChatConversations,
			recordChatEvent,
			resetChatStoreForTesting,
		} = await import("./chat.ts")
		const dir = await freshStore()
		const dbPath = `${dir}/chat.sqlite3`
		try {
			// An expiring conversation with a message, an attached image, and run history.
			const aged = createChatConversation({ model: "m" })
			const lonely = await createChatAsset({
				bytes: new Uint8Array([1, 2, 3]),
				mime: "image/png",
				name: "lonely.png",
			})
			addChatMessage({
				conversationId: aged.id,
				role: "user",
				content: [{ type: "text", text: "hello" }, {
					type: "asset",
					assetId: lonely.id,
					kind: lonely.kind,
					mime: lonely.mime,
					name: lonely.name,
					url: lonely.url,
				}],
			})
			const agedRun = createChatRun(aged.id, "m")
			recordChatEvent(agedRun, "assistant_message", { text: "aged" })
			// Finished, because an unfinished run reads as still generating and would
			// make this conversation ineligible. A run left `running` by a crash is
			// closed out by `recoverInterruptedChatState` on the next start, so it can
			// never block reclamation permanently — but within one process it does, which
			// is the correct behaviour and what the live conversation below tests.
			finishChatRun(agedRun, "complete")

			// A conversation whose asset is also referenced by a fork. Reclaiming one
			// side must not blank the image in the other.
			const shared = createChatConversation({ model: "m" })
			const sharedAsset = await createChatAsset({
				bytes: new Uint8Array([4, 5, 6]),
				mime: "image/png",
				name: "shared.png",
			})
			const sharedMessage = addChatMessage({
				conversationId: shared.id,
				role: "user",
				content: [{ type: "text", text: "look" }, {
					type: "asset",
					assetId: sharedAsset.id,
					kind: sharedAsset.kind,
					mime: sharedAsset.mime,
					name: sharedAsset.name,
					url: sharedAsset.url,
				}],
			})
			const fork = forkChatConversation({
				sourceConversationId: shared.id,
				throughMessageId: sharedMessage.id,
			})
			assertExists(fork)

			// A conversation mid-generation. Deleting it would tear the transcript out
			// from under a reply the reader is watching arrive.
			const live = createChatConversation({ model: "m" })
			addChatMessage({
				conversationId: live.id,
				role: "user",
				content: [{ type: "text", text: "streaming" }],
			})
			createChatRun(live.id, "m")

			// Retention off is the default and must delete nothing, however old the rows
			// are: this is the only pass that removes what the operator wrote.
			const off = await pruneOldChatConversations({ olderThanMs: 30 * 24 * 60 * 60_000 })
			assertEquals(off.deletedConversations, 0)
			assertEquals(off.done, true)

			// Bounded: a budget of 1 deletes one and reports the set as undrained. Which
			// one is not asserted — they share a timestamp at this resolution, so the
			// oldest-first order among them is not meaningful.
			const first = await pruneOldChatConversations({ olderThanMs: 0, maxDeletes: 1 })
			assertEquals(first.deletedConversations, 1)
			assertEquals(first.done, false)

			// Drain the remainder. The conversation with a live run is never eligible, so
			// the loop terminates on `done` rather than on the table being empty.
			let rounds = 0
			for (; rounds < 6; rounds++) {
				const pass = await pruneOldChatConversations({ olderThanMs: 0, maxDeletes: 2 })
				if (pass.done) break
			}
			// The live run is excluded in SQL, so a sweep never re-selects it and stalls.
			assertEquals(rounds < 6, true, "the prune loop must terminate rather than spin")

			// The aged conversation is gone, with its messages, run history, and the
			// image nothing else referenced.
			assertEquals(getChatConversation(aged.id), null)
			assertEquals(await exists(`${dir}/files/${lonely.path}`), false)

			// The live one survives untouched.
			assertExists(
				getChatConversation(live.id),
				"a conversation with a running run must survive",
			)

			// Whichever of the fork pair was deleted, the survivor keeps its image: the
			// asset row is shared, so it is only reclaimed once nothing references it.
			const survivors = [shared.id, fork.id].filter((id) => getChatConversation(id))
			if (survivors.length > 0) {
				assertEquals(
					await exists(`${dir}/files/${sharedAsset.path}`),
					true,
					"an asset still referenced by a surviving conversation must not be deleted",
				)
			}

			// Idempotent once drained, and messages left behind by a deleted parent are
			// not orphaned in the table.
			const side = new Database(dbPath)
			try {
				const rows = side.prepare("select conversation_id from messages")
					.all<{ conversation_id: string }>()
				assertEquals(
					rows.some((row) => row.conversation_id === aged.id),
					false,
					"messages must go with their conversation, not linger unreferenced",
				)
			} finally {
				side.close()
			}
			assertEquals(countRows(dbPath, "events"), 0)
		} finally {
			resetChatStoreForTesting()
			await Deno.remove(dir, { recursive: true })
		}
	},
})

async function exists(path: string): Promise<boolean> {
	try {
		await Deno.stat(path)
		return true
	} catch {
		return false
	}
}

Deno.test({
	name: "chat store: branch paging restores each sibling's active subtree",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const {
			addChatMessage,
			createChatConversation,
			getChatConversationDetail,
			resetChatStoreForTesting,
			switchChatBranch,
		} = await import("./chat.ts")
		const dir = await freshStore()
		try {
			const conv = createChatConversation({ model: "m" })
			const user = addChatMessage({
				conversationId: conv.id,
				role: "user",
				content: [{ type: "text", text: "question" }],
			})
			const first = addChatMessage({
				conversationId: conv.id,
				role: "assistant",
				content: [{ type: "text", text: "first answer" }],
			})
			const firstFollowUp = addChatMessage({
				conversationId: conv.id,
				role: "user",
				content: [{ type: "text", text: "first follow-up" }],
			})
			const firstTail = addChatMessage({
				conversationId: conv.id,
				role: "assistant",
				content: [{ type: "text", text: "first tail" }],
			})

			const second = addChatMessage({
				conversationId: conv.id,
				role: "assistant",
				content: [{ type: "text", text: "second answer" }],
				parentId: user.id,
			})
			const secondFollowUp = addChatMessage({
				conversationId: conv.id,
				role: "user",
				content: [{ type: "text", text: "second follow-up" }],
			})
			const secondTail = addChatMessage({
				conversationId: conv.id,
				role: "assistant",
				content: [{ type: "text", text: "second tail" }],
			})

			const current = getChatConversationDetail(conv.id)
			assertExists(current)
			assertEquals(current.messages.map((message) => message.id), [
				user.id,
				second.id,
				secondFollowUp.id,
				secondTail.id,
			])
			assertEquals(
				current.messages.find((message) => message.id === second.id)?.branchIndex,
				2,
			)
			assertEquals(
				current.messages.find((message) => message.id === second.id)?.branchCount,
				2,
			)

			const previous = switchChatBranch(conv.id, second.id, "prev")
			if (!previous || previous === "no_sibling") throw new Error("previous branch missing")
			assertEquals(previous.messages.map((message) => message.id), [
				user.id,
				first.id,
				firstFollowUp.id,
				firstTail.id,
			])
			assertEquals(previous.messages[1].branchIndex, 1)
			assertEquals(previous.messages[1].branchCount, 2)

			const next = switchChatBranch(conv.id, first.id, "next")
			if (!next || next === "no_sibling") throw new Error("next branch missing")
			assertEquals(next.messages.map((message) => message.id), [
				user.id,
				second.id,
				secondFollowUp.id,
				secondTail.id,
			])
		} finally {
			resetChatStoreForTesting()
			await Deno.remove(dir, { recursive: true })
		}
	},
})

Deno.test({
	name: "chat store: an asset is refused once the store is full",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { createChatAsset, ChatStoreFullError, initChatStore, resetChatStoreForTesting } =
			await import("./chat.ts")
		resetChatStoreForTesting()
		const dir = await Deno.makeTempDir()
		try {
			// A ceiling small enough to reach without writing the real one to disk.
			await initChatStore({
				dbPath: `${dir}/chat.sqlite3`,
				filesDir: `${dir}/files`,
				maxStoredAssetBytes: 20,
			})
			const png = (n: number) => {
				const bytes = new Uint8Array(n)
				bytes.set([137, 80, 78, 71].slice(0, Math.min(4, n)))
				return bytes
			}

			const first = await createChatAsset({ bytes: png(12), mime: "image/png", kind: "image" })
			assertEquals(first.size, 12)
			// Fits exactly: the ceiling is a limit, not a threshold to stay under.
			const second = await createChatAsset({ bytes: png(8), mime: "image/png", kind: "image" })
			assertEquals(second.size, 8)

			// One more byte has nowhere to go. Refusing is the only safe answer —
			// evicting an existing attachment to make room would silently destroy
			// conversation content.
			await assertRejects(
				async () => await createChatAsset({ bytes: png(1), mime: "image/png", kind: "image" }),
				ChatStoreFullError,
			)

			// And nothing was left behind by the refused write: the file is not created
			// before the check, so a full store does not accumulate orphans.
			let files = 0
			for await (const entry of Deno.readDir(`${dir}/files`)) {
				if (entry.isDirectory) {
					for await (const _ of Deno.readDir(`${dir}/files/${entry.name}`)) files++
				} else files++
			}
			assertEquals(files, 2)
		} finally {
			resetChatStoreForTesting()
			await Deno.remove(dir, { recursive: true })
		}
	},
})

Deno.test({
	name: "chat store: concurrent assets cannot cross the byte ceiling",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const { createChatAsset, ChatStoreFullError, initChatStore, resetChatStoreForTesting } =
			await import("./chat.ts")
		resetChatStoreForTesting()
		const dir = await Deno.makeTempDir()
		try {
			await initChatStore({
				dbPath: `${dir}/chat.sqlite3`,
				filesDir: `${dir}/files`,
				maxStoredAssetBytes: 20,
			})
			const bytes = new Uint8Array(12)
			bytes.set([137, 80, 78, 71])
			const results = await Promise.allSettled([
				createChatAsset({ bytes, mime: "image/png", kind: "image" }),
				createChatAsset({ bytes: new Uint8Array(bytes), mime: "image/png", kind: "image" }),
			])
			assertEquals(results.filter((result) => result.status === "fulfilled").length, 1)
			const rejected = results.find((result) => result.status === "rejected")
			if (!rejected || rejected.status !== "rejected") throw new Error("expected one rejection")
			assertEquals(rejected.reason instanceof ChatStoreFullError, true)

			let files = 0
			for await (const entry of Deno.readDir(`${dir}/files`)) {
				if (entry.isDirectory) {
					for await (const _ of Deno.readDir(`${dir}/files/${entry.name}`)) files++
				} else files++
			}
			assertEquals(files, 1)
		} finally {
			resetChatStoreForTesting()
			await Deno.remove(dir, { recursive: true })
		}
	},
})
