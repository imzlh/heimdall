import { assert, assertEquals, assertRejects } from "@std/assert"
import { getKv, KV_KEYS, setKvForTesting } from "./kv.ts"
import {
	addMemoryNote,
	clearMemoryNotes,
	deleteMemoryNote,
	listMemoryNotes,
	MAX_MEMORY_NOTE_CHARS,
	MAX_MEMORY_NOTES,
	MemoryFullError,
} from "./memory.ts"

async function freshKv(): Promise<Deno.Kv> {
	const kv = await Deno.openKv(":memory:")
	setKvForTesting(kv)
	return kv
}

Deno.test("addMemoryNote: round-trips through listMemoryNotes", async () => {
	const kv = await freshKv()
	try {
		const note = await addMemoryNote("prefers metric units")
		assert(note.id.length > 0)
		assertEquals(note.content, "prefers metric units")
		assert(note.createdAt > 0)

		const notes = await listMemoryNotes()
		assertEquals(notes.length, 1)
		assertEquals(notes[0].id, note.id)
		assertEquals(notes[0].content, "prefers metric units")
	} finally {
		kv.close()
	}
})

Deno.test("listMemoryNotes: newest first", async () => {
	const kv = await freshKv()
	try {
		// Written directly so the timestamps are unambiguous rather than dependent
		// on how fast three consecutive awaits run.
		await getKv().set(KV_KEYS.memory("old"), {
			id: "old",
			content: "oldest",
			createdAt: 1_000,
		})
		await getKv().set(KV_KEYS.memory("mid"), {
			id: "mid",
			content: "middle",
			createdAt: 2_000,
		})
		await getKv().set(KV_KEYS.memory("new"), {
			id: "new",
			content: "newest",
			createdAt: 3_000,
		})

		assertEquals((await listMemoryNotes()).map((note) => note.content), [
			"newest",
			"middle",
			"oldest",
		])
	} finally {
		kv.close()
	}
})

Deno.test("addMemoryNote: trims content and caps it at the char limit", async () => {
	const kv = await freshKv()
	try {
		const trimmed = await addMemoryNote("   works in Berlin   ")
		assertEquals(trimmed.content, "works in Berlin")

		const long = await addMemoryNote("x".repeat(MAX_MEMORY_NOTE_CHARS + 50))
		assertEquals(long.content.length, MAX_MEMORY_NOTE_CHARS)

		// The cap is enforced at the store boundary, not just on the way out.
		const stored = await getKv().get<{ content: string }>(KV_KEYS.memory(long.id))
		assertEquals(stored.value?.content.length, MAX_MEMORY_NOTE_CHARS)
	} finally {
		kv.close()
	}
})

Deno.test("addMemoryNote: refuses empty content", async () => {
	const kv = await freshKv()
	try {
		await assertRejects(() => addMemoryNote("   "), Error, "needs content")
		await assertRejects(() => addMemoryNote(""), Error, "needs content")
		assertEquals((await listMemoryNotes()).length, 0)
	} finally {
		kv.close()
	}
})

Deno.test("addMemoryNote: refuses at the cap and leaves the count unchanged", async () => {
	const kv = await freshKv()
	try {
		for (let i = 0; i < MAX_MEMORY_NOTES; i++) await addMemoryNote(`note ${i}`)
		assertEquals((await listMemoryNotes()).length, MAX_MEMORY_NOTES)

		const err = await assertRejects(
			() => addMemoryNote("one too many"),
			MemoryFullError,
		)
		assertEquals(err.limit, MAX_MEMORY_NOTES)
		assertEquals(err.count, MAX_MEMORY_NOTES)

		// Refusal, not eviction: nothing the user asked for was discarded.
		const after = await listMemoryNotes()
		assertEquals(after.length, MAX_MEMORY_NOTES)
		assertEquals(after.some((note) => note.content === "one too many"), false)
		assertEquals(after.some((note) => note.content === "note 0"), true)
	} finally {
		kv.close()
	}
})

Deno.test("addMemoryNote: a case-insensitive duplicate returns the existing note", async () => {
	const kv = await freshKv()
	try {
		const first = await addMemoryNote("Prefers Dark Mode")
		const again = await addMemoryNote("  prefers dark mode  ")
		assertEquals(again.id, first.id)
		assertEquals(again.content, "Prefers Dark Mode")
		// One preference must not cost two of twenty slots.
		assertEquals((await listMemoryNotes()).length, 1)
	} finally {
		kv.close()
	}
})

Deno.test("deleteMemoryNote: true once, then false", async () => {
	const kv = await freshKv()
	try {
		const note = await addMemoryNote("allergic to peanuts")
		assertEquals(await deleteMemoryNote(note.id), true)
		assertEquals(await deleteMemoryNote(note.id), false)
		assertEquals((await listMemoryNotes()).length, 0)
	} finally {
		kv.close()
	}
})

Deno.test("deleteMemoryNote: an unknown id is false, not an error", async () => {
	const kv = await freshKv()
	try {
		assertEquals(await deleteMemoryNote("not-a-real-id"), false)
		assertEquals(await deleteMemoryNote(""), false)
		// A model that invented a very long id gets an answer, not a huge KV key.
		assertEquals(await deleteMemoryNote("z".repeat(500)), false)
	} finally {
		kv.close()
	}
})

Deno.test("clearMemoryNotes: returns the count and empties the store", async () => {
	const kv = await freshKv()
	try {
		for (let i = 0; i < 5; i++) await addMemoryNote(`note ${i}`)
		assertEquals(await clearMemoryNotes(), 5)
		assertEquals((await listMemoryNotes()).length, 0)
		// Idempotent: clearing an empty store is zero, not a failure.
		assertEquals(await clearMemoryNotes(), 0)
	} finally {
		kv.close()
	}
})

Deno.test("listMemoryNotes: skips a malformed record rather than throwing", async () => {
	const kv = await freshKv()
	try {
		const good = await addMemoryNote("keeps a garden")
		// The shapes a bad write or a shifted migration leaves behind.
		await getKv().set(KV_KEYS.memory("junk-string"), "not an object")
		await getKv().set(KV_KEYS.memory("junk-null"), null)
		await getKv().set(KV_KEYS.memory("junk-empty"), { content: "   ", createdAt: 1 })
		await getKv().set(KV_KEYS.memory("junk-missing"), { createdAt: 1 })

		// One damaged row must not take out the reply that reads the good ones.
		const notes = await listMemoryNotes()
		assertEquals(notes.length, 1)
		assertEquals(notes[0].id, good.id)
	} finally {
		kv.close()
	}
})

Deno.test("listMemoryNotes: the KV key wins when the payload id disagrees", async () => {
	const kv = await freshKv()
	try {
		// Stored under "real-id" but claiming to be "other-id". Trusting the payload
		// would hand the model an id that deletes a different note than the one it
		// was shown — or no note at all.
		await getKv().set(KV_KEYS.memory("real-id"), {
			id: "other-id",
			content: "lives in Oslo",
			createdAt: 5_000,
		})

		const notes = await listMemoryNotes()
		assertEquals(notes.length, 1)
		assertEquals(notes[0].id, "real-id")
		// The id the model is given is the one that actually deletes the note.
		assertEquals(await deleteMemoryNote(notes[0].id), true)
		assertEquals((await listMemoryNotes()).length, 0)
	} finally {
		kv.close()
	}
})
