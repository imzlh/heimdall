import { assert, assertEquals } from "@std/assert"
import { createMemoryApp } from "./memory.ts"
import { closeKv, setKvForTesting } from "../../store/kv.ts"
import {
	addMemoryNote,
	listMemoryNotes,
	MAX_MEMORY_ID_CHARS,
	MAX_MEMORY_NOTES,
	type MemoryNote,
} from "../../store/memory.ts"
import { getLogSink, type LogSinkRecord, setLogSink } from "../../util/log.ts"

/**
 * Seed notes with distinct, ascending timestamps.
 *
 * `addMemoryNote` stamps `Date.now()`, and the store breaks a tie on the note's
 * random UUID, so two notes written inside the same millisecond come back in an
 * order no test can predict. Stepping a stub clock makes "newest first" a
 * property of the ordering rather than of how fast the machine ran.
 */
async function seedNotes(contents: string[]): Promise<MemoryNote[]> {
	const realNow = Date.now
	let clock = 1_700_000_000_000
	Date.now = () => {
		clock += 1_000
		return clock
	}
	try {
		const notes: MemoryNote[] = []
		for (const content of contents) notes.push(await addMemoryNote(content))
		return notes
	} finally {
		Date.now = realNow
	}
}

/**
 * Every record the logger emitted while `run` executed.
 *
 * Deliberately unfiltered: the assertion these feed is that note content
 * appears in no log line at all, and filtering by message would exempt exactly
 * the line that leaked it under a message this test did not anticipate. The
 * previously registered sink is restored rather than cleared, because the real
 * file logger installs itself through `configureLogger` and may own it.
 */
async function recordsDuring(run: () => Promise<void>): Promise<LogSinkRecord[]> {
	const records: LogSinkRecord[] = []
	const previous = getLogSink()
	setLogSink((record) => {
		records.push(record)
	})
	try {
		await run()
	} finally {
		setLogSink(previous)
	}
	return records
}

Deno.test({
	name: "memory GET reports an empty store with the cap the store enforces",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		try {
			const response = await createMemoryApp().request("/")
			assertEquals(response.status, 200)
			const body = await response.json() as {
				notes: MemoryNote[]
				count: number
				limit: number
			}
			assertEquals(body.notes, [])
			assertEquals(body.count, 0)
			// Served from the store's own constant so a UI showing "0 / 20" cannot
			// keep promising room after the cap moves.
			assertEquals(body.limit, MAX_MEMORY_NOTES)
		} finally {
			closeKv()
		}
	},
})

Deno.test({
	name: "memory GET lists notes newest first with a count",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		try {
			await seedNotes(["prefers metric units", "works in UTC", "dislikes emoji"])

			const response = await createMemoryApp().request("/")
			assertEquals(response.status, 200)
			const body = await response.json() as {
				notes: MemoryNote[]
				count: number
				limit: number
			}
			assertEquals(body.count, 3)
			assertEquals(body.limit, MAX_MEMORY_NOTES)
			// The most recent note leads: it is the one most likely to explain
			// behaviour an operator is currently asking about.
			assertEquals(body.notes.map((note) => note.content), [
				"dislikes emoji",
				"works in UTC",
				"prefers metric units",
			])
			// Each note carries what a delete needs and what a UI displays.
			for (const note of body.notes) {
				assert(typeof note.id === "string" && note.id.length > 0)
				assert(typeof note.createdAt === "number")
			}
		} finally {
			closeKv()
		}
	},
})

Deno.test({
	name: "memory DELETE removes exactly the named note from the store",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		try {
			const [, target] = await seedNotes(["keep me", "forget me", "keep me too"])

			const response = await createMemoryApp().request(`/${target.id}`, { method: "DELETE" })
			assertEquals(response.status, 200)
			assertEquals(await response.json(), { deleted: true })

			// The response is only a claim; the store is the fact. A note reported as
			// forgotten that is still stored is replayed into every later
			// conversation, which is the failure this endpoint exists to prevent.
			const remaining = await listMemoryNotes()
			assertEquals(remaining.map((note) => note.content), ["keep me too", "keep me"])
			assertEquals(remaining.some((note) => note.id === target.id), false)
		} finally {
			closeKv()
		}
	},
})

