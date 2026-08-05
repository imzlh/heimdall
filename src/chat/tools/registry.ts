/**
 * The set of tools a chat run may offer, and the dispatch that answers a call.
 *
 * Two things are centralised here and nothing else. Which tools appear in a
 * request, and which handler runs when a name comes back. Everything a specific
 * tool needs in order to do its work — budgets, streamed placeholders, the parts
 * it appends to the reply — stays inside that tool, because those differ so much
 * between tools that a shared shape for them would be a union of single-use
 * fields rather than an abstraction.
 *
 * The dispatch table is the substantive part. Without one, a run that offers two
 * tools has to route by hand, and correctness rests on an ordering: the
 * early-returning tool must be checked before the loop that assumes every call
 * belongs to the other one. That holds until an argument fails to parse and a
 * call falls through into a handler that was never meant to see it. Looking the
 * name up in a table removes the ordering from the problem entirely, and an
 * unrecognised name has exactly one answer instead of depending on which handler
 * happened to receive it.
 */

/** A tool as the model sees it, in OpenAI function-calling shape. */
export interface ToolSchema {
	type: "function"
	function: {
		name: string
		description: string
		parameters: Record<string, unknown>
	}
}

/**
 * One tool call the model asked for.
 *
 * `arguments` is the raw JSON string, unparsed. Models emit arguments that are
 * truncated, doubly-encoded, or not JSON at all, and a tool that answers such a
 * call with a readable error keeps the reply alive where a parse throw would end
 * it.
 */
export interface ToolCall {
	id: string
	name: string
	arguments: string
}

/**
 * What a handler did.
 *
 * `result` is the string the model receives as the tool's reply, and the run
 * continues. `interrupt` ends the run instead: the handler has already recorded
 * whatever the reader needs to see, and no tool reply is sent, because the
 * conversation is now waiting on something outside this run. A handler that
 * interrupts is responsible for leaving the reply in a state a later turn can
 * resume from — nothing here can check that for it.
 */
export type ToolOutcome =
	| { kind: "result"; result: string }
	| { kind: "interrupt" }

/**
 * A tool bound to one run.
 *
 * Instances live for the whole run and close over its mutable state, so `schema`
 * is asked again every round: a budget spent mid-reply, or a source image that
 * only exists after the first round, changes both whether the tool is offered
 * and what its parameters say.
 */
export interface ChatTool {
	readonly name: string
	/**
	 * Whether this tool can end the run rather than reply to it.
	 *
	 * Calls to an interrupting tool are dispatched before the rest of the round.
	 * A model that asks a question and requests paid work in the same round has
	 * not yet heard the answer that may make the work pointless, so paying for it
	 * first spends the budget on something the reply then discards.
	 */
	readonly interrupts?: boolean
	/**
	 * This round's schema, or undefined when the tool cannot run.
	 *
	 * Called exactly once per round. A tool whose schema describes round-scoped
	 * state may therefore capture that state here and rely on it holding for
	 * every call the round produces.
	 *
	 * Undefined must mean the tool is genuinely unusable, not merely unlikely to
	 * be useful. Describing a capability the run cannot deliver is how a model
	 * ends up promising the reader something that never arrives.
	 */
	schema(): ToolSchema | undefined
	execute(call: ToolCall): Promise<ToolOutcome>
}

/** The reply to a name no tool answers to. */
const UNKNOWN_TOOL_RESULT = JSON.stringify({ ok: false, error: "unknown tool" })

/**
 * One round's offer: the schemas sent upstream, and the dispatch that matches it.
 *
 * Deliberately a snapshot. Which tools are available is decided once, before the
 * request, and a call is then answered against that decision rather than against
 * whatever the state has become by the time the call arrives. Re-deciding at
 * dispatch time would let a budget spent by the round's first call change what
 * its second call is resolved against, so the model would be answered on terms
 * it was never shown.
 */
export interface OfferedTools {
	/** Schemas for this round, in registration order. Empty when none apply. */
	readonly schemas: ToolSchema[]
	/** Whether a name was offered this round. */
	has(name: string): boolean
	/** Interrupting tools first, otherwise the model's own order. */
	order<T>(calls: readonly T[], nameOf: (call: T) => string): T[]
	/**
	 * Run a call.
	 *
	 * A name that was not offered is answered rather than executed. Honouring a
	 * call for a withdrawn tool would reopen whichever budget withdrew it, so a
	 * run that had stopped offering something could still be talked into doing it.
	 */
	dispatch(call: ToolCall): Promise<ToolOutcome>
}

/**
 * Ask every tool what it offers this round and freeze the answer.
 *
 * Each tool's `schema` is invoked once here and not again for the rest of the
 * round.
 */
export function offerTools(tools: readonly ChatTool[]): OfferedTools {
	const available: { tool: ChatTool; schema: ToolSchema }[] = []
	for (const tool of tools) {
		const schema = tool.schema()
		if (schema) available.push({ tool, schema })
	}
	const byName = new Map(available.map((entry) => [entry.tool.name, entry.tool]))
	return {
		schemas: available.map((entry) => entry.schema),
		has: (name) => byName.has(name),
		order: (calls, nameOf) => {
			const first: typeof calls[number][] = []
			const rest: typeof calls[number][] = []
			for (const call of calls) {
				if (byName.get(nameOf(call))?.interrupts) first.push(call)
				else rest.push(call)
			}
			return [...first, ...rest]
		},
		dispatch: async (call) => {
			const tool = byName.get(call.name)
			if (!tool) return { kind: "result", result: UNKNOWN_TOOL_RESULT }
			return await tool.execute(call)
		},
	}
}

/**
 * Parse a call's arguments, or undefined when they are not a JSON object.
 *
 * Absent arguments are an empty object, not a failure: a tool whose parameters
 * are all optional is legitimately called with none, and several providers send
 * `""` rather than `"{}"` in that case. An array or a bare scalar is a failure,
 * because a handler reading named fields off one silently sees undefined
 * everywhere and reports a missing-field error that tells the model nothing
 * about what was actually wrong.
 */
export function parseToolArguments(raw: string): Record<string, unknown> | undefined {
	const text = raw.trim()
	if (!text) return {}
	let parsed: unknown
	try {
		parsed = JSON.parse(text)
	} catch {
		return undefined
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined
	return parsed as Record<string, unknown>
}

/** A tool reply the model can act on: `{"ok":true,...}` with optional payload. */
export function toolSuccess(payload: Record<string, unknown> = {}): string {
	return JSON.stringify({ ok: true, ...payload })
}

/**
 * A tool reply reporting failure.
 *
 * Bounded, because a failure string can carry an upstream body, and every later
 * round of the same reply resends the whole transcript including this line.
 */
export function toolFailure(error: string, maxChars: number): string {
	const text = error.trim() || "the tool failed"
	return JSON.stringify({
		ok: false,
		error: text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text,
	})
}
