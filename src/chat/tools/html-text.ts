/**
 * Turn a fetched web page into bounded plain text for a model to read.
 *
 * Two decisions here look like complexity worth removing, and are not:
 *
 * 1. Everything is an index-walking scanner rather than a regex. The input is
 *    attacker-controlled and arbitrarily large, and the shapes that matter —
 *    nested elements, a raw-text `<script>` whose body contains `</`, an
 *    unterminated tag at EOF — are exactly the ones a regex either cannot
 *    express or expresses with nesting that backtracks. A page of 5 MB of
 *    `<div><div><div>…` has to finish, so every pass advances a cursor forward
 *    and never re-scans.
 *
 * 2. Charset handling is not "just decode UTF-8". Chinese sites still serve
 *    GB18030/GBK and Japanese ones Shift_JIS. Decoding those as UTF-8 yields
 *    replacement characters, and the model then reasons about mojibake as
 *    though it were content — confidently, and with no signal to the reader
 *    that the page said something else. Deno's TextDecoder speaks those labels
 *    natively, so honouring the declaration costs nothing.
 *
 * Nothing here does I/O and nothing here throws. Malformed markup, invalid
 * entities, lone surrogates and non-text bytes all degrade to best-effort text,
 * because the alternative is a tool call that fails on a page a browser renders.
 */

/**
 * Ceiling on the markup this module will look at. A page past this point is cut
 * before scanning, so a hostile response cannot turn a single tool call into
 * unbounded CPU and memory regardless of what the byte reader allowed through.
 */
const MAX_HTML_INPUT_CHARS = 8 * 1024 * 1024

/**
 * Prefix examined when the server declared no charset. The encoding
 * declaration is required to appear early in the document, so reading further
 * would only widen the window for a `charset=` inside ordinary prose to be
 * mistaken for one.
 */
const META_CHARSET_SNIFF_BYTES = 2048

/**
 * Longest string accepted as an encoding label. Real labels are short; a longer
 * one is a malformed header, and passing it to TextDecoder only to catch the
 * throw wastes the exception.
 */
const MAX_CHARSET_LABEL_CHARS = 64

/** Cap on a captured `<title>`, which is untrusted and can be arbitrarily long. */
const MAX_TITLE_CHARS = 300

/**
 * Inner length a `<main>`/`<article>` must reach before it is trusted as the
 * page's content. Many templates emit an empty `<main>` and fill it client
 * side; preferring that over `<body>` returns a blank page for a document that
 * plainly has text in it.
 */
const MAIN_CONTENT_MIN_CHARS = 200

/**
 * How far back from the limit a word boundary is looked for when truncating.
 * Cutting mid-word hands the model a fragment it may treat as a real token, so
 * a short retreat is worth the characters it costs; retreating further would
 * start discarding a meaningful amount of the page.
 */
const TRUNCATION_BOUNDARY_LOOKBACK = 200

/**
 * Elements removed together with everything inside them.
 *
 * `script`/`style`/`noscript` are the obvious ones — their bodies are code, and
 * a model shown minified JavaScript will summarise the JavaScript. The rest are
 * either non-prose (`svg`, `math`, `object`, `iframe`, `template`) or page
 * chrome (`nav`, `footer`, `form`, `button`, `select`) that repeats on every URL
 * and crowds out the article the caller asked for. `head` goes because its
 * `<meta>` content is machine data; the title is captured before this runs.
 *
 * `embed` is deliberately absent: it is void, so it has no content to remove and
 * hunting for a `</embed>` that can never exist would swallow the rest of the
 * document. Ordinary tag stripping erases it.
 */
const DROPPED_ELEMENTS = new Set([
	"script",
	"style",
	"noscript",
	"template",
	"svg",
	"math",
	"iframe",
	"object",
	"head",
	"nav",
	"footer",
	"form",
	"button",
	"select",
])

/**
 * Elements whose content is not markup, so the first literal closing tag ends
 * them and no depth counting applies. This is what browsers do, and it is why a
 * `</div>` inside a JavaScript string cannot terminate the script early — or,
 * read the other way, why `document.write("</scr" + "ipt>")` does.
 */
