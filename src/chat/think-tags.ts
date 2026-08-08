/**
 * Route a model's inline `<think>` block to the reasoning channel.
 *
 * Reasoning models are supposed to report deliberation out of band, in
 * `delta.reasoning_content`, which the orchestrator already keeps in a buffer of
 * its own and the UI already renders in its own collapsible panel. But the
 * DeepSeek-R1 and Qwen family — and any model reached through a relay that
 * re-serialises their output — commonly inline it instead, as
 * `<think>…</think>` at the head of `delta.content`. Nothing downstream looks
 * for that, so it accumulates into the answer text: it is stored as the turn's
 * prose, replayed to the model next turn as though it had said it out loud, and
 * shown to the reader merged into the answer with no delimiter at all (the UI's
 * sanitiser drops the tags themselves, since `think` is not in its allow-list).
 * The same model behind a provider that reports reasoning properly behaves
 * correctly, which is why this only happens sometimes.
 *
 * Splitting a token stream is not string replacement, and the three constraints
 * that shape this are all about deciding with less than the full text in hand:
 *
 * 1. A tag can straddle a chunk boundary. `<thi` may arrive with one SSE event
 *    and `nk>` with the next, so a decision is deferred until enough characters
 *    exist to make it — but only ever a bounded number of them
 *    (`MAX_PENDING_CHARS`), so a stream that opens with a lone `<` cannot hold
 *    the reader's text hostage waiting for a tag that never comes.
 *
 * 2. Text must not be held back once the shape is known. After the opening tag
 *    is ruled out, every later chunk passes straight through untouched; the
 *    scanner never re-examines text it has already emitted.
 *
 * 3. An opening tag is only honoured at the very start of the reply. A model
 *    explaining these tags mid-answer, or quoting them in a code block, writes
 *    the same characters, and rewriting *that* into hidden reasoning would
 *    silently delete a paragraph the reader asked for. The inline convention
 *    always puts the block first, so requiring position zero (bar leading
 *    whitespace) keeps the fix and drops the false positives.
 *
 * Nothing here throws, and unparseable input degrades to "it is all text",
 * which is the pre-existing behaviour.
 */

/**
 * Openers recognised at the head of a reply. Longest first, so a `<thinking>`
 * block is not matched as `<think>` with a stray `ing>` left in the reasoning.
 */
const OPEN_TAGS = ["<thinking>", "<think>"] as const

/**
 * Closers accepted, independent of which opener was seen. A relay that rewrites
 * one and not the other leaves a mismatched pair, and honouring whichever
 * arrives recovers the split instead of treating the rest of the reply as
 * unterminated deliberation.
 */
const CLOSE_TAGS = ["</thinking>", "</think>"] as const

/** Longest tag, and so the most that ever needs holding to recognise one. */
const LONGEST_TAG = Math.max(...OPEN_TAGS.map((t) => t.length), ...CLOSE_TAGS.map((t) => t.length))

/**
 * Ceiling on text held while an opening tag is still possible. Whitespace may
 * legitimately precede the tag, so the hold is not bounded by the tag length
 * alone; without a cap, a reply beginning with a long run of newlines would
 * stall. Past this point the lead is emitted as the text it evidently is.
 */
const MAX_PENDING_CHARS = 64

/** Where a chunk of the model's `content` belongs. */
export interface ThinkSplit {
	/** Answer text, safe to show and to store as the turn's prose. */
	text: string
	/** Deliberation lifted out of an inline block, for the reasoning channel. */
	reasoning: string
}

type Phase =
	/** Start of reply; an opening tag is still possible, so the lead is held. */
	| "pending"
	/** Inside an inline block; output is reasoning until a closer arrives. */
	| "reasoning"
	/** Just past the closer; the blank lines framing the block are dropped. */
	| "trimming"
	/** Opening tag ruled out or block closed; everything is text, verbatim. */
	| "text"

/**
 * Incremental splitter over one model reply.
 *
 * Feed every `delta.content` to `push` in order and route what comes back; call
 * `flush` once the stream ends, to release anything still held. One instance
 * belongs to one reply — the phase is the position within that reply.
 */
export class ThinkTagStream {
	#phase: Phase = "pending"
	#held = ""

