/**
 * Turn a fetched HTML page into readable Markdown, by scoring the document
 * rather than by trusting its tag names.
 *
 * This exists because `selectContentRegion` in `html-text.ts` can only ask "is
 * there a `<main>` or an `<article>`?", and a large share of real pages answer
 * no while still having an obvious article in them. On those pages the scanner
 * falls back to `<body>` and the model receives the site's navigation, cookie
 * banner, sidebar and promo rail ahead of the text somebody asked about —
 * measured on a representative page: 102 chrome links, and the headline at
 * character 884 of the output. Readability scores text density instead, which on
 * the same page yields the article alone.
 *
 * Two properties of this module are load-bearing, and both come from where it
 * runs rather than from what it does:
 *
 * 1. **Nothing here is entered on the main thread.** Extraction is synchronous
 *    and superlinear in both document size and DOM depth, so on a shared gateway
 *    it is a stall that every other in-flight request pays for. `extract-host.ts`
 *    runs it in a worker; this module is what that worker loads, and it must stay
 *    free of any dependency on gateway state so it can.
 *
 * 2. **The gates below still apply even so.** A worker bounds the blast radius
 *    of slow work but does not make it free: the host's deadline has to fire,
 *    the worker has to be torn down, and the next fetch pays a cold start. The
 *    gates keep the ordinary page on the fast path so that machinery is reserved
 *    for genuinely hostile input.
 *
 * Every cost bound here was measured, not guessed, and the measurements are
 * recorded on the constants. They were taken with deno-dom 0.1.56 and
 * @mozilla/readability 0.6.0; a bump to either is a reason to re-measure.
 *
 * Nothing here does I/O and nothing here throws: a document that defeats the
 * scorer degrades through semantic tags to a tag-stripped body, because the
 * alternative is a tool call that fails on a page a browser renders.
 */

import { DOMParser, type Element, type HTMLDocument, Node } from "@b-fuze/deno-dom"
import { Readability } from "@mozilla/readability"
import { boundText } from "./html-text.ts"

/**
 * Which strategy produced the text, for logging and for tests.
 *
 * Worth surfacing rather than hiding: a deployment where `readability` never
 * appears is one where the gates are mistuned or the pages are all hostile, and
 * that is invisible if every path reports the same way.
 */
export type ExtractMethod = "readability" | "article_tag" | "main_tag" | "body_fallback"

export interface ReadablePage {
	/** Document title, trimmed and bounded; undefined when absent or empty. */
	title?: string
	/** Readable Markdown, bounded by `maxChars`. */
	text: string
	/** True when `text` was cut at a limit, so a caller can say so. */
	truncated: boolean
	/** Which strategy produced `text`. */
	method: ExtractMethod
}

/**
 * Ceiling on the markup handed to `DOMParser`.
 *
 * Parse cost is linear in size — measured 138 ms at 1 MB, 515 ms at 4 MB, 1.0 s
 * at 8 MB — so this is not where the danger is; it exists so the exported entry
 * point is bounded even if a caller raises its own byte ceiling.
 */
const PARSE_MAX_HTML_CHARS = 8 * 1024 * 1024

/**
 * Ceiling on *source* nesting depth, checked BEFORE the parser runs.
 *
 * deno-dom's parse is quadratic in nesting depth and it pays that cost before
 * giving up: `"<div>".repeat(n)` measured 153 ms at 5_000, 1.3 s at 20_000,
 * 15.2 s at 60_000 and 64.9 s at 100_000 — every one of them ending in a
 * `RangeError`, so the work is spent and then thrown away. No post-parse check
 * can help, because there is no document to check.
 *
 * 4096 sits in the flat part of the curve (35 ms at depth 1024, 82 ms at 4096)
 * and comfortably above the deepest real documents.
 */
const SOURCE_MAX_NESTING_DEPTH = 4096

/**
 * Size and depth ceilings on the *scoring* pass, which is the expensive one.
 *
 * Readability is superlinear in both: 469 ms at 200 KB, 4.2 s at 700 KB, 17 s at
 * 1.4 MB; and on nesting alone 470 ms at depth 100, 1.3 s at 200, 7.2 s at 400,
 * 51 s at 800. Both dimensions are gated because either alone is insufficient —
 * a deeply nested page is *small*, around 86 KB at depth 800, so a size ceiling
 * would wave it straight through.
 *
 * The size ceiling is 128 KiB rather than the 256 KiB the curve would allow. At
 * 256 KiB a deliberately sibling-heavy page measured 630 ms of scoring; at
 * 128 KiB the same shape measured 250 ms. That difference is the worst case a
 * hostile page can buy, and it costs nothing real: 128 KiB of markup still
 * yields far more text than `maxChars`, so the character ceiling is what an
 * ordinary article meets first.
 */
