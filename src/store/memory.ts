/**
 * Durable notes the assistant keeps about the person it is talking to.
 *
 * The store is global — not per user, not per conversation — and both halves of
 * that are deliberate.
 *
 * There is no user identity anywhere in this codebase to scope by. The chat
 * surface documents that it carries no gateway-level authentication by design
 * (`src/api/chat.ts`): access control is a deployment concern. "This user's
 * notes" is therefore not something the gateway can express, and minting an
 * identifier to key on would only make the scoping look real while a second
 * browser tab, or a second person behind the same deployment, shared it anyway.
 *
 * Per-conversation notes would be redundant with the thing they sit beside. A
 * conversation already carries its own history and the model reads it, so a note
 * confined to one conversation duplicates what is already in front of the model.
 * The case a note exists for is the opposite one: carrying a standing preference
 * into a conversation that has not started yet.
 *
 * The consequence to hold on to when changing anything here: every note is
 * replayed into every later completion request for the rest of the deployment's
 * life. This store is a permanent charge against the context window and against
 * the operator's token bill, which is why the bounds are small and why a full
 * store refuses a write rather than evicting one.
 */

import { getKv, KV_KEYS } from "./kv.ts"
import { log } from "../util/log.ts"

/** One remembered fact about the user. */
export interface MemoryNote {
	id: string
	content: string
	/** Epoch millis, for ordering and for telling the model how old a note is. */
	createdAt: number
}

/**
 * How many notes may exist at once.
 *
 * The total is a permanent tax, not a peak: every note is resent with every
 * later request, so the cost is paid again on each turn of every conversation
 * from here on. Twenty short notes is a few hundred tokens, which buys a real
 * memory for a rounding error on the bill. A hundred long ones is a preamble
 * that crowds out the conversation it is supposed to be helping with, and the
 * first thing an operator notices is replies that have lost the thread of what
 * was just said.
 */
export const MAX_MEMORY_NOTES = 20

/**
 * How long one note may be.
 *
 * A note is a fact, not a transcript — "prefers metric units", not a paragraph
 * of reasoning about why. The cap is enforced by slicing rather than rejecting
 * because a model that has been told to be brief and was not is still recording
 * something the user asked for, and losing the note entirely serves them worse
 * than losing its tail. Two hundred and forty characters holds any preference
 * worth restating and keeps the whole store inside a few hundred tokens.
 */
export const MAX_MEMORY_NOTE_CHARS = 240

/**
 * Longest id this store will look up.
 *
 * Ids are generated here and are always UUIDs, so anything longer came from a
 * model that invented one. Bounded so a fabricated id cannot turn into a
 * multi-kilobyte KV key.
 */
export const MAX_MEMORY_ID_CHARS = 80

/**
 * Rows a single read will materialize, well above `MAX_MEMORY_NOTES`.
 *
 * Not the primary defence — the write path is — but the backstop for the day
 * that stops holding. The headroom over the cap is deliberate: rows that do not
 * parse as notes do not occupy a slot (see `addMemoryNote`), so a store at the
 * cap can still carry some damaged rows on top of its twenty notes, and a
 * ceiling equal to the cap would let those hide notes the user asked for.
 * Reaching this number means rows exist that this module did not write.
 */
export const MAX_MEMORY_READ_ROWS = MAX_MEMORY_NOTES * 4

/** Attempts before a contended delete gives up, matching the other KV stores. */
const MEMORY_WRITE_ATTEMPTS = 8

/**
 * Attempts an add makes before reporting contention.
 *
 * Larger than the other stores' budgets, and tied to the cap rather than picked:
 * adds serialize on one row, so a burst is admitted one writer per round, and a
 * writer needs to survive one lost race per slot that is still free before the
 * store is either full — which answers it definitively — or has taken its note. A
 * budget below the cap would turn an ordinary burst into notes reported as
 * unsaveable while the store still had room, which reads to the user as the
 * assistant declining to remember something they asked for. The extra allows for
 * the reclaim passes a store carrying damaged rows spends before it can insert.
 */
const MEMORY_ADD_ATTEMPTS = MAX_MEMORY_NOTES + 12

