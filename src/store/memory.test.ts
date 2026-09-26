import { assert, assertEquals, assertRejects } from "@std/assert"
import { getKv, KV_KEYS, setKvForTesting } from "./kv.ts"
import {
	addMemoryNote,
	clearMemoryNotes,
	deleteMemoryNote,
	listMemoryNotes,
	MAX_MEMORY_NOTE_CHARS,
	MAX_MEMORY_NOTES,
	MAX_MEMORY_READ_ROWS,
	MemoryFullError,
} from "./memory.ts"

async function freshKv(): Promise<Deno.Kv> {
	const kv = await Deno.openKv(":memory:")
	setKvForTesting(kv)
	return kv
}

/**
 * Raw rows under the memory prefix, damaged ones included.
 *
 * The cap is a claim about stored rows, so the assertions have to count rows
 * rather than the notes `listMemoryNotes` chooses to return — a read that hides
 * an overshoot is how the overshoot goes unnoticed.
 */
async function countRows(): Promise<number> {
	let rows = 0
	for await (const _ of getKv().list({ prefix: KV_KEYS.memoryPrefix() })) rows++
	return rows
}

/** Write a row that cannot parse as a note. */
async function seedDamagedRows(count: number): Promise<void> {
	for (let i = 0; i < count; i++) {
		await getKv().set(KV_KEYS.memory(`junk-${i}`), "not an object")
	}
}

type AddOutcome = "accepted" | "refused" | "contended"