const READABILITY_MAX_HTML_CHARS = 128 * 1024
const READABILITY_MAX_DOM_DEPTH = 128

/**
 * Depth at which the Markdown walker stops recursing and flattens the rest.
 *
 * `walk` costs one stack frame per node, so this is a guard against a real
 * stack overflow rather than a performance bound. It sits below the depth at
 * which deno-dom's own parser gives up, so it is normally unreachable.
 */
const WALK_MAX_DEPTH = 2000

/**
 * Absolute ceiling on emitted Markdown, independent of `maxChars`.
 *
 * A caller only ever keeps `maxChars`, but the walker builds the whole string
 * first, so without this a page could buy megabytes of intermediate allocation
 * to produce twenty thousand characters of output.
 */
const WALK_MAX_OUTPUT_CHARS = 1024 * 1024

/** Cap on a captured title, which is untrusted and can be arbitrarily long. */
const MAX_TITLE_CHARS = 300

/**
 * Shortest scored result accepted before falling through to semantic tags.
 *
 * Readability returns a best candidate even on a page that is mostly furniture,
 * and a two-word candidate is worse than what `<article>` would have given.
 */
const MIN_READABILITY_TEXT_CHARS = 40
const MIN_READABILITY_MARKDOWN_CHARS = 20

/** Shortest semantic-container result accepted before falling back to `<body>`. */
const MIN_SEMANTIC_MARKDOWN_CHARS = 10

/** Elements with no end tag; they never contribute source nesting depth. */
const VOID_TAGS = new Set([
	"area",
	"base",
	"br",
	"col",
	"embed",
	"hr",
	"img",
	"input",
	"link",
	"meta",
	"param",
	"source",
	"track",
	"wbr",
])

/**
 * Elements whose content is text rather than markup.
 *
 * Without this the depth probe reads `if (a < b)` inside a `<script>` as an open
 * tag, so a page with a few comparisons in its inline JavaScript looks thousands
 * of levels deep and is refused.
 */
const RAWTEXT_TAGS = new Set(["script", "style", "textarea", "title"])

/**
 * HTML5 implicit end tags, for the depth probe only.
 *
 * A new `<p>` closes an open one, so 5000 unclosed `<p>` is depth 1 and not
 * depth 5000. Without this the probe would reject ordinary sloppy markup —
 * which is most markup — and lose the scored path on pages that parse fine.
 */
const IMPLICIT_CLOSE: Readonly<Record<string, ReadonlySet<string>>> = {
	p: new Set(["p"]),
	li: new Set(["li"]),
	dt: new Set(["dt", "dd"]),
	dd: new Set(["dt", "dd"]),
	tr: new Set(["tr", "td", "th"]),
	td: new Set(["td", "th"]),
	th: new Set(["td", "th"]),
	option: new Set(["option"]),
	optgroup: new Set(["option", "optgroup"]),
	thead: new Set(["thead", "tbody", "tfoot", "tr", "td", "th"]),
	tbody: new Set(["thead", "tbody", "tfoot", "tr", "td", "th"]),
	tfoot: new Set(["thead", "tbody", "tfoot", "tr", "td", "th"]),
}

/** Elements dropped by the walker: their content is code or is not prose. */
const WALKER_DROPPED_TAGS = new Set([
	"script",
	"style",
	"noscript",
	"svg",
	"math",
	"template",
	"iframe",
	"object",
	"embed",
	"form",
	"button",
	"select",
])

/**
 * Page chrome, dropped only on the `<body>` fallback.
 *
 * Separate from `WALKER_DROPPED_TAGS` because these carry real prose on the
 * scored and semantic paths — an `<article>` legitimately contains a `<header>`
 * — and are furniture only when the whole body is being walked for want of
 * anything better.
 *
 * Skipped during the walk rather than removed from the tree beforehand.
 * `querySelectorAll` plus `node.remove()` per match is quadratic: each removal
 * has to locate the node among its parent's children, so a page of 90_000
 * sibling `<nav>` spent long enough in teardown to trip the host's kill deadline
 * — a self-inflicted denial of service on markup a browser renders instantly.
 * A skip set costs one set lookup per node and reads the same.
 */