/**
 * The row every add serializes on, stored at the memory prefix itself.
 *
 * A prefix list yields only keys strictly longer than the prefix, so this row is
 * never one of the note rows a list walks: it cannot be mistaken for a note, it
 * is not counted against the cap, and `clearMemoryNotes` leaves it in place.
 * Keeping it inside the memory key-space rather than beside it means the store
 * relocates as one unit.
 *
 * Its payload is a write sequence, and it is advisory — only the versionstamp is
 * load-bearing. A maintained note *count* would be a second source of truth, and
 * one that nothing can contradict: a crash between two commits, or a row removed
 * by `deleteMemoryNote`, would leave it disagreeing with the rows that exist, and
 * a store refusing writes over a number no read can correct has to be cleared by
 * hand to recover. Every decision below is taken from a fresh count of the rows
 * themselves, so there is nothing here to repair.
 */
const MEMORY_INDEX_KEY: Deno.KvKey = KV_KEYS.memoryPrefix()

/** The index payload. Advisory: how many inserts have committed. */
interface MemoryIndex {
	writes: number
}

/**
 * Damaged rows one commit will reclaim.
 *
 * Bounded by the KV ceiling of 100 checks per atomic operation. An insert spends
 * two of those itself — the index row, and the absence of the new id — so this
 * has to stay under 98, and it is independent of `MAX_MEMORY_NOTES`: the counted
 * note rows are not checked individually, because the index check is what orders
 * inserts and version checks on rows nobody else read add nothing to it. Well
 * under the ceiling, and still enough that a store carrying a few hundred damaged
 * rows drains in one or two calls.
 */
const MEMORY_RECLAIM_BATCH = 48

/** Records removed per atomic commit, well under the KV mutation cap. */
const MEMORY_DELETE_COMMIT_SIZE = 64

/**
 * Passes `clearMemoryNotes` will make before returning early.
 *
 * A bound rather than a `while (true)`: deletes here carry no version checks so
 * the loop does terminate, but a store that has somehow grown to thousands of
 * rows must not hold KV for one long transaction storm. Far above the read
 * ceiling, so a normal clear finishes in a single pass.
 */
const MEMORY_CLEAR_MAX_PASSES = 64

/**
 * Raised when the store is at `MAX_MEMORY_NOTES` and a write was refused.
 *
 * Carries both numbers because the caller has to tell the model what the limit
 * is for it to have any way of reacting usefully — a bare failure gets retried.
 */
export class MemoryFullError extends Error {
	constructor(readonly count: number, readonly limit: number) {
		super(`memory is full: ${count} of ${limit} notes are in use`)
		this.name = "MemoryFullError"
	}
}

/** A stored row: its key version, and its payload when that payload is usable. */
interface StoredNote {
	key: Deno.KvKey
	versionstamp: string
	/** Null when the row does not parse as a note. */
	note: MemoryNote | null
}

/**
 * Read a row as a note, keying `id` from the KV key rather than the payload.
 *
 * The key is the authoritative id. A record whose payload disagrees with its own
 * key — a bad write, or a migration that shifted rows — must not be able to
 * masquerade as a different note, because the id is what `deleteMemoryNote`
 * acts on: a note reporting someone else's id is a note that cannot be deleted
 * and that deletes an innocent one when the model takes it at its word.
 */
function toNote(key: Deno.KvKey, value: unknown): MemoryNote | null {
	if (key.length !== 2) return null
	const id = typeof key[1] === "string" ? key[1] : ""
	if (!id) return null
	if (typeof value !== "object" || value === null) return null
	const row = value as Partial<MemoryNote>
	const content = typeof row.content === "string" ? row.content.trim() : ""
	if (!content) return null
	const createdAt = typeof row.createdAt === "number" && Number.isFinite(row.createdAt)
		? row.createdAt
		: 0
	return { id, content, createdAt }
}

/** A bounded read of the row space, and whether it saw all of it. */
interface StoredRows {
	rows: StoredNote[]
	/**
	 * True when rows exist past the ceiling. The write path needs this: a count
	 * taken from a partial read is a lower bound, and inserting on a lower bound
	 * is how a cap is exceeded.
	 */
	truncated: boolean
}

/** Every stored row, parsed or not, bounded by the read ceiling. */
async function readStoredNotes(kv: Deno.Kv): Promise<StoredRows> {
	const rows: StoredNote[] = []
	let truncated = false
	for await (const entry of kv.list<unknown>({ prefix: KV_KEYS.memoryPrefix() })) {
		if (rows.length >= MAX_MEMORY_READ_ROWS) {
			truncated = true
			break
		}
		rows.push({
			key: entry.key,
			versionstamp: entry.versionstamp,
			note: toNote(entry.key, entry.value),
		})
	}
	if (truncated) {
		// Worth an operator's attention: notes are being hidden from the model, and
		// no write path in this module can produce this many rows, so the cause is
		// a writer outside it.
		log.warn("memory notes truncated: more stored rows than the read ceiling", {
			ceiling: MAX_MEMORY_READ_ROWS,
		})
	}
	return { rows, truncated }
}

