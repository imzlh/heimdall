import { type Context, Hono } from "hono"
import {
	clearMemoryNotes,
	deleteMemoryNote,
	listMemoryNotes,
	MAX_MEMORY_ID_CHARS,
	MAX_MEMORY_NOTES,
} from "../../store/memory.ts"
import { log } from "../../util/log.ts"

/**
 * Operator control over the durable notes the assistant keeps about the user:
 *   GET    /      — every note, newest first, with the cap the store enforces
 *   DELETE /:id   — forget one note
 *   DELETE /      — forget every note
 *
 * This surface exists because of what a note is. The store is global and
 * permanent, and every note in it is replayed into every later completion
 * request for the rest of the deployment's life (see store/memory.ts). A note is
 * therefore not a record of a past conversation but a standing instruction
 * carried into conversations that have not happened yet.
 *
 * The decision to write one belongs to the model, through the `remember` tool,
 * and the model also reads pages fetched from the web. Text on such a page can
 * ask for a note to be saved, and if the model complies the note rides into
 * every future conversation with the same standing as something the user asked
 * for. Without a way to enumerate the store an operator cannot find out that
 * this happened, and without a way to remove a note they cannot undo it: the
 * only remaining lever is asking the model to forget something nobody knows is
 * there. Reading and deleting are what make the store recoverable.
 *
 * Note content stays out of the log. A note holds whatever the user told the
 * assistant about themselves, which may be something they consider private,
 * while log lines are routinely pasted into issues and shared terminal output.
 * Ids and counts identify a note precisely enough to act on and to reconstruct
 * what an operator did, and carry none of its text.
 *
 * Authentication is not repeated here: the parent admin app fronts every
 * sub-router with a single `adminAuth` gate (see index.ts). Nor is a handler for
 * unmodelled throws — the store can fail on write contention or a KV outage, and
 * the same parent wraps every route in middleware that turns an escaped throw
 * into a 500 carrying a correlation id instead of the driver's message, which
 * can name a database path.
 */

/** The house error envelope: one shape for the UI to parse, whatever failed. */
function errorResponse(message: string, type: string) {
	return { error: { message, type } }
}

function badRequest(c: Context, message: string) {
	return c.json(errorResponse(message, "invalid_request_error"), 400)
}

export function createMemoryApp(): Hono {
	const app = new Hono()

	/**
	 * The whole store. `limit` is reported alongside the count so the UI can show
	 * how full the store is without a copy of the cap that drifts from the one
	 * the store actually enforces — a stale copy tells an operator there is room
	 * for another note while the assistant is already refusing to save one.
	 */
	app.get("/", async (c) => {
		const notes = await listMemoryNotes()
		// Newest first, as the store returns them: the most recent note is the one
		// most likely to explain behaviour an operator is asking about.
		return c.json({ notes, count: notes.length, limit: MAX_MEMORY_NOTES })
	})

	/**
	 * Forget one note.
	 *
	 * An over-long id is refused here rather than passed down. The store answers
	 * `false` for one, which this route would report as a 404 — indistinguishable
	 * from a note that genuinely is not there, and so an operator working from a
	 * mangled or truncated id would read it as "already gone" and stop looking.
	 */
	app.delete("/:id", async (c) => {
		const id = c.req.param("id")
		if (id.length > MAX_MEMORY_ID_CHARS) {
			return badRequest(c, `id must be at most ${MAX_MEMORY_ID_CHARS} characters`)
		}
		const deleted = await deleteMemoryNote(id)
		if (!deleted) {
			return c.json(errorResponse("memory note not found", "not_found"), 404)
		}
		log.info("memory note deleted by an admin request", { noteId: id })
		return c.json({ deleted: true })
	})

	/**
	 * Forget everything.
	 *
	 * No confirmation parameter: an operator reaches a DELETE on the collection
	 * deliberately, and a flag that is always sent stops being a check on
	 * anything. The count is logged at warn instead, because emptying a global
	 * store is a change to what every later conversation sees, and an operator
	 * reconstructing why the assistant stopped recognizing a standing preference
	 * needs that event to be in the record.
	 */
	app.delete("/", async (c) => {
		const deleted = await clearMemoryNotes()
		log.warn("memory notes cleared by an admin request", { deleted })
		return c.json({ deleted })
	})

	return app
}