const BODY_FALLBACK_CHROME = new Set(["nav", "footer", "header", "aside"])

/** Elements that open and close a Markdown block. */
const BLOCK_TAGS = new Set([
	"p",
	"div",
	"section",
	"article",
	"main",
	"header",
	"footer",
	"aside",
	"figure",
	"figcaption",
	"table",
	"thead",
	"tbody",
	"tfoot",
	"dd",
	"dt",
	"dl",
	"address",
])

/**
 * Collapse Markdown whitespace without touching its structure.
 *
 * Runs of blank lines become one, because block elements nest and a moderately
 * nested page emits a newline per level; trailing spaces go because they are
 * invisible to a reader and are tokens to a model.
 */
function collapseMarkdown(markdown: string): string {
	return markdown
		.replace(/\r\n?/g, "\n")
		.split("\n")
		.map((line) => line.replace(/[ \t]+$/g, "").replace(/[ \t]{2,}/g, " "))
		.join("\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim()
}

/**
 * Strip tags from a fragment, for the path where no parse is possible.
 *
 * `<[^<>]*>` rather than `<[^>]+>`: a negated class that can run past a `<`
 * costs O(n²) on a body of bare `<`, measured 1.8 s at 50 KB and over 90 s at
 * 400 KB with the unbounded form. The bounded form does 1 MB in 7 ms. This is
 * reached on exactly the inputs most likely to be hostile, so the difference is
 * not academic.
 */
function stripTagsLite(value: string): string {
	return value.replace(/<[^<>]*>/g, "")
}

/** End of a start tag: the `>`, or -1 if a `<` arrives first. Keeps scans linear. */
function findTagEnd(text: string, from: number): number {
	for (let i = from; i < text.length; i++) {
		const code = text.charCodeAt(i)
		if (code === 0x3E) return i
		if (code === 0x3C) return -1
	}
	return -1
}

/**
 * Read a `<title>` out of raw markup by index scan.
 *
 * The obvious regex — `/<title[^>]*>([\s\S]*?)<\/title>/i` — is quadratic when
 * either terminator never arrives, because every `<title` occurrence restarts a
 * scan to end of input: measured on `"<title".repeat(n)`, 504 ms at 60 KB and
 * 32.6 s at 480 KB. That shape is the normal case for hostile input, which is
 * the only input that reaches this function.
 */
function titleFromHtml(html: string): string {
	const lower = html.toLowerCase()
	let at = 0
	while (at < lower.length) {
		const start = lower.indexOf("<title", at)
		if (start < 0) return ""
		const nameEnd = start + 6
		const next = lower.charCodeAt(nameEnd)
		// `<titles>` must not match: require `>`, `/` or whitespace after the name.
		const boundary = Number.isNaN(next) || next === 0x3E || next === 0x2F || next === 0x20 ||
			(next >= 0x09 && next <= 0x0D)
		if (!boundary) {
			at = nameEnd
			continue
		}
		const open = findTagEnd(lower, nameEnd)
		if (open < 0) {
			at = nameEnd
			continue
		}
		const close = lower.indexOf("</title", open + 1)
		const body = close < 0 ? html.slice(open + 1) : html.slice(open + 1, close)
		return stripTagsLite(body).replace(/\s+/g, " ").trim()
	}
	return ""
}

/** Tag name at a `<`, or undefined when it is not a tag open. */
function tagNameAt(html: string, start: number): { name: string; closing: boolean } | undefined {
	let i = start + 1
	const closing = html.charCodeAt(i) === 0x2F
	if (closing) i++
	const from = i
	while (i < html.length) {
		const code = html.charCodeAt(i)
		const alnum = (code >= 0x61 && code <= 0x7A) || (code >= 0x41 && code <= 0x5A) ||
			(code >= 0x30 && code <= 0x39)
		if (!alnum) break
		i++
	}
	if (i === from) return undefined
	return { name: html.slice(from, i).toLowerCase(), closing }
}

/**
 * Linear source-depth probe, run before any parsing.
 *
 * One left-to-right pass; each tag pushes at most once and total pops are
 * bounded by total pushes, so this is O(chars). Measured 1.2 ms on 400 KB of
 * nested tags and 22.6 ms on 500 KB of bare `<` — which is the entire point,
 * since the parse it guards would spend 15 s on the same input and then throw.
 */
function exceedsSourceNestingDepth(html: string, limit: number): boolean {
	const lower = html.toLowerCase()
	const stack: string[] = []
	let at = 0
	while (at < html.length) {
		const lt = html.indexOf("<", at)
		if (lt < 0) return false
		at = lt + 1
		if (html.startsWith("<!--", lt)) {
			const end = html.indexOf("-->", lt + 4)
			// An unclosed comment swallows the rest of the document: nothing is left.
			if (end < 0) return false
			at = end + 3
			continue
		}
		const tag = tagNameAt(html, lt)
		if (!tag) continue
		if (tag.closing) {
			const idx = stack.lastIndexOf(tag.name)
			if (idx >= 0) stack.length = idx
			continue
		}
		if (RAWTEXT_TAGS.has(tag.name)) {
			const close = lower.indexOf(`</${tag.name}`, at)
			at = close < 0 ? html.length : close + tag.name.length + 2
			continue
		}
		if (VOID_TAGS.has(tag.name)) continue
		const closes = IMPLICIT_CLOSE[tag.name]
		if (closes) {
			while (stack.length > 0 && closes.has(stack[stack.length - 1])) stack.pop()
		}
		stack.push(tag.name)
		if (stack.length > limit) return true
	}
	return false
}

function parseHtmlDocument(html: string): HTMLDocument | undefined {
	// Both gates precede the parse deliberately: deno-dom's cost on hostile
	// nesting is paid before it throws, so a check afterwards never runs.
	if (html.length > PARSE_MAX_HTML_CHARS) return undefined
	if (exceedsSourceNestingDepth(html, SOURCE_MAX_NESTING_DEPTH)) return undefined
	try {
		return new DOMParser().parseFromString(html, "text/html") ?? undefined
	} catch {
		// Pathological nesting overflows the parser's own WASM stack.
		return undefined
	}
}

/** Iterative depth probe over a parsed tree; recursion would overflow first. */
function exceedsDomDepth(root: Node, limit: number): boolean {
	const stack: Array<{ node: Node; depth: number }> = [{ node: root, depth: 0 }]
	while (stack.length > 0) {
		const top = stack.pop() as { node: Node; depth: number }
		if (top.depth > limit) return true
		for (const child of top.node.childNodes) {
			if (child.nodeType === Node.ELEMENT_NODE) {
				stack.push({ node: child, depth: top.depth + 1 })
			}
		}
	}
	return false
}

/** The element surface the walker needs, so a malformed node can be rejected. */
interface WalkElement {
	tagName: string
	childNodes: Iterable<Node>
	getAttribute(name: string): string | null
}

/**
 * Narrow a node to the element surface, or nothing.
 *
 * Reflected rather than cast: this runs on a tree built from attacker-controlled
 * markup by a WASM parser, and a node missing one of these is a shape neither
 * this module nor deno-dom's types anticipated.
 */
function asWalkElement(node: Node): WalkElement | undefined {
	if (node.nodeType !== Node.ELEMENT_NODE) return undefined
	const tagName = Reflect.get(node, "tagName")
	const getAttribute = Reflect.get(node, "getAttribute")
	const childNodes = Reflect.get(node, "childNodes")
	if (typeof tagName !== "string" || typeof getAttribute !== "function") return undefined
	if (childNodes === null || typeof childNodes !== "object") return undefined
	return {
		tagName,
		childNodes: childNodes as Iterable<Node>,
		getAttribute: (name) =>
			(getAttribute as (this: Node, value: string) => string | null).call(node, name),
	}
}

interface WalkContext {
	/** Inside `<pre>`, where whitespace is content and must not be collapsed. */
	inPre: boolean
	/** Nesting level of lists, for indenting nested bullets. */
	listDepth: number
	/** Base for resolving relative hrefs; absent leaves them as written. */
	pageUrl?: string
	depth: number
	/** Shared across the whole walk, so the ceiling is on total output. */
	budget: { used: number }
	/** Set on the `<body>` fallback, where page chrome is furniture. */
	dropChrome: boolean
}

/** Append within the shared output budget. Returns false once it is spent. */
function emit(out: string[], context: WalkContext, text: string): boolean {
	if (!text) return true
	const remaining = WALK_MAX_OUTPUT_CHARS - context.budget.used
	if (remaining <= 0) return false
	if (text.length >= remaining) {
		out.push(text.slice(0, remaining))
		context.budget.used = WALK_MAX_OUTPUT_CHARS
		return false
	}
	out.push(text)
	context.budget.used += text.length
	return true
}

/** Collapse a run of inline children to a single line, for wrapped constructs. */
function inlineOf(element: WalkElement, context: WalkContext): string {
	const parts: string[] = []
	for (const child of element.childNodes) walk(child, parts, context)
	return collapseMarkdown(parts.join("")).replace(/\n+/g, " ").trim()
}

/** Flatten a subtree without recursing, for use at the depth cap. */
function flattenText(node: Node, out: string[], context: WalkContext): void {
	let text = ""
	try {
		text = node.textContent ?? ""
	} catch {
		// deno-dom walks the subtree itself here and can overflow on hostile input.
		return
	}
	emit(out, context, context.inPre ? text : text.replace(/[ \t\r\n\f]+/g, " "))
}

/**
 * Render a node as Markdown.
 *
 * Markdown rather than bare lines because the structure is what a model needs to
 * read the page correctly: a heading that is indistinguishable from body copy
 * gets summarised as body copy, and a five-item list rendered as five lines gets
 * summarised as a paragraph. Links are kept and resolved because they are how a
 * model finds the next URL worth fetching — which the caller's provenance gate
 * then has to authorise.
 */
function walk(node: Node, out: string[], context: WalkContext): void {
	if (context.budget.used >= WALK_MAX_OUTPUT_CHARS) return

	if (node.nodeType === Node.TEXT_NODE) {
		const text = node.textContent ?? ""
		emit(out, context, context.inPre ? text : text.replace(/[ \t\r\n\f]+/g, " "))
		return
	}

	const element = asWalkElement(node)
	if (!element) return
	const tag = element.tagName.toLowerCase()
	if (WALKER_DROPPED_TAGS.has(tag)) return
	if (context.dropChrome && BODY_FALLBACK_CHROME.has(tag)) return

	// At the depth cap, emit the remaining text rather than another stack frame.
	if (context.depth >= WALK_MAX_DEPTH) {
		flattenText(node, out, context)
		return
	}
	const next: WalkContext = { ...context, depth: context.depth + 1 }

	if (tag === "br") {
		emit(out, context, "\n")
		return
	}
	if (tag === "hr") {
		emit(out, context, "\n\n---\n\n")
		return
	}
	if (tag === "img") {
		// Alt text only. A model shown a bare URL for an image it cannot see will
		// describe the image anyway, from the filename.
		const alt = (element.getAttribute("alt") ?? "").trim()
		if (alt) emit(out, context, `[image: ${alt}]`)
		return
	}
	if (tag === "pre") {
		emit(out, context, "\n\n```\n")
		for (const child of element.childNodes) walk(child, out, { ...next, inPre: true })
		emit(out, context, "\n```\n\n")
		return
	}
	if (tag === "code" && !context.inPre) {
		const code = inlineOf(element, { ...next, inPre: true })
		// A backtick inside becomes an apostrophe: emitting it would close the span
		// early and leave the rest of the line reading as prose.
		if (code) emit(out, context, `\`${code.replace(/`/g, "'")}\``)
		return
	}
	if (tag === "a") {
		const text = inlineOf(element, next)
		if (!text) return
		let href = (element.getAttribute("href") ?? "").trim()
		// An in-page anchor or a script URL is not somewhere a caller can fetch, so
		// the label is kept and the target dropped.
		if (!href || href.startsWith("#") || href.toLowerCase().startsWith("javascript:")) {
			emit(out, context, text)
			return
		}
		if (context.pageUrl) {
			try {
				href = new URL(href, context.pageUrl).href
			} catch {
				// An unresolvable href is preserved as written rather than dropped.
			}
		}
		emit(out, context, `[${text}](${href})`)
		return
	}
	if (tag === "strong" || tag === "b") {
		const text = inlineOf(element, next)
		if (text) emit(out, context, `**${text}**`)
		return
	}
	if (tag === "em" || tag === "i") {
		const text = inlineOf(element, next)
		if (text) emit(out, context, `_${text}_`)
		return
	}
	if (tag === "blockquote") {
		const parts: string[] = []
		for (const child of element.childNodes) walk(child, parts, next)
		const quoted = collapseMarkdown(parts.join(""))
			.split("\n")
			.map((line) => line ? `> ${line}` : ">")
			.join("\n")
		emit(out, context, `\n\n${quoted}\n\n`)
		return
	}

	const heading = /^h([1-6])$/.exec(tag)
	if (heading) {
		emit(out, context, `\n\n${"#".repeat(Number(heading[1]))} `)
		for (const child of element.childNodes) walk(child, out, next)
		emit(out, context, "\n\n")
		return
	}
	if (tag === "li") {
		emit(out, context, `\n${"  ".repeat(Math.max(0, context.listDepth - 1))}- `)
		for (const child of element.childNodes) walk(child, out, next)
		return
	}
	if (tag === "ul" || tag === "ol") {
		emit(out, context, "\n")
		for (const child of element.childNodes) {
			walk(child, out, { ...next, listDepth: context.listDepth + 1 })
		}
		emit(out, context, "\n")
		return
	}
	// A cell ends with a separator rather than a line break, so a row stays one
	// line. Without it adjacent cells concatenate — `<th>Col A</th><th>Col B</th>`
	// reads as `Col ACol B`, and a column of figures becomes a single number.
	if (tag === "td" || tag === "th") {
		for (const child of element.childNodes) walk(child, out, next)
		emit(out, context, " | ")
		return
	}
	if (tag === "tr") {
		emit(out, context, "\n")
		for (const child of element.childNodes) walk(child, out, next)
		return
	}
	if (BLOCK_TAGS.has(tag)) {
		emit(out, context, "\n\n")
		for (const child of element.childNodes) walk(child, out, next)
		emit(out, context, "\n\n")
		return
	}
	for (const child of element.childNodes) walk(child, out, next)
}

