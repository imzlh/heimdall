/**
 * Parse a Bing results page into the blocks it actually contains.
 *
 * Split out of `search-provider.ts`, and parsing with a real DOM rather than the
 * index scanners that module still uses for its own snippets. Two reasons, in
 * order of importance:
 *
 * 1. **A results page is many kinds of block, not one.** Organic results,
 *    news, related searches and answer panels each have their own shape, and each
 *    one written as a hand-rolled scanner is another `findTagOpen` +
 *    `hasClassToken` pair to keep honest. A CSS selector says the same thing in a
 *    line, and a reader can check it against what a browser shows.
 * 2. **deno-dom is already a dependency.** The original argument against it was
 *    that a single fixed selector did not justify the weight. Page extraction now
 *    depends on it regardless, so that argument no longer holds.
 *
 * What has not changed is that this is scraping. Every selector here is Bing's
 * current markup and nothing more: not a documented interface, and subject to
 * change without notice. The failure mode is chosen deliberately — a block this
 * parser does not recognise is skipped, never guessed at, so an unfamiliar page
 * yields fewer rows rather than confabulated ones. Nothing here throws.
 *
 * ## What this exit actually receives
 *
 * Measured across five query shapes (weather, a factual question, a news query,
 * documentation, arithmetic), the only top-level blocks served were `b_algo`,
 * `b_pag` and `b_msg`. No news carousel, no related searches, no answer panel;
 * the sidebar container `#b_context` was empty every time, the news vertical
 * returned navigation chrome and no articles, and `&format=rss` was ignored. A
 * full browser header set — `sec-ch-ua`, `sec-fetch-*`, referer — changed
 * nothing, so this is what the address is served rather than a defect in the
 * request.
 *
 * The dispatch below therefore handles blocks that this address is not being
 * served: {@linkcode parseSerp} routes on each block's own classes and ignores
 * what it does not know, so a block that starts arriving needs a parser and a
 * case rather than a rewrite. The news and deep-link parsers were written against
 * markup captured from a session that did receive them; related searches and
 * answer panels are deliberately still absent, because a selector guessed from
 * memory would look like support and silently return nothing.
 */

import { DOMParser, type Element } from "@b-fuze/deno-dom"

/**
 * Ceiling on the markup parsed.
 *
 * A results page measures around 100 KB; a megabyte is slack for an unusual one
 * and a hard stop for a hostile response. Size alone is not sufficient — see
 * {@linkcode MAX_SERP_NESTING_DEPTH}, which is what actually bounds the parse.
 */
const MAX_SERP_CHARS = 1024 * 1024

/**
 * Ceiling on source nesting depth, checked BEFORE the parser runs.
 *
 * deno-dom's parse is quadratic in nesting depth and pays that cost before
 * giving up, so a deeply nested page cannot be bounded by size alone: measured
 * here, `"<div>".repeat(1_000_000)` cut to `MAX_SERP_CHARS` still took **298
 * seconds** and ended in a `RangeError` — the work spent and then thrown away. No
 * check after the parse can help, because there is no document to check.
 *
 * 512 is far above any real results page — Bing's own markup nests a few tens of
 * levels — and far below where the curve turns. Over the limit the page is
 * abandoned, which reports as "no results": the honest outcome for markup this
 * parser cannot read.
 */
const MAX_SERP_NESTING_DEPTH = 512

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
 * Without this the probe reads `if (a < b)` inside a `<script>` as an open tag,
 * and a results page carries a great deal of inline JavaScript — so a real page
 * would look thousands of levels deep and be refused.
 */
const RAWTEXT_TAGS = new Set(["script", "style", "textarea", "title"])

/**
 * HTML5 implicit end tags, for the depth probe only.
 *
 * A new `<li>` closes an open one, so a list of 500 unclosed `<li>` is depth 1
 * rather than depth 500. Without this the probe would reject the ordinary sloppy
 * markup that Bing actually serves.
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
}

/** Cap on a title, which is page-controlled text. */
const MAX_TITLE_CHARS = 300

/** Cap on a snippet, the largest per-row field. */
const MAX_SNIPPET_CHARS = 1_000

/** Cap on a source label or a relative-time string. */
const MAX_LABEL_CHARS = 120

/** Rows of each kind kept, so one page cannot flood a model's context. */
const MAX_ROWS_PER_KIND = 50

/** Deep links kept per result. A block with more than this is a site map. */
const MAX_DEEP_LINKS = 8

/** The class Bing puts on an organic result's list item. */
const CLASS_ORGANIC = "b_algo"

