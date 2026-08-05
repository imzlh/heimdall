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
 * that stops holding. The headroom over the cap is deliberate: ordinary write
 * contention can leave the store a note or two above `MAX_MEMORY_NOTES` (see
 * `addMemoryNote`), and a ceiling equal to the cap would turn that into a
 * warning on every read while silently hiding a note the user asked for.
 * Reaching this number means something wrote far past the cap instead.
 */
export const MAX_MEMORY_READ_ROWS = MAX_MEMORY_NOTES * 4

/** Attempts before a contended write gives up, matching the other KV stores. */
const MEMORY_WRITE_ATTEMPTS = 8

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

/** Every stored row, parsed or not, bounded by the read ceiling. */
async function readStoredNotes(kv: Deno.Kv): Promise<StoredNote[]> {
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
		// the cause is a write path that got past the cap rather than this read.
		log.warn("memory notes truncated: more stored rows than the read ceiling", {
			ceiling: MAX_MEMORY_READ_ROWS,
		})
	}
	return rows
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
	const rows = await readStoredNotes(getKv())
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
 * On the write race, honestly: the loop below is a real CAS loop — it checks the
 * version of every row it counted, and checks that the new id is absent — so it
 * retries rather than proceeding on a stale count when a concurrent write
 * changed or removed one of those rows. It does **not** make the cap atomic. Two
 * adds that both read nineteen rows and then insert two different ids both
 * commit, because Deno KV can check the version of a key it names but cannot
 * check the absence of keys it has not seen, so neither writer's checks mention
 * the other's new row. The cap can therefore overshoot by up to one note per
 * concurrent writer. That is accepted rather than fixed: closing it needs a
 * separate counter key that every add serializes on, which makes one hot row out
 * of an operation whose only job is bounding a token bill, and the overshoot is
 * self-limiting — the next add sees the higher count and refuses, so the store
 * stays within a note or two of the cap instead of growing without bound.
 */
export async function addMemoryNote(content: string): Promise<MemoryNote> {
	const trimmed = content.trim()
	if (!trimmed) throw new Error("a memory note needs content")
	// Capped at the store boundary, so no caller can be the one that forgot to.
	const text = trimmed.slice(0, MAX_MEMORY_NOTE_CHARS)
	const kv = getKv()
	for (let attempt = 0; attempt < MEMORY_WRITE_ATTEMPTS; attempt++) {
		const rows = await readStoredNotes(kv)
		const duplicate = rows.find((row) => row.note && sameContent(row.note.content, text))
		if (duplicate?.note) return duplicate.note
		// Counts every row, including ones that did not parse: a damaged record
		// still occupies a slot and still costs its tokens on the way past.
		if (rows.length >= MAX_MEMORY_NOTES) {
			throw new MemoryFullError(rows.length, MAX_MEMORY_NOTES)
		}
		const note: MemoryNote = {
			id: crypto.randomUUID(),
			content: text,
			createdAt: Date.now(),
		}
		const key = KV_KEYS.memory(note.id)
		// The null check makes the insert a create: a generated id that somehow
		// collides overwrites nothing.
		let atomic = kv.atomic().check({ key, versionstamp: null })
		for (const row of rows) {
			atomic = atomic.check({ key: row.key, versionstamp: row.versionstamp })
		}
		if ((await atomic.set(key, note).commit()).ok) return note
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