function nodeToMarkdown(root: Node, pageUrl?: string, dropChrome = false): string {
	const parts: string[] = []
	walk(root, parts, {
		inPre: false,
		listDepth: 0,
		pageUrl,
		depth: 0,
		budget: { used: 0 },
		dropChrome,
	})
	return collapseMarkdown(parts.join(""))
}

/** Trim, collapse and bound a title, or drop it when it carries nothing. */
function cleanTitle(raw: string): string | undefined {
	const text = raw.replace(/\s+/g, " ").trim()
	if (!text) return undefined
	return text.length > MAX_TITLE_CHARS ? text.slice(0, MAX_TITLE_CHARS).trimEnd() : text
}

/**
 * A title from the parsed document, preferring what a browser tab would show.
 *
 * `og:title` sits second because it is aimed at link previews and is often the
 * site's name where `<title>` is the article's.
 */
function titleFromDocument(document: HTMLDocument, fallbackHtml: string): string | undefined {
	const element = document.querySelector("title")?.textContent
	const fromElement = cleanTitle(element ?? "")
	if (fromElement) return fromElement
	const openGraph = document.querySelector('meta[property="og:title"]')?.getAttribute("content")
	const fromOpenGraph = cleanTitle(openGraph ?? "")
	if (fromOpenGraph) return fromOpenGraph
	return cleanTitle(titleFromHtml(fallbackHtml))
}

