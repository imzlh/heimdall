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
import { MAX_ASK_USER_QUESTIONS } from "../config/constants.ts"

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

Deno.test("legacy image fields cannot block a text chat send", () => {
	const event = validateChatWsClientEvent({
		type: "send",
		model: "gpt-4",
		mode: "image",
		imageModel: "x".repeat(10_000),
	})
	assertEquals(event, {
		type: "send",
		model: "gpt-4",
		conversationId: undefined,
		systemPrompt: undefined,
		reasoningEffort: undefined,
		text: undefined,
		assetIds: undefined,
		askResponse: undefined,
	})
})

Deno.test("reasoning effort accepts only the supported chat values", () => {
	const event = validateChatWsClientEvent({
		type: "send",
		model: "gpt-4",
		reasoningEffort: "high",
	})
	assert(event.type === "send")
	assertEquals(event.reasoningEffort, "high")
	assertThrows(() =>
		validateChatWsClientEvent({ type: "send", model: "gpt-4", reasoningEffort: "extreme" })
	)
})

Deno.test("ask-user responses are bounded and normalized", () => {
	const event = validateChatWsClientEvent({
		type: "send",
		model: "gpt-4",
		conversationId: "c1",
		askResponse: {
			requestId: " ask_1 ",
			answers: [{ questionId: " question_1 ", value: " Docker " }],
		},
	})
	assert(event.type === "send")
	assertEquals(event.askResponse, {
		requestId: "ask_1",
		answers: [{ questionId: "question_1", value: "Docker" }],
	})
	assertThrows(() =>
		validateChatWsClientEvent({
			type: "send",
			model: "gpt-4",
			askResponse: { requestId: "ask_1", answers: [] },
		})
	)

	// The socket must accept exactly as many answers as the tool is allowed to ask
	// questions. When these two numbers were written out separately, raising the
	// question cap left the socket rejecting the fourth answer of a question set the
	// model had already been permitted to ask — so the user could not reply at all.
	const four = Array.from({ length: MAX_ASK_USER_QUESTIONS }, (_, index) => ({
		questionId: `question_${index + 1}`,
		value: "y",
	}))
	const full = validateChatWsClientEvent({
		type: "send",
		model: "gpt-4",
		askResponse: { requestId: "ask_1", answers: four },
	})
	assert(full.type === "send")
	assertEquals(full.askResponse?.answers.length, MAX_ASK_USER_QUESTIONS)
	assertThrows(() =>
		validateChatWsClientEvent({
			type: "send",
			model: "gpt-4",
			askResponse: {
				requestId: "ask_1",
				answers: [...four, { questionId: "question_5", value: "y" }],
			},
		})
	)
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

Deno.test("a stop cannot abort a conversation this socket never sent to", async () => {
	resetActiveChatWsRunsForTesting()
	const started = deferred()
	const gate = deferred()
	let victimAborted = false
	const victim = new ChatWsSession(
		(_input, _emit, { signal }) => {
			signal.addEventListener("abort", () => {
				victimAborted = true
			})
			started.resolve()
			return gate.promise
		},
		() => {},
	)
	const victimRun = victim.handleFrame(
		JSON.stringify({ type: "send", model: "gpt-4", conversationId: "victim-conv" }),
	)
	await started.promise

	// The run registry is process-wide and keyed only by conversation id, and ids
	// are handed out in plaintext by the conversation list. Without an ownership
	// check any connected client could cancel any other client's generation just
	// by naming it.
	const attacker = new ChatWsSession(() => Promise.resolve(), () => {})
	await attacker.handleFrame(
		JSON.stringify({ type: "stop", conversationId: "victim-conv" }),
	)
	assert(!victimAborted, "a foreign socket must not be able to abort this run")

	// The owner can still stop its own run.
	await victim.handleFrame(JSON.stringify({ type: "stop", conversationId: "victim-conv" }))
	assert(victimAborted, "the owning socket must still be able to stop its run")
	gate.resolve()
	await victimRun
})

Deno.test("a send aborted before it starts still releases its registry entry", async () => {
	resetActiveChatWsRunsForTesting()
	const session = new ChatWsSession(() => Promise.resolve(), () => {})
	// Queue a send, then stop it while it is still waiting behind the chain. The
	// early-return path used to skip cleanup, leaving the session permanently
	// "busy" and a dead controller pinned in the process-wide registry.
	const queued = session.handleFrame(
		JSON.stringify({ type: "send", model: "gpt-4", conversationId: "c-leak" }),
	)
	await session.handleFrame(JSON.stringify({ type: "stop", conversationId: "c-leak" }))
	await queued
	assert(!session.hasActiveRun, "an aborted queued send must not leave the session active")
})

Deno.test("a conversationId with surrounding whitespace reaches the orchestrator normalized", async () => {
	resetActiveChatWsRunsForTesting()
	let seen: string | undefined = "unset"
	const session = new ChatWsSession((input) => {
		seen = input.conversationId
		return Promise.resolve()
	}, () => {})
	await session.handleFrame(
		JSON.stringify({ type: "send", model: "gpt-4", conversationId: "  c-trim  " }),
	)
	// The registry keys on the trimmed id. If the orchestrator received the raw
	// string it would fail its lookup and silently create a second conversation,
	// forking the history and bypassing the single-run-per-conversation ordering.
	assertEquals(seen, "c-trim")
})

/** A session whose run is parked until its gate is released, like a live generation. */
function parkedSession(
	conversationId: string | undefined,
	onAbort: () => void,
	announce?: string,
): {
	session: ChatWsSession
	run: Promise<void>
	started: Promise<void>
	release: () => void
} {
	const started = deferred()
	const gate = deferred()
	const session = new ChatWsSession(
		async (_input, emit, { signal }) => {
			signal.addEventListener("abort", () => {
				onAbort()
				gate.resolve()
			})
			// A send without a conversationId makes the orchestrator create one; the
			// announcement is the only place that id is ever exposed.
			if (announce) {
				await emit({
					type: "conversation",
					conversation: {
						id: announce,
						title: "t",
						model: "gpt-4",
						systemPrompt: "",
						reasoningEffort: "medium",
						titleAuto: false,
						mode: "text",
						imageModel: "",
						createdAt: 0,
						updatedAt: 0,
						messages: [],
					},
				})
			}
			started.resolve()
			await gate.promise
		},
		() => {},
	)
	const frame: Record<string, unknown> = { type: "send", model: "gpt-4" }
	if (conversationId) frame.conversationId = conversationId
	const run = session.handleFrame(JSON.stringify(frame))
	return { session, run, started: started.promise, release: () => gate.resolve() }
}

Deno.test("only a bounded number of runs may outlive their sockets", async () => {
	resetActiveChatWsRunsForTesting()
	// Each iteration is the whole attack: open a socket, send one frame, close.
	// Every accepted run is a funded upstream generation, so the number that may
	// survive without a socket has to be capped or one client can pin the gateway
	// to arbitrarily many concurrent generations for free.
	const aborted: number[] = []
	const parked: Array<ReturnType<typeof parkedSession>> = []
	const total = 12
	for (let index = 0; index < total; index++) {
		const held = parkedSession(`c${index}`, () => aborted.push(index))
		parked.push(held)
		await held.started
		held.session.close()
	}
	try {
		assertEquals(
			aborted.length,
			4,
			`only the detached budget may survive a close, aborted ${aborted.length} of ${total}`,
		)
		// The runs kept alive are the earliest arrivals; the overflow is shed.
		assertEquals(aborted, [8, 9, 10, 11])

		// Budget is a live count, not a high-water mark: when a detached run
		// finishes, the next socket to close may detach again.
		parked[0].release()
		await parked[0].run
		const next = parkedSession("c-after", () => aborted.push(99))
		parked.push(next)
		await next.started
		next.session.close()
		assertEquals(aborted.includes(99), false, "a freed detach slot must be reusable")
	} finally {
		resetActiveChatWsRunsForTesting()
		await Promise.all(parked.map((held) => held.run))
	}
})

Deno.test("a detached run on a server-created conversation is still stoppable", async () => {
	resetActiveChatWsRunsForTesting()
	let aborted = false
	// No conversationId: the first message of every conversation. The id exists
	// only inside the orchestrator until it is announced.
	const held = parkedSession(undefined, () => {
		aborted = true
	}, "conv-server")
	await held.started
	held.session.close()

	// The browser reconnects on a new socket and cancels the generation it left.
	const reconnected = new ChatWsSession(() => Promise.resolve(), () => {})
	await reconnected.handleFrame(
		JSON.stringify({ type: "stop", conversationId: "conv-server" }),
	)
	assert(aborted, "a reconnected socket must be able to stop the run it detached from")
	await held.run
})

Deno.test("a detached run on a server-created conversation is reachable for shutdown", async () => {
	resetActiveChatWsRunsForTesting()
	let aborted = false
	const held = parkedSession(undefined, () => {
		aborted = true
	}, "conv-shutdown")
	await held.started
	held.session.close()
	// A run addressable by nothing cannot be drained on shutdown either: it keeps
	// writing to the store while the process is trying to stop.
	resetActiveChatWsRunsForTesting()
	assert(aborted, "a detached run must remain reachable through the run registry")
	await held.run
})