/**
 * Marks an organic result that also carries a deep-link list.
 *
 * A *second* class alongside `b_algo`, not a block kind of its own — which is
 * why dispatch tests every class rather than the first one. Reading only the
 * first token routes this to the plain organic parser and drops the deep links
 * without any sign that a block was skipped.
 */
const CLASS_DEEPLINKS = "b_vtl_deeplinks"

/** Wraps the magazine/news carousel. */
const CLASS_MAGAZINE = "b_topborder"

/**
 * Blocks that are page furniture, matched so they are skipped knowingly.
 *
 * Distinguishing "recognised and not wanted" from "unrecognised" is what keeps
 * the diagnostics in {@linkcode SerpBlocks.unknownClasses} meaningful: without
 * this, pagination would show up as an unhandled block on every single page and
 * the field would be noise.
 */
const CLASSES_IGNORED = new Set([
	// Pagination.
	"b_pag",
	// "Some results are removed in response to a notice of local law requirement."
	"b_msg",
	// Spacers and script carriers.
	"b_ad",
	"b_footer",
])

/** A link Bing offers into a subsection of the same result's site. */
export interface DeepLink {
	title: string
	url: string
	snippet?: string
}

/** An organic result. */
export interface OrganicResult {
	title: string
	url: string
	snippet: string
	/**
	 * The site label Bing renders above the title, when present.
	 *
	 * Kept separate from the snippet because it is Bing's own attribution rather
	 * than the page's words, and a model told which site said something can weigh
	 * it. Read from `cite` rather than `.tptxt`: the latter concatenates the
	 * display host onto the URL with no separator, which reads as one broken token.
	 */
	site?: string
	/**
	 * Publication date, when Bing prefixed the snippet with one.
	 *
	 * Extracted rather than left in place because a date inside prose is a date a
	 * model may or may not notice, and one it does not notice it substitutes from
	 * training. Bing writes it as `Jul 24, 2026 · …` or `2 days ago · …`, which is
	 * the only reason this can be recovered at all — there is no date attribute on
	 * the markup.
	 */
	date?: string
	/** Subsection links, when the block carried a `b_deep` list. */
	deepLinks?: DeepLink[]
}

/** A news article from the magazine carousel. */
export interface NewsResult {
	title: string
	url: string
	snippet: string
	/** Publisher name, from the card's `cite`. */
	source?: string
	/**
	 * Relative age as Bing wrote it — `10 小时`, `2 days`.
	 *
	 * Deliberately not converted to an absolute timestamp. The card carries no
	 * origin instant, so any absolute date would be computed from the moment of
	 * scraping and would then be reported to a reader as though the publisher had
	 * stated it.
	 */
	age?: string
}

/** Everything a results page yielded. */
export interface SerpBlocks {
	results: OrganicResult[]
	news: NewsResult[]
	/** Query suggestions Bing offered, as plain phrases. */
	related: string[]
	/** An answer panel's text, when the page carried one. */
	answer?: string
	/**
	 * Classes seen on a top-level block that nothing here handles.
	 *
	 * The point of surfacing this is that scraped selectors rot silently. A caller
	 * that logs this learns which block appeared before anyone notices results
	 * going missing, which is the difference between a diagnosis and a bug report
	 * that says "search got worse".
	 */
	unknownClasses: string[]
}

/** Collapse whitespace, trim, and bound. Returns undefined for nothing usable. */
function text(value: string | null | undefined, max: number): string | undefined {
	const out = (value ?? "").replace(/\s+/g, " ").trim()
	if (!out) return undefined
	return out.length > max ? out.slice(0, max).trimEnd() : out
}

/**
 * Bing's own date prefix on a snippet.
 *
 * Two shapes, both anchored to the start and both terminated by the `·` Bing
 * uses as a separator: an absolute date (`Jul 24, 2026`) and a relative one
 * (`2 days ago`, `1 hour ago`). Requiring the separator is what keeps this from
 * eating the first clause of a snippet that merely opens with a number.
 */
const SNIPPET_DATE = new RegExp(
	"^(" +
		"[A-Z][a-z]{2}\\s+\\d{1,2},\\s+\\d{4}" +
		"|\\d{4}年\\d{1,2}月\\d{1,2}日" +
		"|\\d+\\s+(?:seconds?|minutes?|hours?|days?|weeks?|months?|years?)\\s+ago" +
		"|\\d+\\s*(?:秒|分钟|小时|天|周|个月|年)前" +
		")\\s*[·•]\\s*",
)

