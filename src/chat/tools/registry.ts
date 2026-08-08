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
 * Longest edit distance at which one name is treated as a misspelling of another.
 *
 * Two covers the mistakes models actually make — a missing or added prefix word
 * is caught by the substring test below, and this catches `curent_time`,
 * `fetch_urls`, `web_serch`. Going wider starts matching genuinely different
 * tools: `remember` and `forget` are both real, and telling a model it misspelt
 * one when it meant the other would send it to the wrong tool with confidence.
 */
const MAX_TOOL_NAME_DISTANCE = 2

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
	/**
	 * Is this name a near miss for a tool that was offered this round?
	 *
	 * Exists so the caller can tell two failures apart. A model that writes
	 * `get_current_time` for `current_time` has made a spelling mistake and will
	 * fix it if told; a model that calls a tool this round deliberately withheld —
	 * because its budget is spent — must not be told anything, or it will call it
	 * again and the withdrawal achieves nothing.
	 *
	 * False for a name that was offered: there is nothing to correct.
	 */
	isMisspeltTool(name: string): boolean
}

/**
 * Edit distance between two names, bounded so a long pair costs little.
 *
 * Iterative single-row Levenshtein: O(a·b) time, O(b) space, on strings that are
 * tool names rather than page content. Returns early once every cell in a row
 * exceeds `limit`, because a caller only ever asks "is this within two?".
 */
function editDistance(a: string, b: string, limit: number): number {
	if (a === b) return 0
	if (Math.abs(a.length - b.length) > limit) return limit + 1
	let previous = Array.from({ length: b.length + 1 }, (_, i) => i)
	for (let i = 1; i <= a.length; i++) {
		const current = [i]
		let best = i
		for (let j = 1; j <= b.length; j++) {
			const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1
			const value = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost)
			current.push(value)
			if (value < best) best = value
		}
		if (best > limit) return limit + 1
		previous = current
	}
	return previous[b.length]
}

/**
 * Is `called` plausibly a misspelling of `real`?
 *
 * Two shapes, because models produce two kinds of mistake. One is an extra or
 * missing word — `get_current_time` for `current_time` — which is a containment
 * relation and can be arbitrarily long, so distance alone would miss it. The
 * other is a genuine typo, which distance catches.
 *
 * The containment test requires the shorter name to be at least half the longer,
 * so `time` is not read as a misspelling of `current_time`: a model that calls a
 * bare `time` has invented a tool rather than mistyped one, and answering it as a
 * typo would invite it to keep guessing.
 */
function looksMisspelt(called: string, real: string): boolean {
	const [shorter, longer] = called.length <= real.length ? [called, real] : [real, called]
	if (longer.includes(shorter) && shorter.length * 2 >= longer.length) return true
	return editDistance(called, real, MAX_TOOL_NAME_DISTANCE) <= MAX_TOOL_NAME_DISTANCE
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
		// Compared against the names offered *this round*, not every name the run
		// knows. A tool withheld this round is not something to suggest, and a name
		// close to it is far more likely a typo of one still on offer.
		isMisspeltTool: (name) => {
			if (!name || byName.has(name)) return false
			for (const offered of byName.keys()) {
				if (looksMisspelt(name, offered)) return true
			}
			return false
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
