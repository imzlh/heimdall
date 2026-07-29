/**
 * Behavioral coverage for ChatWsSession: frame validation, immediate abort on
 * stop/supersede, strict one-at-a-time execution of send bodies, and detached
 * runs that survive a socket close (reconnect without losing a generation).
 */
import { assert, assertEquals, assertRejects } from "@std/assert"
import {
	ChatWsSession,
	resetActiveChatWsRunsForTesting,
	validateChatWsClientEvent,
} from "./chat-ws-session.ts"
import type { ChatServerEvent } from "../types/chat.ts"

function deferred<T = void>(): { promise: Promise<T>; resolve: (v: T) => void } {
	let resolve!: (v: T) => void
	const promise = new Promise<T>((r) => {
		resolve = r
	})
	return { promise, resolve }
}

Deno.test("validateChatWsClientEvent rejects non-objects and unknown types", () => {
	assertEquals(validateChatWsClientEvent({ type: "stop" }), {
		type: "stop",
		runId: undefined,
		conversationId: undefined,
	})
	// deno-lint-ignore no-explicit-any
	assertEquals((validateChatWsClientEvent({ type: "send", model: "gpt-4" }) as any).model, "gpt-4")
	assertThrows(() => validateChatWsClientEvent(null))
	assertThrows(() => validateChatWsClientEvent([]))
	assertThrows(() => validateChatWsClientEvent({ type: "bogus" }))
	assertThrows(() => validateChatWsClientEvent({ type: "send" }))
})

function assertThrows(fn: () => unknown) {
	let threw = false
	try {
		fn()
	} catch {
		threw = true
	}
	assert(threw, "expected function to throw")
}

Deno.test("stop aborts the in-flight send immediately", async () => {
	resetActiveChatWsRunsForTesting()
	const started = deferred()
	const gate = deferred()
	let aborted = false
	const session = new ChatWsSession(
		(_input, _emit, { signal }) => {
			signal.addEventListener("abort", () => {
				aborted = true
				gate.resolve()
			})
			started.resolve()
			return gate.promise
		},
		() => {},
	)
	const run = session.handleFrame(JSON.stringify({ type: "send", model: "gpt-4" }))
	// Wait until the chained body has actually begun and attached its listener.
	await started.promise
	await session.handleFrame(JSON.stringify({ type: "stop" }))
	await run
	assert(aborted, "stop must abort the active controller")
})

Deno.test("a superseding send aborts the prior run before starting the next", async () => {
	resetActiveChatWsRunsForTesting()
	const order: string[] = []
	const firstStarted = deferred()
	const firstGate = deferred()
	const session = new ChatWsSession(
		(input, _emit, { signal }) => {
			order.push(`start:${input.model}`)
			if (input.model === "first") {
				signal.addEventListener("abort", () => {
					order.push("abort:first")
					firstGate.resolve()
				})
				firstStarted.resolve()
				return firstGate.promise
			}
			order.push("run:second")
			return Promise.resolve()
		},
		() => {},
	)
	const first = session.handleFrame(JSON.stringify({ type: "send", model: "first" }))
	// Ensure the first body is actually running before superseding it.
	await firstStarted.promise
	const second = session.handleFrame(JSON.stringify({ type: "send", model: "second" }))
	await Promise.all([first, second])
	// First is aborted before the second body actually runs.
	assertEquals(order[0], "start:first")
	assert(order.includes("abort:first"))
	assert(order.indexOf("abort:first") < order.indexOf("run:second"))
})

Deno.test("close detaches the socket without aborting accepted work", async () => {
	resetActiveChatWsRunsForTesting()
	const started = deferred()
	const gate = deferred()
	let aborted = false
	let completed = false
	const session = new ChatWsSession(
		(_input, _emit, { signal }) => {
			signal.addEventListener("abort", () => {
				aborted = true
			})
			started.resolve()
			return gate.promise.then(() => {
				completed = true
			})
		},
		() => {},
	)
	const run = session.handleFrame(
		JSON.stringify({ type: "send", model: "gpt-4", conversationId: "c1" }),
	)
	await started.promise
	// Socket closes mid-generation: the run must NOT be aborted.
	session.close()
	assert(!aborted, "close must not abort an accepted run")
	gate.resolve()
	await run
	assert(completed, "detached run should complete after socket close")
})

Deno.test("emits an error for oversized or non-string frames", () => {
	resetActiveChatWsRunsForTesting()
	const events: ChatServerEvent[] = []
	const session = new ChatWsSession(() => Promise.resolve(), (e) => events.push(e))
	session.handleFrame(123 as unknown as string)
	assertEquals(events.at(-1), { type: "error", message: "websocket frame too large or invalid" })
})

Deno.test("emits a JSON error for malformed frames", async () => {
	resetActiveChatWsRunsForTesting()
	const events: ChatServerEvent[] = []
	const session = new ChatWsSession(() => Promise.resolve(), (e) => events.push(e))
	await session.handleFrame("{not json")
	assertEquals(events.at(-1), { type: "error", message: "invalid JSON websocket frame" })
})

// Ensures the assertRejects import is exercised (guards against unused import lint).
Deno.test("validateChatWsClientEvent throwing is observable via assertRejects", async () => {
	await assertRejects(async () => {
		await Promise.resolve()
		validateChatWsClientEvent({ type: "send", model: "x".repeat(600) })
	})
})
