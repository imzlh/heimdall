import { assertEquals } from "@std/assert"
import { splitThinkTags, ThinkTagStream } from "./think-tags.ts"

/** Feed a reply one chunk at a time and collect each channel in order. */
function run(chunks: string[]): { text: string; reasoning: string } {
	const stream = new ThinkTagStream()
	let text = ""
	let reasoning = ""
	for (const chunk of chunks) {
		const out = stream.push(chunk)
		text += out.text
		reasoning += out.reasoning
	}
	const tail = stream.flush()
	return { text: text + tail.text, reasoning: reasoning + tail.reasoning }
}

Deno.test("think-tags: inline block becomes reasoning, not answer text", () => {
	assertEquals(splitThinkTags("<think>先算一下</think>答案是 42。"), {
		text: "答案是 42。",
		reasoning: "先算一下",
	})
})

Deno.test("think-tags: <thinking> spelling is matched whole", () => {
	// Longest-first matching: `<think>` also prefixes this, and matching it would
	// leave `ing>` at the head of the reasoning.
	assertEquals(splitThinkTags("<thinking>嗯</thinking>好"), { text: "好", reasoning: "嗯" })
})

Deno.test("think-tags: opening tag split across chunks", () => {
	// The shape a relay actually produces: one SSE event per few characters.
	assertEquals(run(["<", "thi", "nk", ">", "考虑", "中", "</think>", "结论"]), {
		text: "结论",
		reasoning: "考虑中",
	})
})

Deno.test("think-tags: closing tag split across chunks is not shown as reasoning", () => {
	const out = run(["<think>算", "</th", "ink>", "答案"])
	assertEquals(out, { text: "答案", reasoning: "算" })
})

Deno.test("think-tags: text is not held back once the tag is ruled out", () => {
	// Every chunk after the verdict must pass through on the chunk it arrived on,
	// or the reader watches a stalled stream.
	const stream = new ThinkTagStream()
	assertEquals(stream.push("答案是 "), { text: "答案是 ", reasoning: "" })
	assertEquals(stream.push("42"), { text: "42", reasoning: "" })
	assertEquals(stream.flush(), { text: "", reasoning: "" })
})

Deno.test("think-tags: a mid-answer tag is left in the text", () => {
	// A model explaining or quoting the convention writes the same characters.
	// Rewriting this would delete a paragraph the reader asked for.
	const reply = "用 `<think>` 包裹思考，例如 <think>x</think>。"
	assertEquals(splitThinkTags(reply), { text: reply, reasoning: "" })
})

Deno.test("think-tags: a tag inside a fenced block is left alone", () => {
	const reply = "```html\n<think>x</think>\n```"
	assertEquals(splitThinkTags(reply), { text: reply, reasoning: "" })
})

Deno.test("think-tags: leading whitespace before the tag is dropped", () => {
	assertEquals(splitThinkTags("\n\n<think>想</think>答"), { text: "答", reasoning: "想" })
})

Deno.test("think-tags: blank lines after the closer do not open the answer", () => {
	assertEquals(splitThinkTags("<think>想</think>\n\n答案"), { text: "答案", reasoning: "想" })
})

Deno.test("think-tags: unterminated block is reported as reasoning", () => {
	// Cut off mid-thought: there is no answer to show, and the reader still sees
	// the deliberation in the reasoning panel.
	assertEquals(splitThinkTags("<think>想到一半就断了"), {
		text: "",
		reasoning: "想到一半就断了",
	})
})

Deno.test("think-tags: mismatched closer still ends the block", () => {
	assertEquals(splitThinkTags("<think>想</thinking>答"), { text: "答", reasoning: "想" })
})

Deno.test("think-tags: a lone '<' that never becomes a tag is emitted as text", () => {
	assertEquals(splitThinkTags("<"), { text: "<", reasoning: "" })
	assertEquals(run(["<", "3 是心形"]), { text: "<3 是心形", reasoning: "" })
})

Deno.test("think-tags: a long whitespace lead does not stall the stream", () => {
	// Bounded hold: past the cap the lead is emitted as the text it evidently is,
	// rather than waiting for a tag that is not coming.
	const lead = "\n".repeat(80)
	assertEquals(splitThinkTags(lead + "答案"), { text: lead + "答案", reasoning: "" })
})

Deno.test("think-tags: '<' in reasoning prose is not mistaken for a closer", () => {
	assertEquals(splitThinkTags("<think>若 a < b 且 b < c</think>则 a < c"), {
		text: "则 a < c",
		reasoning: "若 a < b 且 b < c",
	})
})

Deno.test("think-tags: prose '<' followed by a partial closer holds the right offset", () => {
	// `a < b ` then `</think>` arriving split: the earlier `<` is prose, and
	// stopping the scan there would leave the real closer unmatched.
	assertEquals(run(["<think>a < b </thi", "nk>答"]), { text: "答", reasoning: "a < b " })
})

Deno.test("think-tags: empty block yields neither channel content", () => {
	assertEquals(splitThinkTags("<think></think>答"), { text: "答", reasoning: "" })
})

Deno.test("think-tags: reply with no tag at all is untouched", () => {
	assertEquals(splitThinkTags("普通回答"), { text: "普通回答", reasoning: "" })
	assertEquals(splitThinkTags(""), { text: "", reasoning: "" })
})

Deno.test("think-tags: a second block later in the reply stays as text", () => {
	// Only the head block is the inline convention; a later one is the model
	// talking about tags, and hiding it would remove answer text.
	assertEquals(splitThinkTags("<think>一</think>答<think>二</think>"), {
		text: "答<think>二</think>",
		reasoning: "一",
	})
})

Deno.test("think-tags: per-character streaming matches one-shot splitting", () => {
	const reply = "<think>逐字推理 a < b</think>\n\n最终答案。"
	const once = splitThinkTags(reply)
	const streamed = run([...reply])
	assertEquals(streamed, once)
	assertEquals(once, { text: "最终答案。", reasoning: "逐字推理 a < b" })
})