/**
 * Score the document and return its article, or nothing.
 *
 * Readability is handed a clone because `parse()` mutates the tree it is given —
 * it strips the nodes it decides are not content — and the semantic-tag paths
 * below need the original document intact when scoring declines.
 */
function scoreArticle(
	document: HTMLDocument,
): { title?: string; contentHtml: string; textContent: string } | undefined {
	const cloned = document.cloneNode(true)
	if (!(cloned instanceof Object) || !("querySelector" in cloned)) return undefined
	const reader = new Readability(
		cloned as unknown as ConstructorParameters<typeof Readability>[0],
		{ charThreshold: MIN_READABILITY_TEXT_CHARS, keepClasses: false },
	)
	const article = reader.parse()
	if (!article?.content || !article.textContent) return undefined
	const textContent = article.textContent.trim()
	if (textContent.length < MIN_READABILITY_TEXT_CHARS) return undefined
	return {
		title: cleanTitle(article.title ?? ""),
		contentHtml: String(article.content),
		textContent,
	}
}

/**
 * Re-parse Readability's output fragment so the walker sees a real tree.
 *
 * Readability returns HTML rather than nodes, so this round trip is the seam
 * between the two libraries. It goes through the same gated parser, because that
 * fragment is still derived from attacker-controlled markup.
 */