/**
 * Every usable note, newest first.
 *
 * A row that does not parse is skipped rather than thrown on. This list is read
 * on the way into a completion request, so throwing would take out the whole
 * reply over one damaged record — a store with one bad row must still be able to
 * offer the nineteen good ones.
 */
export async function listMemoryNotes(): Promise<MemoryNote[]> {
	const { rows } = await readStoredNotes(getKv())
	const notes: MemoryNote[] = []
	let skipped = 0
	for (const row of rows) {
		if (row.note) notes.push(row.note)
		else skipped++
	}
	if (skipped > 0) {
		log.warn("skipped malformed memory notes", { skipped })
	}
	// Newest first: the most recent note is the most likely to reflect what the
	// user currently wants, and it is the one that survives any later truncation.
	return notes.sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
}

/** Whether two notes say the same thing, for dedup purposes. */
function sameContent(a: string, b: string): boolean {
	return a.toLowerCase() === b.toLowerCase()
}

/**
 * Record a note, or return the existing note that already says this.
 *
 * Refuses with `MemoryFullError` at the cap instead of evicting the oldest note.
 * Eviction silently discards something the user asked to be remembered, and the
 * user never learns which thing; refusing keeps the choice with the person who
 * made it, because the model can be told to forget a specific note and can pass
 * that decision back to them. A store that quietly forgets is worse than one
 * that says it is full.
 *
 * Duplicates collapse (trimmed, case-insensitive). A model reminded of the same
 * preference in two conversations would otherwise spend two of twenty slots
 * saying one thing.
 *
 * The cap holds under concurrency, and the whole of what makes it hold is that
 * every insert reads `MEMORY_INDEX_KEY` *before* counting rows, checks that read
 * at commit, and writes the row back. Two adds that both count nineteen rows
 * therefore both name the same index version, and KV admits one of them; the
 * loser re-reads, counts twenty, and refuses. Version checks on the counted rows
 * alone could not do this, however many of them there were: an insert creates a
 * key no other writer has read, so no other writer's checks can mention it. The
 * index is the one key they all do read.
 *
 * That makes this a hot row, which is affordable here and would not be
 * everywhere: the store is written at most a handful of times per reply, so the
 * serialization costs a retry nobody waits on, and it buys a bound on a token
 * bill that is otherwise unbounded in the number of concurrent callers. The
 * chat surface carries no gateway authentication by design (`src/api/chat.ts`),
 * so that number is not something a deployment controls.
 *
 * A concurrent `deleteMemoryNote` does not bump the index, and does not need to:
 * removing a row can only lower the count, so a delete that lands after the
 * count leaves this call refusing a note it could have taken — the next attempt
 * accepts it — and can never let one past the cap.
 *
 * Rows that do not parse as notes do not occupy a slot, and an insert reclaims
 * up to `MEMORY_RECLAIM_BATCH` of them in the same commit. The alternative was
 * tried and is worse: counting them holds a slot against a note the model cannot
 * see and therefore cannot ask to forget, so enough damaged rows refuse every
 * write while `listMemoryNotes` still answers, and only `clearMemoryNotes`
 * recovers. Reclaiming means the store repairs itself on the next write, and the
 * damaged row is version-checked so a row another writer is repairing into a
 * good note is not deleted out from under it.
 */