/** Split a leading date off a snippet, so each is its own field. */
function splitDate(snippet: string): { date?: string; rest: string } {
	const match = SNIPPET_DATE.exec(snippet)
	if (!match) return { rest: snippet }
	return { date: match[1], rest: snippet.slice(match[0].length).trim() }
}

/**
 * Read one organic result, or nothing when the block cannot be understood.
 *
 * The link is taken from inside the `<h2>` rather than as the block's first
 * anchor. A result block also carries a breadcrumb link to the same site above
 * the heading, and taking the first anchor picks that one instead — a real URL
 * that is not the result, paired with a title that is only the site's name.
 */
function parseOrganic(block: Element, gate: UrlGate): OrganicResult | undefined {
	const link = block.querySelector("h2 a[href]")
	if (!link) return undefined
	const href = gate(link.getAttribute("href"))
	if (!href) return undefined
	const title = text(link.textContent, MAX_TITLE_CHARS)
	// A row with no readable label is noise: the scraped backend has no other field
	// that identifies the page to a reader.
	if (!title) return undefined

	const raw = text(block.querySelector(".b_caption p")?.textContent, MAX_SNIPPET_CHARS) ??
		text(block.querySelector("p")?.textContent, MAX_SNIPPET_CHARS) ?? ""
	const { date, rest } = splitDate(raw)
	const site = text(block.querySelector("cite")?.textContent, MAX_TITLE_CHARS)
	return {
		title,
		url: href,
		snippet: rest,
		...(site ? { site } : {}),
		...(date ? { date } : {}),
	}
}

/**
 * Read the deep-link list a `b_vtl_deeplinks` result carries.
 *
 * Each entry is a link into a subsection of the same site, with its own short
 * description. Rows whose URL the gate refuses are dropped individually: one bad
 * deep link is not a reason to discard the result it hangs off.
 */
function parseDeepLinks(block: Element, gate: UrlGate): DeepLink[] {
	const out: DeepLink[] = []
	for (const item of block.querySelectorAll(".b_deep > li")) {
		if (out.length >= MAX_DEEP_LINKS) break
		const link = item.querySelector(".deeplink_title a[href]") ?? item.querySelector("a[href]")
		if (!link) continue
		const url = gate(link.getAttribute("href"))
		const title = text(link.textContent, MAX_TITLE_CHARS)
		if (!url || !title) continue
		const snippet = text(item.querySelector("p")?.textContent, MAX_SNIPPET_CHARS)
		out.push({ title, url, ...(snippet ? { snippet } : {}) })
	}
	return out
}

/**
 * Read one card from the magazine/news carousel.
 *
 * The title comes from the link's `titletext` attribute rather than from
 * `.nscjk_card_title`, whose text is interleaved with `<strong>` tags marking the
 * matched query terms — reading it yields the right characters but only after
 * flattening emphasis that means something to Bing and nothing to a reader.
 * `titletext` is the same string, already clean.
 *
 * The publisher's own `url` attribute is preferred over `href` because `href` is
 * occasionally Bing's redirector while `url` holds the destination; both pass the
 * same gate.
 */
function parseNewsCard(card: Element, gate: UrlGate): NewsResult | undefined {
	const link = card.querySelector("a.nscjk_card_link") ?? card.querySelector("a[href]")
	if (!link) return undefined
	const url = gate(link.getAttribute("url")) ?? gate(link.getAttribute("href"))
	if (!url) return undefined
	const title = text(link.getAttribute("titletext"), MAX_TITLE_CHARS) ??
		text(card.querySelector(".nscjk_card_title")?.textContent, MAX_TITLE_CHARS)
	if (!title) return undefined

	const snippet = text(card.querySelector(".nscjk_card_snippet")?.textContent, MAX_SNIPPET_CHARS)
	const source = text(card.querySelector("cite .na_footer_name")?.textContent, MAX_LABEL_CHARS)
	// Bing writes this as a separator plus an interval, arriving in the markup as
	// `&nbsp;· 10 小时`. The leading separator is Bing's punctuation rather than part
	// of the age, so it is stripped — non-breaking space included, which `\s`
	// already covers in JavaScript.
	const age = text(
		card.querySelector("cite .b_secondaryText")?.textContent?.replace(/^[\s ·•]+/, ""),
		MAX_LABEL_CHARS,
	)
	return {
		title,
		url,
		snippet: snippet ?? "",
		...(source ? { source } : {}),
		...(age ? { age } : {}),
	}
}

