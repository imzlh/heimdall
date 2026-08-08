import { assertEquals } from "@std/assert"
import {
	type ChatTool,
	offerTools,
	parseToolArguments,
	type ToolCall,
	toolFailure,
	type ToolSchema,
	toolSuccess,
} from "./registry.ts"

function schema(name: string): ToolSchema {
	return {
		type: "function",
		function: {
			name,
			description: `does ${name}`,
			parameters: { type: "object", properties: {}, additionalProperties: false },
		},
	}
}

/** A tool whose availability and record of calls a test can inspect. */
function stub(
	name: string,
	options: { available?: boolean; interrupts?: boolean } = {},
): ChatTool & { calls: ToolCall[]; available: boolean; schemaReads: number } {
	const tool = {
		name,
		interrupts: options.interrupts,
		available: options.available ?? true,
		calls: [] as ToolCall[],
		schemaReads: 0,
		schema() {
			tool.schemaReads++
			return tool.available ? schema(name) : undefined
		},
		execute(call: ToolCall) {
			tool.calls.push(call)
			return Promise.resolve({ kind: "result" as const, result: toolSuccess({ ran: name }) })
		},
	}
	return tool
}

function call(name: string, args = "{}"): ToolCall {
	return { id: `call_${name}`, name, arguments: args }
}

Deno.test("an offer lists available tools in registration order", () => {
	const offer = offerTools([stub("alpha"), stub("beta")])
	assertEquals(offer.schemas.map((s) => s.function.name), ["alpha", "beta"])
})

Deno.test("a tool that cannot run this round is not described to the model", () => {
	const offer = offerTools([stub("alpha"), stub("beta", { available: false })])
	assertEquals(offer.schemas.map((s) => s.function.name), ["alpha"])
	assertEquals(offer.has("beta"), false)
})

Deno.test("a call is routed to the tool that owns the name", async () => {
	const alpha = stub("alpha")
	const beta = stub("beta")
	const outcome = await offerTools([alpha, beta]).dispatch(call("beta"))
	assertEquals(outcome, { kind: "result", result: JSON.stringify({ ok: true, ran: "beta" }) })
	assertEquals(alpha.calls.length, 0)
	assertEquals(beta.calls.length, 1)
})

Deno.test("an unknown name is answered without reaching any tool", async () => {
	const alpha = stub("alpha")
	const outcome = await offerTools([alpha]).dispatch(call("nonexistent"))
	assertEquals(outcome, {
		kind: "result",
		result: JSON.stringify({ ok: false, error: "unknown tool" }),
	})
	assertEquals(alpha.calls.length, 0)
})

// A budget that withdrew a tool mid-reply is the reason it stopped being
// offered. Executing a call for it anyway would spend exactly the resource the
// withdrawal was protecting.
Deno.test("a call for a withdrawn tool is refused rather than executed", async () => {
	const withdrawn = stub("alpha", { available: false })
	const outcome = await offerTools([withdrawn]).dispatch(call("alpha"))
	assertEquals(outcome, {
		kind: "result",
		result: JSON.stringify({ ok: false, error: "unknown tool" }),
	})
	assertEquals(withdrawn.calls.length, 0)
})

// A tool whose schema describes round-scoped state — such as a numbered list of
// images the model may edit — must be able to capture that state when asked. A
// second read mid-round could renumber the list underneath a call that was
// resolved against the first reading.
Deno.test("a round reads each schema exactly once, however many calls arrive", async () => {
	const alpha = stub("alpha")
	const offer = offerTools([alpha])
	assertEquals(alpha.schemaReads, 1)
	await offer.dispatch(call("alpha"))
	await offer.dispatch(call("alpha"))
	await offer.dispatch(call("unknown"))
	assertEquals(offer.has("alpha"), true)
	assertEquals(alpha.schemaReads, 1)
})

Deno.test("an interrupting tool reports the interrupt to the caller", async () => {
	const pausing: ChatTool = {
		name: "pause",
		interrupts: true,
		schema: () => schema("pause"),
		execute: () => Promise.resolve({ kind: "interrupt" as const }),
	}
	assertEquals(await offerTools([pausing]).dispatch(call("pause")), { kind: "interrupt" })
})