export async function addMemoryNote(content: string): Promise<MemoryNote> {
	const trimmed = content.trim()
	if (!trimmed) throw new Error("a memory note needs content")
	// Capped at the store boundary, so no caller can be the one that forgot to.
	const text = trimmed.slice(0, MAX_MEMORY_NOTE_CHARS)
	const kv = getKv()
	for (let attempt = 0; attempt < MEMORY_ADD_ATTEMPTS; attempt++) {
		// Before the count, not after: the count is only as good as the claim that
		// no insert has committed since, and this read is that claim.
		const index = await kv.get<MemoryIndex>(MEMORY_INDEX_KEY)
		const { rows, truncated } = await readStoredNotes(kv)
		const notes = rows.filter((row) => row.note)
		const duplicate = notes.find((row) => row.note && sameContent(row.note.content, text))
		if (duplicate?.note) return duplicate.note
		const damaged = rows.filter((row) => !row.note).slice(0, MEMORY_RECLAIM_BATCH)
		const next: MemoryIndex = { writes: (index.value?.writes ?? 0) + 1 }
		let atomic = kv.atomic().check(index)
		for (const row of damaged) {
			atomic = atomic.check({ key: row.key, versionstamp: row.versionstamp }).delete(row.key)
		}
		if (truncated) {
			// The count is a lower bound, so it cannot justify an insert. Reclaim what
			// this window showed and go round again: draining damaged rows is what
			// brings the row space back under the ceiling, and the retry budget is
			// usually enough to do that and still land the note in this same call.
			if (damaged.length === 0) {
				// Nothing to reclaim and still more rows than the ceiling: these are
				// parseable notes written around this module, since no path here can
				// produce them. Refusing is right, and the count is the ceiling rather
				// than the true total — a floor on it, which is the honest thing to
				// report from a read that stopped counting. Every one of those rows is a
				// note `forget` removes, so the way out is the one the model is told.
				throw new MemoryFullError(rows.length, MAX_MEMORY_NOTES)
			}
			await atomic.set(MEMORY_INDEX_KEY, next).commit()
			continue
		}
		if (notes.length >= MAX_MEMORY_NOTES) {
			// Reported from the notes that exist rather than from the rows, so the
			// number the model is told matches the list it can act on.
			throw new MemoryFullError(notes.length, MAX_MEMORY_NOTES)
		}
		const note: MemoryNote = {
			id: crypto.randomUUID(),
			content: text,
			createdAt: Date.now(),
		}
		const key = KV_KEYS.memory(note.id)
		// The null check makes the insert a create: a generated id that somehow
		// collides overwrites nothing.
		atomic = atomic.check({ key, versionstamp: null })
		if ((await atomic.set(MEMORY_INDEX_KEY, next).set(key, note).commit()).ok) return note
	}
	throw new Error("memory note write contention")
}

/**
 * Remove one note, reporting whether it was there.
 *
 * The delete is version-checked so exactly one of two concurrent removals of the
 * same note reports true. The model repeats this answer to the user as "I have
 * forgotten that", and two callers both claiming to have done it is a claim
 * about the store that was never true.
 *
 * Deliberately leaves `MEMORY_INDEX_KEY` alone. There is no count stored there to
 * keep in step, and bumping it would make every delete invalidate a concurrent
 * add that is doing nothing wrong. A delete cannot break the cap: it lowers the
 * number of notes, so the worst it does to an add counting alongside it is make
 * that add refuse a note there was in fact room for, which the next attempt takes.
 */
export async function deleteMemoryNote(id: string): Promise<boolean> {
	// An unknown or malformed id is an ordinary answer, not an error: the model
	// is working from a list it was shown, which may predate a clear.
	if (!id || id.length > MAX_MEMORY_ID_CHARS) return false
	const kv = getKv()
	const key = KV_KEYS.memory(id)
	for (let attempt = 0; attempt < MEMORY_WRITE_ATTEMPTS; attempt++) {
		const entry = await kv.get<unknown>(key)
		if (entry.versionstamp === null) return false
		if ((await kv.atomic().check(entry).delete(key).commit()).ok) return true
	}
	throw new Error("memory note delete contention")
}

/**
 * Remove every note, returning how many went.
 *
 * Batched into bounded commits rather than one transaction, so clearing a store
 * that has grown past the cap cannot hold KV for a single long-lived write. The
 * deletes carry no version checks: they are idempotent, and a check here would
 * lose a race against a concurrent add for a note the operator has already
 * asked to be gone.
 *
 * The prefix list never yields `MEMORY_INDEX_KEY`, so the row every add
 * serializes on survives a clear. That is the outcome to want: the index holds no
 * count, only the version that orders inserts against each other, and an add
 * running through a clear then sees an empty store and inserts into it.
 */
export async function clearMemoryNotes(): Promise<number> {
	const kv = getKv()
	let deleted = 0
	for (let pass = 0; pass < MEMORY_CLEAR_MAX_PASSES; pass++) {
		const keys: Deno.KvKey[] = []
		const iter = kv.list({ prefix: KV_KEYS.memoryPrefix() }, {
			limit: MEMORY_DELETE_COMMIT_SIZE,
		})
		for await (const entry of iter) keys.push(entry.key)
		if (keys.length === 0) return deleted
		let atomic = kv.atomic()
		for (const key of keys) atomic = atomic.delete(key)
		if (!(await atomic.commit()).ok) return deleted
		deleted += keys.length
		// A short page means the prefix drained.
		if (keys.length < MEMORY_DELETE_COMMIT_SIZE) return deleted
	}
	return deleted
}