/**
 * Turns a scraped `href` into a URL a caller may act on, or nothing.
 *
 * Injected rather than implemented here so this module holds no policy: the
 * caller already gates API rows on scheme, embedded credentials, host class and
 * length, and a scraped row has to clear exactly the same bar. Passing the gate
 * in is what makes that impossible to forget — there is no code path through
 * this file that produces a URL the caller did not approve.
 */
export type UrlGate = (href: string | null | undefined) => string | undefined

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
 * One left-to-right pass; each tag pushes at most once and total pops are bounded
 * by total pushes, so this is O(chars) — milliseconds on the same input that
 * costs the parser minutes.
 */
function exceedsNestingDepth(html: string, limit: number): boolean {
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

/**
 * Every class on a block.
 *
 * Membership rather than the first token, because `b_vtl_deeplinks` arrives as a
 * second class on `b_algo`: first-token dispatch sends it to the plain organic
 * parser and the deep links vanish with nothing recorded.
 */
function classesOf(block: Element): string[] {
	return (block.getAttribute("class") ?? "").split(/\s+/).filter(Boolean)
}

/**
 * Parse a results page.
 *
 * Never throws, for any input, including markup that is not a results page at
 * all. An unparseable or unfamiliar page yields empty lists, which the caller
 * reports as "no results" — honest silence rather than rows invented from page
 * furniture.
 */
export function parseSerp(html: string, gate: UrlGate): SerpBlocks {
	const empty: SerpBlocks = { results: [], news: [], related: [], unknownClasses: [] }
	if (typeof html !== "string" || html.length === 0) return empty
	try {
		const source = html.length > MAX_SERP_CHARS ? html.slice(0, MAX_SERP_CHARS) : html
		// Before the parse, never after: deno-dom spends the quadratic cost and then
		// throws, so a document that defeats it never exists to be inspected.
		if (exceedsNestingDepth(source, MAX_SERP_NESTING_DEPTH)) return empty
		const doc = new DOMParser().parseFromString(source, "text/html")
		if (!doc) return empty

		const out: SerpBlocks = { results: [], news: [], related: [], unknownClasses: [] }
		const unknown = new Set<string>()

		// Preferred scope is the results column, because a block outside it is
		// sidebar furniture rather than something the page ranked. A page without the
		// container falls back to every list item in the document: real pages always
		// carry `#b_results`, so reaching the fallback means the markup is a variant
		// or a fragment, and parsing it permissively beats returning nothing.
		const container = doc.querySelector("#b_results")
		const blocks = container
			? Array.from(container.children).filter((node) => node.tagName === "LI")
			: Array.from(doc.querySelectorAll("li"))
		for (const node of blocks) {
			const classes = classesOf(node)
			if (classes.length === 0) continue

			if (classes.includes(CLASS_ORGANIC)) {
				if (out.results.length >= MAX_ROWS_PER_KIND) continue
				const parsed = parseOrganic(node, gate)
				if (!parsed) continue
				// Deep links hang off an organic result rather than standing alone, so
				// they are attached to the row they belong to instead of becoming a
				// block of their own that a reader cannot tie back to anything.
				if (classes.includes(CLASS_DEEPLINKS)) {
					const deepLinks = parseDeepLinks(node, gate)
					if (deepLinks.length > 0) parsed.deepLinks = deepLinks
				}
				out.results.push(parsed)
				continue
			}

			if (classes.includes(CLASS_MAGAZINE)) {
				// The carousel nests its cards several levels down, so they are selected
				// by their own class rather than by walking the wrapper chain — which
				// changes far more often than the card does.
				for (const card of node.querySelectorAll(".na_card_wrp")) {
					if (out.news.length >= MAX_ROWS_PER_KIND) break
					const parsed = parseNewsCard(card, gate)
					if (parsed) out.news.push(parsed)
				}
				// A wrapper that carried no card is worth reporting: the class was
				// recognised and yielded nothing, which is how a rotted selector looks.
				if (out.news.length === 0) unknown.add(CLASS_MAGAZINE)
				continue
			}

			if (classes.some((cls) => CLASSES_IGNORED.has(cls))) continue
			// Recognised as something, but nothing here reads it. Recorded so the
			// block can be implemented against a real sample rather than a guess.
			unknown.add(classes[0])
		}

		out.unknownClasses = [...unknown]
		return out
	} catch {
		// Nothing above is expected to throw. If it does, an empty page is the same
		// degradation as unfamiliar markup and it keeps the reply alive.
		return empty
	}
}
