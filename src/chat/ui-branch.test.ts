import { assertEquals } from "@std/assert"

type Message = { id: string; parentId?: string | null; role: string; content?: string }

async function loadMergeActivePathMessage(): Promise<
	(messages: Message[], incoming: Message) => number
> {
	const source = await Deno.readTextFile(new URL("../../ui/chat.js", import.meta.url))
	const start = source.indexOf("function mergeActivePathMessage(")
	const end = source.indexOf("\n}\n", start) + 3
	if (start < 0 || end < 3) throw new Error("mergeActivePathMessage not found")
	return new Function(`${source.slice(start, end)}; return mergeActivePathMessage`)()
}

Deno.test("chat UI replaces the active sibling and removes its old subtree", async () => {
	const merge = await loadMergeActivePathMessage()
	const messages: Message[] = [
		{ id: "user", parentId: null, role: "user" },
		{ id: "answer-old", parentId: "user", role: "assistant", content: "old" },
		{ id: "old-follow-up", parentId: "answer-old", role: "user" },
	]

	const at = merge(messages, {
		id: "answer-new",
		parentId: "user",
		role: "assistant",
		content: "streaming replacement",
	})

	assertEquals(at, 1)
	assertEquals(messages.map((message) => message.id), ["user", "answer-new"])
})

Deno.test("chat UI updates an existing branch frame without truncating descendants", async () => {
	const merge = await loadMergeActivePathMessage()
	const messages: Message[] = [
		{ id: "user", parentId: null, role: "user" },
		{ id: "answer", parentId: "user", role: "assistant", content: "streaming" },
		{ id: "follow-up", parentId: "answer", role: "user" },
	]

	merge(messages, {
		id: "answer",
		parentId: "user",
		role: "assistant",
		content: "complete",
	})

	assertEquals(messages.map((message) => message.id), ["user", "answer", "follow-up"])
	assertEquals(messages[1].content, "complete")
})

Deno.test("chat UI repairs a snapshot that contains old and new siblings together", async () => {
	const merge = await loadMergeActivePathMessage()
	const messages: Message[] = [
		{ id: "user", parentId: null, role: "user" },
		{ id: "answer-old", parentId: "user", role: "assistant", content: "old" },
		{ id: "answer-new", parentId: "user", role: "assistant", content: "empty" },
	]

	merge(messages, {
		id: "answer-new",
		parentId: "user",
		role: "assistant",
		content: "failed",
	})

	assertEquals(messages.map((message) => message.id), ["user", "answer-new"])
	assertEquals(messages[1].content, "failed")
})

Deno.test("chat UI appends an ordinary child instead of treating it as a branch", async () => {
	const merge = await loadMergeActivePathMessage()
	const messages: Message[] = [
		{ id: "user", parentId: null, role: "user" },
		{ id: "answer", parentId: "user", role: "assistant" },
	]

	merge(messages, { id: "next-user", parentId: "answer", role: "user" })

	assertEquals(messages.map((message) => message.id), ["user", "answer", "next-user"])
})
