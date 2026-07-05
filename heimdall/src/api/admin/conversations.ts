import { Hono } from "jsr:@hono/hono"
import {
	listConversations,
	getConversation,
	createConversation,
	updateConversation,
	deleteConversation,
} from "../../store/conversations.ts"

/**
 * Bare response shapes — no wrapper keys — matching what the original
 * chat.js expects:
 *   GET  /conversations      -> ConversationSummary[]
 *   POST /conversations      -> Conversation  (201)
 *   GET  /conversations/:id  -> Conversation
 *   PUT  /conversations/:id  -> Conversation
 *   DEL  /conversations/:id  -> { ok: true }
 */
export function createConversationsApp(): Hono {
	const app = new Hono()

	app.get("/", async (c) => c.json(await listConversations()))

	app.post("/", async (c) => {
		const body = await c.req.json().catch(() => ({}))
		const conv = await createConversation(body)
		return c.json(conv, 201)
	})

	app.get("/:id", async (c) => {
		const conv = await getConversation(c.req.param("id"))
		if (!conv) return c.json({ error: "not found" }, 404)
		return c.json(conv)
	})

	app.put("/:id", async (c) => {
		const body = await c.req.json().catch(() => ({}))
		const conv = await updateConversation(c.req.param("id"), body)
		if (!conv) return c.json({ error: "not found" }, 404)
		return c.json(conv)
	})

	app.delete("/:id", async (c) => {
		const ok = await deleteConversation(c.req.param("id"))
		if (!ok) return c.json({ error: "not found" }, 404)
		return c.json({ ok: true })
	})

	return app
}