Deno.test("interrupting calls are ordered ahead of the rest, stably", () => {
	const offer = offerTools([stub("draw"), stub("ask", { interrupts: true })])
	const calls = [call("draw"), call("ask"), call("draw"), call("unknown")]
	assertEquals(
		offer.order(calls, (c) => c.name).map((c) => c.name),
		["ask", "draw", "draw", "unknown"],
	)
})

// A model that writes `get_current_time` for `current_time` has made a spelling
// mistake, and the run used to end on it: the call was filtered out before
// dispatch, so the round produced no tool result and the reply stopped after
// reasoning that promised a lookup. Nothing told the model, and nothing told the
// reader.
Deno.test("a near miss for an offered tool is reported as a misspelling", () => {
	const offer = offerTools([stub("current_time"), stub("web_search")])
	// An extra word, which is the mistake models actually make.
	assertEquals(offer.isMisspeltTool("get_current_time"), true)
	// A plain typo.
	assertEquals(offer.isMisspeltTool("curent_time"), true)
	assertEquals(offer.isMisspeltTool("web_serch"), true)
	// A trailing plural, which is one edit.
	assertEquals(offer.isMisspeltTool("web_searchs"), true)
})

Deno.test("an offered name is never a misspelling of itself", () => {
	const offer = offerTools([stub("current_time")])
	// Otherwise the orchestrator would accept the same call down two paths, and a
	// real tool would be answered as though it did not exist.
	assertEquals(offer.isMisspeltTool("current_time"), false)
})

// The distinction the whole feature rests on. A tool withheld this round — its
// budget spent — must not be suggested back to the model: it would call it again,
// and the withdrawal would achieve nothing.
Deno.test("a withheld tool is not treated as a misspelling of itself", () => {
	const offer = offerTools([stub("draw", { available: false }), stub("current_time")])
	assertEquals(offer.schemas.map((s) => s.function.name), ["current_time"])
	assertEquals(offer.isMisspeltTool("draw"), false)
})

Deno.test("an invented name is not mistaken for a misspelling", () => {
	const offer = offerTools([stub("current_time"), stub("remember"), stub("forget")])
	// Too short to be a typo of `current_time`: a model calling a bare `time` has
	// invented a tool, and answering it as a typo invites more guessing.
	assertEquals(offer.isMisspeltTool("time"), false)
	assertEquals(offer.isMisspeltTool("execute_shell"), false)
	assertEquals(offer.isMisspeltTool(""), false)
})

// `remember` and `forget` are both real tools with opposite effects. Telling a
// model it misspelt one when it meant the other would send it to the wrong tool
// with confidence, which is worse than the silence this feature replaces.
Deno.test("two genuinely different tools are not misspellings of each other", () => {
	const offer = offerTools([stub("remember")])
	assertEquals(offer.isMisspeltTool("forget"), false)
})

Deno.test("parseToolArguments reads an object and treats absent arguments as empty", () => {
	assertEquals(parseToolArguments('{"a":1}'), { a: 1 })
	assertEquals(parseToolArguments(""), {})
	assertEquals(parseToolArguments("   "), {})
})

Deno.test("parseToolArguments refuses what is not a JSON object", () => {
	assertEquals(parseToolArguments("not json"), undefined)
	assertEquals(parseToolArguments("[1,2]"), undefined)
	assertEquals(parseToolArguments('"text"'), undefined)
	assertEquals(parseToolArguments("null"), undefined)
	assertEquals(parseToolArguments("7"), undefined)
	// A truncated stream is the common case, and it must not throw.
	assertEquals(parseToolArguments('{"prompt":"half'), undefined)
})

Deno.test("toolFailure bounds a long error and keeps it valid JSON", () => {
	const parsed = JSON.parse(toolFailure("x".repeat(500), 40)) as { ok: boolean; error: string }
	assertEquals(parsed.ok, false)
	assertEquals(parsed.error.length, 40)
	assertEquals(parsed.error.endsWith("…"), true)
})

Deno.test("toolFailure substitutes a message when the error is blank", () => {
	assertEquals(toolFailure("   ", 100), JSON.stringify({ ok: false, error: "the tool failed" }))
})