	/** Split one chunk. Either field may be empty; both may be non-empty. */
	push(chunk: string): ThinkSplit {
		if (!chunk) return { text: "", reasoning: "" }
		if (this.#phase === "text") return { text: chunk, reasoning: "" }
		this.#held += chunk
		return this.#drain()
	}

	/**
	 * Release what is still held, at end of stream.
	 *
	 * An unterminated block is reported as reasoning rather than text: the model
	 * declared it deliberation when it opened the tag, and a reply cut off
	 * mid-thought has no answer to show. The reader still sees it in the
	 * reasoning panel, so nothing is lost.
	 */
	flush(): ThinkSplit {
		const held = this.#held
		this.#held = ""
		const phase = this.#phase
		this.#phase = "text"
		if (!held) return { text: "", reasoning: "" }
		return phase === "reasoning" ? { text: "", reasoning: held } : { text: held, reasoning: "" }
	}

	#drain(): ThinkSplit {
		let text = ""
		let reasoning = ""
		for (;;) {
			if (this.#phase === "pending") {
				const lead = this.#held.match(/^\s*/)?.[0] ?? ""
				const rest = this.#held.slice(lead.length)
				const open = OPEN_TAGS.find((tag) => rest.startsWith(tag))
				if (open) {
					// The whitespace before the tag is dropped with it: it belongs to
					// the block's framing, not to an answer that has not started.
					this.#held = rest.slice(open.length)
					this.#phase = "reasoning"
					continue
				}
				// Still short of a verdict: `rest` is a prefix of a tag, or empty with
				// only whitespace so far. Hold, unless holding has gone on too long.
				const undecided = rest.length === 0 ||
					OPEN_TAGS.some((tag) => tag.startsWith(rest))
				if (undecided && this.#held.length <= MAX_PENDING_CHARS) break
				this.#phase = "text"
				continue
			}
			if (this.#phase === "reasoning") {
				const close = firstCloseTag(this.#held)
				if (close) {
					reasoning += this.#held.slice(0, close.at)
					this.#held = this.#held.slice(close.at + close.tag.length)
					this.#phase = "trimming"
					continue
				}
				// Emit all but a possible partial closer, so a `</thi` split across two
				// chunks is still recognised as a tag rather than shown as reasoning.
				const safe = closeTagHoldFrom(this.#held)
				reasoning += this.#held.slice(0, safe)
				this.#held = this.#held.slice(safe)
				break
			}
			if (this.#phase === "trimming") {
				// The inline convention writes `</think>\n\n` before the answer, and
				// keeping that would open the reply with a blank line. A phase rather
				// than one regex over the held text, because per-token streaming
				// delivers the closer and those newlines in separate chunks — the
				// state has to outlive the chunk that ended the block.
				const kept = this.#held.replace(/^\s+/, "")
				if (!kept) {
					this.#held = ""
					break
				}
				this.#held = kept
				this.#phase = "text"
				continue
			}
			text += this.#held
			this.#held = ""
			break
		}
		return { text, reasoning }
	}
}

/** Earliest closing tag in `text`, or null if none is complete yet. */
function firstCloseTag(text: string): { at: number; tag: string } | null {
	let best: { at: number; tag: string } | null = null
	for (const tag of CLOSE_TAGS) {
		const at = text.indexOf(tag)
		if (at < 0) continue
		if (!best || at < best.at || (at === best.at && tag.length > best.tag.length)) {
			best = { at, tag }
		}
	}
	return best
}

/**
 * Offset from which `text` must be held back because it may yet become a
 * closing tag. Returns `text.length` when no suffix could extend into one.
 */
function closeTagHoldFrom(text: string): number {
	// Only the last few characters can still grow into a tag; a complete one was
	// already ruled out by the caller. Every `<` in that window is tried, not just
	// the first: in `a < b </thi` the earlier one is ordinary prose, and stopping
	// there would emit the genuine partial closer as reasoning and leave the `>`
	// arriving next chunk to match nothing.
	const from = Math.max(0, text.length - LONGEST_TAG + 1)
	for (let at = text.indexOf("<", from); at >= 0; at = text.indexOf("<", at + 1)) {
		if (CLOSE_TAGS.some((tag) => tag.startsWith(text.slice(at)))) return at
	}
	return text.length
}

/**
 * Split a complete reply in one call, for a non-streamed completion body.
 *
 * Same rules as the streaming path, and deliberately the same code: a provider
 * may answer a `stream: true` request with a single JSON body, and the reader
 * should not get a different reply depending on how it was framed.
 */
export function splitThinkTags(content: string): ThinkSplit {
	const stream = new ThinkTagStream()
	const first = stream.push(content)
	const last = stream.flush()
	return { text: first.text + last.text, reasoning: first.reasoning + last.reasoning }
}