function fragmentBody(html: string): Element | undefined {
	const document = parseHtmlDocument(`<!DOCTYPE html><html><body>${html}</body></html>`)
	return document?.querySelector("body") ?? undefined
}

/**
 * Inject a `<base>` so the walker can resolve relative hrefs.
 *
 * Done on the document rather than passed down only as a string because
 * Readability itself rewrites some URLs during scoring, and it reads the base
 * from the document.
 */
function applyBaseUrl(document: HTMLDocument, pageUrl: string): void {
	try {
		const head = document.querySelector("head")
		if (!head) return
		const base = document.createElement("base")
		base.setAttribute("href", pageUrl)
		head.insertBefore(base, head.firstChild)
	} catch {
		// Optional: a malformed document simply keeps its relative hrefs.
	}
}

/**
 * Extract readable Markdown from HTML.
 *
 * Four strategies, tried in order, each falling through when it produces too
 * little to be the page's content: scoring, then `<article>`, then `<main>`,
 * then a de-chromed `<body>`. The ladder matters because the strategies fail on
 * different pages — scoring is defeated by a page with no prose density, the
 * semantic tags by a page that does not use them — and a page that defeats all
 * four still returns its text rather than an error.
 *
 * `pageUrl` is used only to resolve relative links. Passing it does not permit
 * any network access; nothing in this module performs I/O.
 *
 * Never throws, for any input.
 */