Deno.test({
	name: "memory DELETE of an unknown id is a 404, not a silent success",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		try {
			await seedNotes(["prefers metric units"])

			// A well-formed id that is simply not stored. Reporting success here would
			// tell an operator a note is gone while it keeps reaching the model.
			const response = await createMemoryApp().request(`/${crypto.randomUUID()}`, {
				method: "DELETE",
			})
			assertEquals(response.status, 404)
			const body = await response.json() as { error: { message: string; type: string } }
			assertEquals(body.error.type, "not_found")
			assert(body.error.message.length > 0)

			// And the refusal changed nothing.
			assertEquals((await listMemoryNotes()).length, 1)
		} finally {
			closeKv()
		}
	},
})

Deno.test({
	name: "memory DELETE refuses an over-long id without consulting the store",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		// Counts KV calls so "does not reach the store" is observed rather than
		// assumed: the store answers a bad id with a plain `false`, which would
		// surface as a 404 and read as "already forgotten".
		const calls: string[] = []
		const tracked = new Proxy(kv, {
			get(target, prop) {
				const value = Reflect.get(target, prop, target)
				if (typeof value !== "function") return value
				return (...args: unknown[]) => {
					calls.push(String(prop))
					return (value as (...a: unknown[]) => unknown).apply(target, args)
				}
			},
		})
		setKvForTesting(tracked as Deno.Kv)
		try {
			const response = await createMemoryApp().request(
				`/${"x".repeat(MAX_MEMORY_ID_CHARS + 1)}`,
				{
					method: "DELETE",
				},
			)
			assertEquals(response.status, 400)
			const body = await response.json() as { error: { message: string; type: string } }
			assertEquals(body.error.type, "invalid_request_error")
			// The message names the bound, so a caller can correct the request.
			assert(body.error.message.includes(String(MAX_MEMORY_ID_CHARS)))
			assertEquals(calls, [])
		} finally {
			closeKv()
		}
	},
})

Deno.test({
	name: "memory DELETE on the collection empties the store and reports the count",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		try {
			await seedNotes(["prefers metric units", "works in UTC", "dislikes emoji"])

			const response = await createMemoryApp().request("/", { method: "DELETE" })
			assertEquals(response.status, 200)
			assertEquals(await response.json(), { deleted: 3 })
			assertEquals(await listMemoryNotes(), [])

			// The store still accepts writes afterwards: a clear removes the notes,
			// not the store's ability to hold them.
			await seedNotes(["prefers plain text"])
			assertEquals((await listMemoryNotes()).length, 1)
		} finally {
			closeKv()
		}
	},
})

Deno.test({
	name: "memory DELETE on an already-empty store reports zero rather than failing",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		try {
			const app = createMemoryApp()
			// Clearing is idempotent. An operator who cannot tell whether the first
			// attempt landed must be able to repeat it without reading an error.
			for (const attempt of [1, 2]) {
				const response = await app.request("/", { method: "DELETE" })
				assertEquals(response.status, 200, `attempt ${attempt}`)
				assertEquals(await response.json(), { deleted: 0 }, `attempt ${attempt}`)
			}
		} finally {
			closeKv()
		}
	},
})

Deno.test({
	name: "deleting notes logs counts and ids but never note content",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		try {
			// Content distinctive enough that any substring of it in a log line is
			// unambiguous, and shaped like something a user would not want shared.
			const secret = "lives at 14 Ashgrove Terrace and banks with Ravensworth"
			const other = "prefers metric units"
			const [note] = await seedNotes([secret, other])
			const app = createMemoryApp()

			const records = await recordsDuring(async () => {
				const one = await app.request(`/${note.id}`, { method: "DELETE" })
				assertEquals(one.status, 200)
				await one.body?.cancel()
				const all = await app.request("/", { method: "DELETE" })
				assertEquals(all.status, 200)
				await all.body?.cancel()
			})

			// Logs are routinely pasted into issues, so a note's text must not be in
			// them — not in the message, and not anywhere in the meta.
			const rendered = records.map((record) => `${record.msg} ${JSON.stringify(record.meta)}`)
			for (const line of rendered) {
				assertEquals(line.includes(secret), false, line)
				assertEquals(line.includes("Ashgrove"), false, line)
				assertEquals(line.includes("Ravensworth"), false, line)
				assertEquals(line.includes(other), false, line)
			}

			// What the record must contain: the id acted on, and the size of the
			// clear. Emptying a global store is a change every later conversation
			// sees, so it is reported at warn.
			assert(
				rendered.some((line) => line.includes(note.id)),
				"the deleted note's id should be logged",
			)
			const cleared = records.find((record) => record.msg.includes("memory notes cleared"))
			assert(cleared, "clearing the store should be logged")
			assertEquals(cleared.level, "warn")
			assertEquals(cleared.meta?.deleted, 1)
		} finally {
			closeKv()
		}
	},
})