/** Fire `count` adds at once and tally how each one ended. */
async function addConcurrently(count: number): Promise<Record<AddOutcome, number>> {
	const tally: Record<AddOutcome, number> = { accepted: 0, refused: 0, contended: 0 }
	const outcomes = await Promise.all(
		Array.from({ length: count }, (_, i) =>
			addMemoryNote(`concurrent note ${i}`)
				.then((): AddOutcome => "accepted")
				.catch((err): AddOutcome =>
					err instanceof MemoryFullError ? "refused" : "contended"
				)),
	)
	for (const outcome of outcomes) tally[outcome]++
	return tally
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

// ---------------------------------------------------------------------------
// The cap under concurrency
// ---------------------------------------------------------------------------

for (const writers of [2, 10, 50, 200]) {
	Deno.test(`addMemoryNote: ${writers} concurrent adds below the cap admit one`, async () => {
		const kv = await freshKv()
		try {
			for (let i = 0; i < MAX_MEMORY_NOTES - 1; i++) await addMemoryNote(`seed ${i}`)
			assertEquals(await countRows(), MAX_MEMORY_NOTES - 1)

			const tally = await addConcurrently(writers)

			// The guarantee: one slot was free, so one writer gets it however many of
			// them there are. An insert that only ever creates a key no other writer
			// read cannot be refused by checks on the rows they counted, so this holds
			// because every add serialises on the index row.
			assertEquals(await countRows(), MAX_MEMORY_NOTES)
			assertEquals(tally.accepted, 1)
			// And the rest are told the store is full rather than quietly succeeding.
			assertEquals(tally.refused, writers - 1)
			assertEquals(tally.contended, 0)
		} finally {
			kv.close()
		}
	})
}

Deno.test("addMemoryNote: 200 concurrent adds fill an empty store exactly once", async () => {
	const kv = await freshKv()
	try {
		const tally = await addConcurrently(200)

		// The cap is the ceiling and it is also reached: a burst fills the store and
		// stops, rather than overshooting it or stalling below it.
		assertEquals(await countRows(), MAX_MEMORY_NOTES)
		assertEquals(tally.accepted, MAX_MEMORY_NOTES)
		// Every writer that did not get a slot was told the store is full. None was
		// told its note failed for a reason the user cannot act on, which is what a
		// retry budget smaller than the cap would have produced.
		assertEquals(tally.contended, 0)
		assertEquals(tally.refused, 200 - MAX_MEMORY_NOTES)
		// The rows that exist are exactly the writers that were accepted.
		assertEquals(await countRows(), tally.accepted)
	} finally {
		kv.close()
	}
})

Deno.test("addMemoryNote: a burst part-way to the cap takes exactly the free slots", async () => {
	const kv = await freshKv()
	try {
		const seeded = 10
		for (let i = 0; i < seeded; i++) await addMemoryNote(`seed ${i}`)

		const tally = await addConcurrently(200)

		assertEquals(await countRows(), MAX_MEMORY_NOTES)
		assertEquals(tally.accepted, MAX_MEMORY_NOTES - seeded)
		assertEquals(tally.contended, 0)
	} finally {
		kv.close()
	}
})

Deno.test("addMemoryNote: the store keeps taking notes after a burst is refused", async () => {
	const kv = await freshKv()
	try {
		for (let i = 0; i < MAX_MEMORY_NOTES - 1; i++) await addMemoryNote(`seed ${i}`)
		await addConcurrently(200)
		assertEquals(await countRows(), MAX_MEMORY_NOTES)

		// The wedge this is guarding: a store that overshot the cap used to report
		// "80 of 20 notes are in use" and refuse every write until it was cleared.
		// Making room has to be enough.
		const notes = await listMemoryNotes()
		assertEquals(notes.length, MAX_MEMORY_NOTES)
		assertEquals(await deleteMemoryNote(notes[0].id), true)
		const added = await addMemoryNote("room was made")
		assertEquals(added.content, "room was made")
		assertEquals(await countRows(), MAX_MEMORY_NOTES)
	} finally {
		kv.close()
	}
})

Deno.test("addMemoryNote: concurrent adds and deletes stay within the cap", async () => {
	const kv = await freshKv()
	try {
		for (let i = 0; i < MAX_MEMORY_NOTES; i++) await addMemoryNote(`seed ${i}`)
		const seeded = await listMemoryNotes()

		// Deletes carry no index bump, so this is the case that would break a cap
		// resting on row checks alone: rows vanishing underneath writers that are
		// counting them.
		await Promise.all([
			...seeded.slice(0, 5).map((note) => deleteMemoryNote(note.id)),
			...Array.from({ length: 50 }, (_, i) => addMemoryNote(`racer ${i}`).catch(() => {})),
		])

		assert(await countRows() <= MAX_MEMORY_NOTES)
	} finally {
		kv.close()
	}
})

// ---------------------------------------------------------------------------
// Self-repair
// ---------------------------------------------------------------------------

Deno.test("addMemoryNote: a damaged row does not occupy a slot and is reclaimed", async () => {
	const kv = await freshKv()
	try {
		await seedDamagedRows(4)
		const good = await addMemoryNote("keeps a garden")

		// The damaged rows went with the insert that found them, so they cost the
		// user neither a slot nor the tokens of being read past forever.
		assertEquals(await countRows(), 1)
		assertEquals((await listMemoryNotes()).map((note) => note.id), [good.id])
	} finally {
		kv.close()
	}
})

Deno.test("addMemoryNote: a store full of damaged rows repairs rather than wedges", async () => {
	const kv = await freshKv()
	try {
		// Enough to have filled the store on a count that treated damaged rows as
		// occupying slots, which refused every write while `listMemoryNotes`
		// still answered — recoverable only by clearing the whole store.
		await seedDamagedRows(MAX_MEMORY_NOTES)
		assertEquals((await listMemoryNotes()).length, 0)

		const note = await addMemoryNote("still writable")
		assertEquals(note.content, "still writable")
		assertEquals((await listMemoryNotes()).map((n) => n.content), ["still writable"])
		assertEquals(await countRows(), 1)
	} finally {
		kv.close()
	}
})

Deno.test("addMemoryNote: more damaged rows than the read ceiling drain across calls", async () => {
	const kv = await freshKv()
	try {
		// Past the ceiling, so the write path's count is a lower bound and cannot
		// justify an insert until the row space is back under it.
		await seedDamagedRows(MAX_MEMORY_READ_ROWS + 40)

		// Reclaiming is what brings it back, so the note lands without the operator
		// intervening — whether in this call or the next one.
		let stored = ""
		for (let i = 0; i < 4 && !stored; i++) {
			stored = await addMemoryNote("survives the junk").then((n) => n.content).catch(() => "")
		}
		assertEquals(stored, "survives the junk")
		assertEquals((await listMemoryNotes()).map((n) => n.content), ["survives the junk"])
	} finally {
		kv.close()
	}
})

Deno.test("addMemoryNote: notes past the cap from outside are reported honestly", async () => {
	const kv = await freshKv()
	try {
		// Parseable notes written around this module, more than the read ceiling.
		// There is nothing to reclaim, so the refusal is correct.
		for (let i = 0; i < MAX_MEMORY_READ_ROWS + 5; i++) {
			await getKv().set(KV_KEYS.memory(`ext-${i}`), {
				content: `external ${i}`,
				createdAt: 1_000 + i,
			})
		}

		const err = await assertRejects(() => addMemoryNote("one more"), MemoryFullError)
		assertEquals(err.limit, MAX_MEMORY_NOTES)
		// A floor on the true total rather than a number below the limit: the count
		// comes from rows that are really there, so it never reads as the store
		// refusing a write while claiming to be under its own cap.
		assert(err.count > MAX_MEMORY_NOTES)

		// And the refusal is not a wedge. Forgetting down to the cap is the way out,
		// without clearing the store.
		for (let guard = 0; guard < 200; guard++) {
			const notes = await listMemoryNotes()
			if (notes.length < MAX_MEMORY_NOTES) break
			assertEquals(await deleteMemoryNote(notes[0].id), true)
		}
		const added = await addMemoryNote("writable again")
		assertEquals(added.content, "writable again")
		assertEquals((await listMemoryNotes()).length, MAX_MEMORY_NOTES)
	} finally {
		kv.close()
	}
})

Deno.test("addMemoryNote: an index disagreeing with the rows does not stop writes", async () => {
	const kv = await freshKv()
	try {
		const first = await addMemoryNote("prefers metric units")
		// What a crash between two commits, or a delete that lowered the row count,
		// leaves behind. Every decision is taken from a fresh count of the rows, so
		// there is nothing here that needs repairing before a write can proceed.
		await getKv().set(KV_KEYS.memoryPrefix(), { writes: 9_999_999 })

		const second = await addMemoryNote("works in Berlin")
		assertEquals(
			(await listMemoryNotes()).map((n) => n.id).sort(),
			[first.id, second.id].sort(),
		)

		// Including when the index is not even the right shape.
		await getKv().set(KV_KEYS.memoryPrefix(), "garbage")
		const third = await addMemoryNote("allergic to peanuts")
		assertEquals((await listMemoryNotes()).length, 3)
		assertEquals(third.content, "allergic to peanuts")
	} finally {
		kv.close()
	}
})

Deno.test("the index row is not a note: it is never listed, counted, or cleared away", async () => {
	const kv = await freshKv()
	try {
		await addMemoryNote("prefers dark mode")
		// A prefix list yields only keys strictly longer than the prefix, which is
		// what lets the serialisation point live at the prefix itself.
		assertEquals(await countRows(), 1)
		assertEquals((await listMemoryNotes()).length, 1)

		assertEquals(await clearMemoryNotes(), 1)
		assertEquals(await countRows(), 0)
		// The clear did not count it and did not remove it, so adds still serialise
		// on the same row afterwards.
		const index = await getKv().get(KV_KEYS.memoryPrefix())
		assert(index.versionstamp !== null)

		// And the store is immediately writable again after a clear.
		const after = await addMemoryNote("fresh start")
		assertEquals((await listMemoryNotes()).map((n) => n.content), ["fresh start"])
		assertEquals(after.content, "fresh start")
	} finally {
		kv.close()
	}
})

Deno.test("clearMemoryNotes: recovers a store carrying damaged rows", async () => {
	const kv = await freshKv()
	try {
		await addMemoryNote("keeps a garden")
		await seedDamagedRows(10)
		// Counts rows rather than parseable notes, because the operator asked for
		// the key-space to be empty.
		assertEquals(await clearMemoryNotes(), 11)
		assertEquals(await countRows(), 0)
	} finally {
		kv.close()
	}
})