export function htmlToReadableMarkdown(
	html: string,
	maxChars: number,
	pageUrl?: string,
): ReadablePage {
	if (typeof html !== "string" || html.length === 0) {
		return { text: "", truncated: false, method: "body_fallback" }
	}
	const raw = html.replace(/\r\n?/g, "\n")
	try {
		return extract(raw, maxChars, pageUrl)
	} catch {
		// Exported, so a direct caller would otherwise see a library's raw throw.
		return finish(titleFromHtml(raw), stripTagsLite(raw), maxChars, "body_fallback")
	}
}

/** Bound the text and assemble the result, the one place `truncated` is set. */
function finish(
	title: string | undefined,
	body: string,
	maxChars: number,
	method: ExtractMethod,
): ReadablePage {
	const bounded = boundText(collapseMarkdown(body), maxChars)
	return {
		...(title ? { title } : {}),
		text: bounded.text,
		truncated: bounded.truncated,
		method,
	}
}

function extract(raw: string, maxChars: number, pageUrl?: string): ReadablePage {
	const document = parseHtmlDocument(raw)
	if (!document) {
		// No tree: either past the size ceiling or nested past what the parser
		// survives. The linear stripper is all that is affordable.
		return finish(cleanTitle(titleFromHtml(raw)), stripTagsLite(raw), maxChars, "body_fallback")
	}
	if (pageUrl) applyBaseUrl(document, pageUrl)
	const title = titleFromDocument(document, raw)

	// Both gates must hold. Size alone would admit a document that is small and
	// 400 levels deep, which costs seconds in scoring rather than milliseconds.
	const affordable = raw.length <= READABILITY_MAX_HTML_CHARS &&
		!exceedsDomDepth(document, READABILITY_MAX_DOM_DEPTH)
	if (affordable) {
		try {
			const article = scoreArticle(document)
			if (article) {
				const root = fragmentBody(article.contentHtml)
				const body = root
					? nodeToMarkdown(root, pageUrl)
					: collapseMarkdown(article.textContent)
				if (body.length >= MIN_READABILITY_MARKDOWN_CHARS) {
					return finish(article.title ?? title, body, maxChars, "readability")
				}
			}
		} catch {
			// Scoring is third-party code over hostile input; fall through.
		}
	}

	for (const [selector, method] of [["article", "article_tag"], ["main", "main_tag"]] as const) {
		const element = document.querySelector(selector)
		if (!element) continue
		const body = nodeToMarkdown(element, pageUrl)
		if (body.length >= MIN_SEMANTIC_MARKDOWN_CHARS) return finish(title, body, maxChars, method)
	}

	const body = document.querySelector("body")
	if (body) {
		// Chrome is skipped during the walk rather than removed from the tree first:
		// see `BODY_FALLBACK_CHROME`. Without a density signal there is nothing to
		// distinguish a nav list from a list inside the article, so tag names are all
		// this path has to go on.
		return finish(title, nodeToMarkdown(body, pageUrl, true), maxChars, "body_fallback")
	}
	return finish(title, stripTagsLite(raw), maxChars, "body_fallback")
}