const RAW_TEXT_ELEMENTS = new Set(["script", "style", "noscript"])

/** Containers tried, in order, as the page's main content before `<body>`. */
const MAIN_CONTENT_ELEMENTS = ["main", "article"] as const

/**
 * Elements that begin and end a line of text. Without these the whole page
 * collapses into one paragraph and the model loses every cue about which words
 * belong together — headings merge into body copy and adjacent table cells run
 * into single nonsense words.
 */
const BLOCK_ELEMENTS = new Set([
	"br",
	"p",
	"div",
	"li",
	"tr",
	"h1",
	"h2",
	"h3",
	"h4",
	"h5",
	"h6",
	"section",
	"blockquote",
	"pre",
	"hr",
	"dt",
	"dd",
	"td",
	"th",
	"figcaption",
])

/**
 * Named entities that actually occur in prose, rather than the full HTML5 table.
 *
 * `nbsp` maps to an ordinary space on purpose. Left as U+00A0 it survives
 * whitespace collapsing as a visible character, so runs of them stay in the
 * text and inflate the token count for something a reader sees as one space.
 *
 * `shy` maps to nothing: a soft hyphen is invisible where it is not used, so
 * keeping it splits a word the reader sees as whole. The zero-width joiners keep
 * their real code points, because in Indic and Arabic script they change what
 * the word is rather than merely how it is broken.
 */
const NAMED_ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
	// The fixed-width spaces map to an ordinary one for the same reason `nbsp`
	// does. Search result pages use them as separators around dates and bylines,
	// so leaving them undecoded puts a literal `&ensp;` in front of the model as
	// though it were part of the sentence.
	ensp: " ",
	emsp: " ",
	thinsp: " ",
	ndash: "–",
	mdash: "—",
	hellip: "…",
	lsquo: "\u2018",
	rsquo: "\u2019",
	ldquo: "\u201C",
	rdquo: "\u201D",
	laquo: "«",
	raquo: "»",
	copy: "©",
	reg: "®",
	trade: "™",
	middot: "·",
	bull: "•",
	deg: "°",
	times: "×",
	divide: "÷",
	euro: "€",
	pound: "£",
	yen: "¥",
	sect: "§",
	para: "¶",
	dagger: "†",
	permil: "‰",
	larr: "←",
	rarr: "→",
	harr: "↔",
	shy: "",
	zwj: "\u200D",
	zwnj: "\u200C",
}

/**
 * Windows-1252 characters for the C1 range, indexed from 0x80.
 *
 * A numeric reference in this range is invalid, but Windows authoring tools emit
 * it constantly and every browser resolves it this way. Taking the references at
 * face value would leave control characters that the final strip deletes, which
 * silently removes em dashes and curly quotes from the middle of prose.
 */
const C1_REPLACEMENTS =
	"\u20AC\u0081\u201A\u0192\u201E\u2026\u2020\u2021\u02C6\u2030\u0160\u2039\u0152\u008D" +
	"\u017D\u008F\u0090\u2018\u2019\u201C\u201D\u2022\u2013\u2014\u02DC\u2122\u0161\u203A" +
	"\u0153\u009D\u017E\u0178"

/**
 * Cap on how far an unterminated OSC escape sequence may reach.
 *
 * `ESC ]` runs until a BEL or a string terminator, so without a bound a single
 * stray one in prose would delete the remainder of the page. A real sequence
 * (a window title, a hyperlink) is far shorter than this.
 */
const MAX_OSC_SEQUENCE_CHARS = 256

/**
 * A character reference. The numeric forms are length-capped because anything
 * longer cannot denote a valid code point, and the named form is capped at the
 * longest key above, so no branch scans far on a page full of bare `&`.
 */
const ENTITY_PATTERN = /&(#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-zA-Z]{2,8});/g

/**
 * An encoding declaration inside a `<meta>` tag.
 *
 * One pattern covers both spellings on purpose. In `<meta charset=gbk>` and in
 * `<meta http-equiv="content-type" content="text/html; charset=gbk">` alike, the
 * label follows a literal `charset=` within the same tag, so matching that is
 * enough and a second pattern would only be a second thing to keep in step.
 */
const META_CHARSET_DECLARATION = /<meta\b[^>]{0,512}?\bcharset\s*=\s*["']?([a-zA-Z0-9_:.\-]{1,64})/i

/** A `charset` parameter on a `content-type` header value. */
const HEADER_CHARSET_PARAMETER = /;\s*charset\s*=\s*("[^"]{0,64}"|'[^']{0,64}'|[^;\s]{1,64})/i

export interface ExtractedPage {
	/** Document title, trimmed and bounded; undefined when absent or empty. */
	title?: string
	/** Readable text, newline-separated blocks, whitespace collapsed. */
	text: string
	/** True when `text` was cut at the limit, so a caller can say so. */
	truncated: boolean
}

/** Byte-order marks, longest first so UTF-8 is not shadowed by a prefix match. */
const BYTE_ORDER_MARKS: ReadonlyArray<{ bytes: readonly number[]; label: string }> = [
	{ bytes: [0xEF, 0xBB, 0xBF], label: "utf-8" },
	{ bytes: [0xFF, 0xFE], label: "utf-16le" },
	{ bytes: [0xFE, 0xFF], label: "utf-16be" },
]

function bomLabel(bytes: Uint8Array): string | undefined {
	for (const mark of BYTE_ORDER_MARKS) {
		if (bytes.length < mark.bytes.length) continue
		if (mark.bytes.every((byte, index) => bytes[index] === byte)) return mark.label
	}
	return undefined
}

/**
 * Build a decoder for a declared label, or undefined when the label is unusable.
 *
 * TextDecoder throws on an unknown label, and a server free-typing its charset
 * is common enough that letting that throw would fail the tool call on pages a
 * browser reads without complaint.
 */
function decoderFor(label: string | undefined): TextDecoder | undefined {
	if (!label) return undefined
	const cleaned = label.trim().replace(/^["']|["']$/g, "").trim()
	if (!cleaned || cleaned.length > MAX_CHARSET_LABEL_CHARS) return undefined
	try {
		return new TextDecoder(cleaned)
	} catch {
		return undefined
	}
}

function headerCharset(contentType: string | null): string | undefined {
	if (!contentType) return undefined
	return HEADER_CHARSET_PARAMETER.exec(contentType)?.[1]
}

/**
 * Read an encoding declaration out of the head of the document.
 *
 * The prefix is decoded as windows-1252 rather than UTF-8 because every byte
 * maps to some character there. A UTF-8 decode of a GBK page can turn the bytes
 * around the declaration into replacement characters and lose the very
 * attribute this is looking for.
 */
function sniffMetaCharset(bytes: Uint8Array): string | undefined {
	const prefix = bytes.subarray(0, META_CHARSET_SNIFF_BYTES)
	let head: string
	try {
		head = new TextDecoder("windows-1252").decode(prefix)
	} catch {
		head = new TextDecoder().decode(prefix)
	}
	return META_CHARSET_DECLARATION.exec(head)?.[1]
}

export function decodeTextResponse(bytes: Uint8Array, contentType: string | null): string {
	if (!bytes || bytes.length === 0) return ""
	// A BOM outranks every declaration. It is in the bytes the author actually
	// saved, whereas a header charset is typically a server-wide default that
	// nobody revisited, so when the two disagree the header is the one that is
	// wrong. TextDecoder strips the mark itself.
	const bom = bomLabel(bytes)
	const decoder = (bom !== undefined ? decoderFor(bom) : undefined) ??
		decoderFor(headerCharset(contentType)) ??
		decoderFor(sniffMetaCharset(bytes)) ??
		new TextDecoder()
	try {
		return decoder.decode(bytes)
	} catch {
		// Non-fatal decoders do not throw, but a caller must never lose a page to
		// a decoder that surprises us.
		return ""
	}
}

function isAsciiLetter(code: number): boolean {
	return (code >= 0x41 && code <= 0x5A) || (code >= 0x61 && code <= 0x7A)
}

/** Characters that may continue a tag name, so `<p>` is not read out of `<pre>`. */
function isTagNameChar(code: number): boolean {
	return isAsciiLetter(code) || (code >= 0x30 && code <= 0x39) ||
		code === 0x2D || code === 0x5F || code === 0x3A
}

function asciiLower(code: number): number {
	return code >= 0x41 && code <= 0x5A ? code + 0x20 : code
}

/**
 * Find the end of a tag, honouring quoted attribute values.
 *
 * A quote only opens a value when it follows `=`. Treating every quote as a
 * delimiter means `<a title=Bob's shop>` starts a string that runs to the next
 * apostrophe on the page, deleting the paragraphs in between.
 *
 * Returns the index one past `>`, or the end of input for a tag that never
 * closes, so a truncated document terminates instead of looping.
 */
function scanTagEnd(source: string, from: number): number {
	let quote = 0
	let afterEquals = false
	for (let i = from; i < source.length; i++) {
		const code = source.charCodeAt(i)
		if (quote !== 0) {
			if (code === quote) quote = 0
			continue
		}
		if (code === 0x3E) return i + 1
		if (code === 0x3D) {
			afterEquals = true
			continue
		}
		if (code === 0x22 || code === 0x27) {
			if (afterEquals) {
				quote = code
				afterEquals = false
			}
			continue
		}
		// Whitespace between `=` and the quote is legal, so it must not clear the flag.
		if (code !== 0x20 && code !== 0x09 && code !== 0x0A && code !== 0x0D && code !== 0x0C) {
			afterEquals = false
		}
	}
	return source.length
}

interface TagHead {
	name: string
	closing: boolean
	/** Index of the first character after the name, where attributes begin. */
	nameEnd: number
}

interface Tag extends TagHead {
	selfClosing: boolean
	/** Index one past the tag's `>`, or the end of input when it never closes. */
	end: number
}

/**
 * Read a tag's name without looking for its `>`.
 *
 * The split from `readTag` is what keeps the whole module linear. Finding the end
 * of a tag can cost the rest of the document — an unterminated quoted attribute
 * has no end — so a caller that only wants to know "is this one of the elements I
 * care about?" must be able to ask without paying that. A page of `<a href="`
 * repeated a few hundred thousand times is otherwise quadratic, and that is a
 * plausible shape for a broken template, not just for an attack.
 *
 * The name must begin with a letter. That single rule is what lets `a < b`
 * survive as arithmetic instead of being eaten as markup, which is the common
 * case in the technical pages this tool is pointed at.
 *
 * Name scanning is safe to do at every `<` because a name run stops at the first
 * character that cannot continue one, and two `<` are always separated by such a
 * character, so the runs cannot overlap into quadratic work.
 */
function readTagHead(source: string, lt: number): TagHead | undefined {
	let cursor = lt + 1
	const closing = source.charCodeAt(cursor) === 0x2F
	if (closing) cursor++
	if (!isAsciiLetter(source.charCodeAt(cursor))) return undefined
	const nameStart = cursor
	while (cursor < source.length && isTagNameChar(source.charCodeAt(cursor))) cursor++
	return { name: source.slice(nameStart, cursor).toLowerCase(), closing, nameEnd: cursor }
}

/** A tag head plus the position of its end. Only worth calling once the name matters. */
function readTag(source: string, lt: number): Tag | undefined {
	const head = readTagHead(source, lt)
	if (!head) return undefined
	const end = scanTagEnd(source, head.nameEnd)
	const closed = end > 0 && source.charCodeAt(end - 1) === 0x3E
	return { ...head, selfClosing: closed && source.charCodeAt(end - 2) === 0x2F, end }
}

/** Whether `name` occupies exactly the run of name characters starting at `index`. */
function tagNameMatchesAt(source: string, index: number, name: string): boolean {
	if (index + name.length > source.length) return false
	for (let k = 0; k < name.length; k++) {
		if (asciiLower(source.charCodeAt(index + k)) !== name.charCodeAt(k)) return false
	}
	return !isTagNameChar(source.charCodeAt(index + name.length))
}

interface ElementSpan {
	/** Start of the closing tag, or the end of input when there is none. */
	innerEnd: number
	/** Index one past the closing tag, or the end of input. */
	end: number
}

/** Locate the literal closing tag of a raw-text element. */
function scanRawTextElement(source: string, name: string, from: number): ElementSpan {
	let i = from
	while (i < source.length) {
		const lt = source.indexOf("<", i)
		if (lt < 0) break
		if (source.charCodeAt(lt + 1) === 0x2F && tagNameMatchesAt(source, lt + 2, name)) {
			return { innerEnd: lt, end: scanTagEnd(source, lt + 2 + name.length) }
		}
		i = lt + 1
	}
	return { innerEnd: source.length, end: source.length }
}

/**
 * Locate the closing tag of an element that may contain others of its own name.
 *
 * Depth is counted rather than stopping at the first close because sidebars nest
 * — `<nav>` inside `<nav>` is ordinary markup, and stopping early leaves the
 * outer navigation's text in the output while emitting a stray `</nav>`.
 *
 * The cursor only ever moves forward, so this stays linear even though the
 * caller resumes scanning from wherever it stops.
 */
function scanNestedElement(source: string, name: string, from: number): ElementSpan {
	let depth = 1
	let i = from
	while (i < source.length) {
		const lt = source.indexOf("<", i)
		if (lt < 0) break
		const tag = readTag(source, lt)
		if (!tag) {
			i = lt + 1
			continue
		}
		if (tag.name === name) {
			if (tag.closing) {
				depth--
				if (depth === 0) return { innerEnd: lt, end: tag.end }
			} else if (!tag.selfClosing) depth++
		}
		i = tag.end > lt ? tag.end : lt + 1
	}
	return { innerEnd: source.length, end: source.length }
}

function scanElement(source: string, name: string, from: number): ElementSpan {
	return RAW_TEXT_ELEMENTS.has(name)
		? scanRawTextElement(source, name, from)
		: scanNestedElement(source, name, from)
}

/**
 * Remove HTML comments, including one that never closes.
 *
 * This runs before anything else because a comment can hold markup that would
 * otherwise be parsed, and because it is where text aimed at the model hides —
 * instructions a human reader of the page has no way to see. An unterminated
 * comment takes the rest of the document with it, which is what a browser does
 * and is the safe direction to err.
 */
function stripComments(source: string): string {
	if (!source.includes("<!--")) return source
	const parts: string[] = []
	let i = 0
	while (i <= source.length) {
		const start = source.indexOf("<!--", i)
		if (start < 0) {
			parts.push(source.slice(i))
			break
		}
		parts.push(source.slice(i, start))
		const end = source.indexOf("-->", start + 4)
		if (end < 0) break
		i = end + 3
	}
	return parts.join("")
}

/** Collapse a captured title to one bounded line. */
function extractTitle(source: string): string | undefined {
	let i = 0
	while (i < source.length) {
		const lt = source.indexOf("<", i)
		if (lt < 0) return undefined
		const head = readTagHead(source, lt)
		if (head?.name === "title" && !head.closing) {
			const end = scanTagEnd(source, head.nameEnd)
			const span = scanRawTextElement(source, "title", end)
			const inner = decodeEntities(source.slice(end, span.innerEnd))
			const title = normalizeText(inner).replace(/\n/g, " ").trim()
			if (!title) return undefined
			return title.length > MAX_TITLE_CHARS
				? title.slice(0, MAX_TITLE_CHARS).trimEnd()
				: title
		}
		i = lt + 1
	}
	return undefined
}

/**
 * Drop non-prose and chrome elements together with their content.
 *
 * The cursor always advances past the span a scan examined, never back to one
 * character past the `<` that started it. Rescanning from `lt + 1` after paying
 * to find a tag's end is what turns a page of unterminated tags into quadratic
 * work: each `<` costs a scan to the end of the document, and a few hundred
 * kilobytes of them takes minutes on a runtime with one thread to spare. A
 * broken template emits that shape as readily as an attacker does.
 *
 * Self-closing syntax is honoured only for elements that may actually use it.
 * Browsers ignore `/>` on a raw-text element — `<script/>` opens a script rather
 * than standing alone — so treating it as closed would leave the body to be
 * emitted as prose, which hands the model the script it was meant to be spared.
 */
function removeElements(source: string): string {
	const parts: string[] = []
	let kept = 0
	let i = 0
	while (i < source.length) {
		const lt = source.indexOf("<", i)
		if (lt < 0) break
		const head = readTagHead(source, lt)
		if (!head || head.closing || !DROPPED_ELEMENTS.has(head.name)) {
			i = lt + 1
			continue
		}
		const end = scanTagEnd(source, head.nameEnd)
		// An unterminated tag runs to the end of input, and everything inside it is
		// attribute text rather than content. Dropping the remainder matches how a
		// browser reads the same bytes, and ends the walk rather than rescanning it.
		if (source.charCodeAt(end - 1) !== 0x3E) {
			parts.push(source.slice(kept, lt))
			kept = source.length
			break
		}
		if (
			source.charCodeAt(end - 2) === 0x2F && !RAW_TEXT_ELEMENTS.has(head.name)
		) {
			// `<svg/>` has no content to remove, and searching for a close it will
			// never have would discard the rest of the document.
			i = end
			continue
		}
		const span = scanElement(source, head.name, end)
		parts.push(source.slice(kept, lt))
		kept = span.end
		i = span.end
	}
	parts.push(source.slice(kept))
	return parts.join("")
}

/** Inner HTML of the first `name` element, or undefined when there is none. */
function innerHtmlOf(source: string, name: string): string | undefined {
	let i = 0
	while (i < source.length) {
		const lt = source.indexOf("<", i)
		if (lt < 0) return undefined
		const head = readTagHead(source, lt)
		if (head && !head.closing && head.name === name) {
			const end = scanTagEnd(source, head.nameEnd)
			if (source.charCodeAt(end - 1) === 0x3E && source.charCodeAt(end - 2) === 0x2F) {
				return ""
			}
			return source.slice(end, scanNestedElement(source, name, end).innerEnd)
		}
		i = lt + 1
	}
	return undefined
}

/**
 * Narrow to the part of the page that carries the article.
 *
 * A semantic container is preferred when it holds enough to be real content, so
 * the model is not asked to find three paragraphs among a site's menus, cookie
 * notice and link farm. The length floor is what stops the shell of a
 * client-rendered page from winning that preference and returning nothing.
 */
function selectContentRegion(source: string): string {
	for (const name of MAIN_CONTENT_ELEMENTS) {
		const inner = innerHtmlOf(source, name)
		if (inner !== undefined && inner.length >= MAIN_CONTENT_MIN_CHARS) return inner
	}
	return innerHtmlOf(source, "body") ?? source
}

/**
 * Replace tags with the line structure they imply and delete the rest.
 *
 * List items carry a `- ` marker because a model reading bare lines cannot tell
 * an enumeration from a paragraph that happened to be split, and will summarise
 * a five-item list as prose.
 */
function flattenTags(source: string): string {
	const parts: string[] = []
	let i = 0
	while (i < source.length) {
		const lt = source.indexOf("<", i)
		if (lt < 0) {
			parts.push(source.slice(i))
			break
		}
		parts.push(source.slice(i, lt))
		// A doctype or stray declaration; comments are already gone.
		if (source.charCodeAt(lt + 1) === 0x21) {
			i = scanTagEnd(source, lt + 1)
			continue
		}
		const tag = readTag(source, lt)
		if (!tag) {
			parts.push("<")
			i = lt + 1
			continue
		}
		if (tag.name === "li" && !tag.closing) parts.push("\n- ")
		else if (BLOCK_ELEMENTS.has(tag.name)) parts.push("\n")
		i = tag.end > lt ? tag.end : lt + 1
	}
	return parts.join("")
}

/**
 * Whether a code point is a control character with no place in readable text.
 *
 * `\n` and `\t` are excluded because whitespace normalisation is what decides
 * their fate. `\r` is excluded for a subtler reason: deleting it outright joins
 * the words either side of a classic-Mac line ending, so it is left for
 * normalisation to fold into a space. DEL and the C1 block are included — they
 * reach a terminal-rendering client as raw bytes.
 */
function isStrippableControl(code: number): boolean {
	if (code >= 0x20) return code === 0x7F || (code >= 0x80 && code <= 0x9F)
	return code !== 0x09 && code !== 0x0A && code !== 0x0D
}

/**
 * Length of the escape sequence starting at `esc`, so the whole sequence is
 * removed rather than only its ESC byte. Dropping the ESC alone leaves `[31m`
 * behind as readable text, which is noise to the model and, for a client that
 * renders to a terminal, still most of an injection.
 */
function escapeSequenceLength(source: string, esc: number): number {
	const next = source.charCodeAt(esc + 1)
	// CSI: parameter bytes, then intermediates, then one final byte.
	if (next === 0x5B) {
		let i = esc + 2
		while (i < source.length) {
			const code = source.charCodeAt(i)
			if (code >= 0x30 && code <= 0x3F) i++
			else break
		}
		while (i < source.length) {
			const code = source.charCodeAt(i)
			if (code >= 0x20 && code <= 0x2F) i++
			else break
		}
		const final = source.charCodeAt(i)
		return (final >= 0x40 && final <= 0x7E ? i + 1 : i) - esc
	}
	// OSC and friends: a string terminated by BEL or ESC \, bounded above.
	if (next === 0x5D || next === 0x50 || next === 0x5E || next === 0x5F) {
		const stop = Math.min(source.length, esc + 2 + MAX_OSC_SEQUENCE_CHARS)
		for (let i = esc + 2; i < stop; i++) {
			const code = source.charCodeAt(i)
			if (code === 0x07) return i + 1 - esc
			if (code === 0x1B) return (source.charCodeAt(i + 1) === 0x5C ? i + 2 : i + 1) - esc
		}
		return stop - esc
	}
	// A two-character escape, or a lone ESC at the end of input.
	return next >= 0x40 && next <= 0x5F ? 2 : 1
}

/**
 * Remove escape sequences and stray control characters in one forward pass.
 *
 * Sequences are consumed before individual controls so a full CSI sequence goes
 * as a unit; handling the ESC first and the rest later would leave `[31m` as
 * text. Both run before any whitespace work, because a deleted control
 * character must not silently join the words that surrounded it.
 */
function stripControlSequences(source: string): string {
	let scan = 0
	while (scan < source.length && !isStrippableControl(source.charCodeAt(scan))) scan++
	if (scan === source.length) return source
	const parts: string[] = [source.slice(0, scan)]
	let i = scan
	let kept = scan
	while (i < source.length) {
		const code = source.charCodeAt(i)
		if (!isStrippableControl(code)) {
			i++
			continue
		}
		parts.push(source.slice(kept, i))
		i += code === 0x1B ? escapeSequenceLength(source, i) : 1
		kept = i
	}
	parts.push(source.slice(kept))
	return parts.join("")
}

/** Resolve one code point, or undefined when the reference cannot denote one. */
function codePointToText(code: number): string | undefined {
	if (!Number.isInteger(code) || code <= 0 || code > 0x10FFFF) return undefined
	// A lone surrogate is not a character. Producing one puts an unpaired code
	// unit into text that is later JSON-encoded onto a model request, where it
	// fails serialisation somewhere far from this module.
	if (code >= 0xD800 && code <= 0xDFFF) return undefined
	if (code >= 0x80 && code <= 0x9F) return C1_REPLACEMENTS[code - 0x80]
	return String.fromCodePoint(code)
}

/**
 * Decode character references, leaving anything unrecognised exactly as written.
 *
 * A semicolon is required and the name must be known in full. Browsers resolve
 * the longest matching prefix, which would turn `&notreal;` into `¬real;`;
 * inventing a character that is not in the page is worse than showing the model
 * the source text it can read for itself.
 */
function decodeEntities(source: string): string {
	if (!source.includes("&")) return source
	return source.replace(ENTITY_PATTERN, (match, body: string) => {
		if (body.charCodeAt(0) === 0x23) {
			const hex = body.charCodeAt(1) === 0x78 || body.charCodeAt(1) === 0x58
			const digits = hex ? body.slice(2) : body.slice(1)
			return codePointToText(Number.parseInt(digits, hex ? 16 : 10)) ?? match
		}
		return NAMED_ENTITIES[body.toLowerCase()] ?? match
	})
}

/**
 * Reduce text to trimmed, non-empty lines.
 *
 * Empty lines are dropped rather than kept as paragraph gaps: block flattening
 * emits a newline per tag, so a moderately nested page produces runs of them,
 * and a blank line between every list item costs tokens without telling the
 * model anything the single newline did not. This subsumes any "three or more
 * newlines become two" rule — no run of newlines can reach the output at all.
 */
function normalizeText(source: string): string {
	const lines: string[] = []
	for (const line of stripControlSequences(source).split("\n")) {
		// Every horizontal whitespace character, so a stray U+00A0 or U+2009 from
		// the page does not read as content and survive the trim.
		const collapsed = line.replace(/[^\S\n]+/g, " ").trim()
		if (collapsed) lines.push(collapsed)
	}
	return lines.join("\n")
}

/**
 * Cut to `maxChars`, preferring a word boundary just short of the limit.
 *
 * The retreat past a trailing high surrogate matters even when a boundary is
 * found: half a surrogate pair is not a character, and it travels from here
 * into a JSON request body.
 *
 * Exported because `readable-markdown.ts` bounds its output the same way, and a
 * second implementation of the surrogate retreat is a second place for half a
 * character to escape into a request body.
 */
export function boundText(text: string, maxChars: number): { text: string; truncated: boolean } {
	const limit = Number.isFinite(maxChars) ? Math.floor(maxChars) : 0
	if (limit <= 0) return { text: "", truncated: text.length > 0 }
	if (text.length <= limit) return { text, truncated: false }
	let cut = limit
	const floor = Math.max(0, limit - TRUNCATION_BOUNDARY_LOOKBACK)
	for (let i = limit; i > floor; i--) {
		const ch = text[i]
		if (ch === " " || ch === "\n") {
			cut = i
			break
		}
	}
	const code = text.charCodeAt(cut - 1)
	if (code >= 0xD800 && code <= 0xDBFF) cut--
	return { text: text.slice(0, cut).trimEnd(), truncated: true }
}

export function extractReadableText(html: string, maxChars: number): ExtractedPage {
	if (typeof html !== "string" || html.length === 0) return { text: "", truncated: false }
	const capped = html.length > MAX_HTML_INPUT_CHARS
	const source = capped ? html.slice(0, MAX_HTML_INPUT_CHARS) : html
	const withoutComments = stripComments(source)
	const title = extractTitle(withoutComments)
	const region = selectContentRegion(removeElements(withoutComments))
	const bounded = boundText(normalizeText(decodeEntities(flattenTags(region))), maxChars)
	return { title, text: bounded.text, truncated: bounded.truncated || capped }
}

export function extractPlainText(text: string, maxChars: number): ExtractedPage {
	if (typeof text !== "string" || text.length === 0) return { text: "", truncated: false }
	const capped = text.length > MAX_HTML_INPUT_CHARS
	const source = capped ? text.slice(0, MAX_HTML_INPUT_CHARS) : text
	// No tag or entity handling: a JSON or Markdown body means what it says, and
	// decoding `&amp;` or deleting something shaped like a tag would corrupt it.
	const bounded = boundText(normalizeText(source), maxChars)
	return { text: bounded.text, truncated: bounded.truncated || capped }
}
