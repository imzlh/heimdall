import { assert, assertEquals } from "@std/assert"
import { parseSerp, type UrlGate } from "./bing-serp.ts"

/** The gate the production caller supplies, reduced to what these cases need. */
const gate: UrlGate = (href) => {
	if (!href) return undefined
	try {
		const url = new URL(href)
		if (url.protocol !== "https:" && url.protocol !== "http:") return undefined
		if (url.username || url.password) return undefined
		return url.href
	} catch {
		return undefined
	}
}

/** Wrap blocks in the container the parser scopes itself to. */
function serp(...blocks: string[]): string {
	return `<!DOCTYPE html><html><body><ol id="b_results">${blocks.join("")}</ol></body></html>`
}

function organic(options: {
	href?: string
	title?: string
	snippet?: string
	cite?: string
} = {}): string {
	const { href = "https://example.com/a", title = "A Title", snippet = "A snippet.", cite } =
		options
	return `<li class="b_algo">
		<div class="b_tpcn"><a href="${href}" class="tilk"><div class="tptt">example.com</div></a></div>
		<h2><a href="${href}">${title}</a></h2>
		${cite === undefined ? "" : `<cite>${cite}</cite>`}
		<div class="b_caption"><p>${snippet}</p></div>
	</li>`
}

Deno.test("an organic result yields its title, url and snippet", () => {
	const out = parseSerp(serp(organic()), gate)
	assertEquals(out.results.length, 1)
	assertEquals(out.results[0].title, "A Title")
	assertEquals(out.results[0].url, "https://example.com/a")
	assertEquals(out.results[0].snippet, "A snippet.")
})

// The breadcrumb link above the heading points at the same site and comes first in
// document order. Taking the first anchor pairs a real URL with the site's name
// instead of the result's, which reads as a correct row and is not one.
Deno.test("the link comes from the heading, not the breadcrumb above it", () => {
	const html = serp(`<li class="b_algo">
		<div class="b_tpcn"><a href="https://example.com/">example.com</a></div>
		<h2><a href="https://example.com/deep/page">The Real Result</a></h2>
		<div class="b_caption"><p>Body.</p></div>
	</li>`)
	const out = parseSerp(html, gate)
	assertEquals(out.results.length, 1)
	assertEquals(out.results[0].url, "https://example.com/deep/page")
	assertEquals(out.results[0].title, "The Real Result")
})

// `#b_results` carries <link> and <script> children among its list items —
// confirmed against live pages. Reading a class off those would count them as
// blocks, and a script body is not a result.
Deno.test("non-list children of the results container are skipped", () => {
	const html = serp(
		`<link rel="stylesheet" href="https://r.bing.com/x.css"/>`,
		`<script>var a = 1 < 2;</script>`,
		organic(),
	)
	const out = parseSerp(html, gate)
	assertEquals(out.results.length, 1)
	assertEquals(out.unknownClasses, [])
})

Deno.test("pagination and the local-law notice are recognised, not reported unknown", () => {
	const html = serp(
		organic(),
		`<li class="b_msg b_canvas">Some results are removed…</li>`,
		`<li class="b_pag"><nav>1 2 3 Next</nav></li>`,
	)
	const out = parseSerp(html, gate)
	assertEquals(out.results.length, 1)
	// The whole point of the ignore list: furniture must not look like a block
	// somebody forgot to implement, or the diagnostic is noise on every page.
	assertEquals(out.unknownClasses, [])
})

// Scraped selectors rot silently. A block nobody handles is surfaced so it can be
// implemented against a real sample, rather than discovered when rows vanish.
Deno.test("an unhandled block is reported by class", () => {
	const html = serp(organic(), `<li class="b_nwsAns"><h2>News</h2></li>`)
	const out = parseSerp(html, gate)
	assertEquals(out.results.length, 1)
	assertEquals(out.unknownClasses, ["b_nwsAns"])
})

Deno.test("a block whose href the gate refuses is dropped", () => {
	const html = serp(
		organic({ href: "javascript:alert(1)" }),
		organic({ href: "https://user:pass@example.com/x" }),
		organic({ href: "https://good.example/ok" }),
	)
	const out = parseSerp(html, gate)
	assertEquals(out.results.map((r) => r.url), ["https://good.example/ok"])
})

Deno.test("a result with no readable title is dropped", () => {
	const out = parseSerp(serp(organic({ title: "   " })), gate)
	assertEquals(out.results.length, 0)
})

// Bing writes the publication date into the snippet with a `·` separator. Left
// there, it is a date the model may not notice — and one it does not notice it
// fills in from training, which is how a stale year reaches a reader as fact.
Deno.test("an absolute date is split out of the snippet", () => {
	const out = parseSerp(serp(organic({ snippet: "Jul 24, 2026 · Tesla missed Q2." })), gate)
	assertEquals(out.results[0].date, "Jul 24, 2026")
	assertEquals(out.results[0].snippet, "Tesla missed Q2.")
})

Deno.test("a relative date is split out of the snippet", () => {
	const out = parseSerp(serp(organic({ snippet: "4 days ago · Something happened." })), gate)
	assertEquals(out.results[0].date, "4 days ago")
	assertEquals(out.results[0].snippet, "Something happened.")
})

Deno.test("a Chinese date form is split out of the snippet", () => {
	const out = parseSerp(serp(organic({ snippet: "2026年8月6日 · 特斯拉发布财报。" })), gate)
	assertEquals(out.results[0].date, "2026年8月6日")
	assertEquals(out.results[0].snippet, "特斯拉发布财报。")
})

// The separator is required. Without it a snippet that merely opens with a number
// loses its first clause to the date field, which silently corrupts the extract.
Deno.test("a snippet opening with a number is not mistaken for a date", () => {
	const out = parseSerp(serp(organic({ snippet: "3 ways to install Deno on Windows." })), gate)
	assertEquals(out.results[0].date, undefined)
	assertEquals(out.results[0].snippet, "3 ways to install Deno on Windows.")
})

Deno.test("a snippet with no date keeps its whole text", () => {
	const out = parseSerp(serp(organic({ snippet: "Plain prose with no date." })), gate)
	assertEquals(out.results[0].date, undefined)
	assertEquals(out.results[0].snippet, "Plain prose with no date.")
})

// `cite` rather than `.tptxt`: the latter concatenates the display host onto the
// URL with no separator, producing `example.comhttps://example.com` — one broken
// token that reads as content.
Deno.test("the site label is read from cite", () => {
	const out = parseSerp(serp(organic({ cite: "https://example.com › docs" })), gate)
	assertEquals(out.results[0].site, "https://example.com › docs")
})

Deno.test("a missing cite leaves the site absent rather than empty", () => {
	const out = parseSerp(serp(organic()), gate)
	assert(!("site" in out.results[0]), "site must be omitted, not an empty string")
})

Deno.test("markup that is not a results page yields nothing rather than throwing", () => {
	for (
		const html of [
			"",
			"not html at all",
			"<html><body><p>a page</p></body></html>",
			"<html><body><ol id='b_results'></ol></body></html>",
			// An unterminated tag at EOF, which a scanner has to survive.
			'<html><body><ol id="b_results"><li class="b_algo"><h2><a href="',
		]
	) {
		const out = parseSerp(html, gate)
		assertEquals(out.results, [])
		assertEquals(out.news, [])
		assertEquals(out.related, [])
	}
})

Deno.test("whitespace in titles and snippets is collapsed", () => {
	const html = serp(organic({ title: "A\n\tSpaced   Title", snippet: "Line one.\n  Line two." }))
	const out = parseSerp(html, gate)
	assertEquals(out.results[0].title, "A Spaced Title")
	assertEquals(out.results[0].snippet, "Line one. Line two.")
})

// A page is not allowed to spend unbounded context: fields are capped and the row
// count is capped, because both are resent with every later round of the reply.
Deno.test("long fields are bounded", () => {
	const html = serp(organic({ title: "T".repeat(5_000), snippet: "S".repeat(9_000) }))
	const out = parseSerp(html, gate)
	assert(out.results[0].title.length <= 300, `title was ${out.results[0].title.length}`)
	assert(out.results[0].snippet.length <= 1_000, `snippet was ${out.results[0].snippet.length}`)
})

Deno.test("the row count is bounded however many blocks a page carries", () => {
	const blocks = Array.from(
		{ length: 200 },
		(_, i) => organic({ href: `https://e.example/${i}` }),
	)
	const out = parseSerp(serp(...blocks), gate)
	assert(out.results.length <= 50, `kept ${out.results.length} rows`)
})

// A result block nested in the sidebar is a related entity, not a result. Scoping
// to `#b_results` is what keeps it out; without the scope it would be surfaced as
// though the page had ranked it.
Deno.test("blocks outside the results container are ignored", () => {
	const html = `<!DOCTYPE html><html><body>
		<ol id="b_results">${organic({ href: "https://in.example/x" })}</ol>
		<ol id="b_context">${organic({ href: "https://sidebar.example/y" })}</ol>
	</body></html>`
	const out = parseSerp(html, gate)
	assertEquals(out.results.map((r) => r.url), ["https://in.example/x"])
})

// Real pages always carry `#b_results`, so a fragment without it is a variant or
// a hand-written test case rather than a page whose sidebar must be excluded.
// Returning nothing there would make the parser useless on anything but a
// complete page.
Deno.test("a fragment with no results container is still parsed", () => {
	const html = `<ol>${organic({ href: "https://loose.example/x" })}</ol>`
	const out = parseSerp(html, gate)
	assertEquals(out.results.map((r) => r.url), ["https://loose.example/x"])
})

// Everything below is checked against markup captured verbatim from a live SERP
// that served these blocks, rather than against selectors written from memory.
// Only the base64 image payloads and SERP tracking ids were trimmed.
const NEWS_CARD =
	`<div class="na_card_wrp nscjk_card withimg" data-priority=""><a class="nscjk_card_link" url="https://news.qq.com/rain/a/20260806A04J2F00" titletext="特朗普声称叫停对伊朗“二战后最大规模打击”" target="_blank" href="https://news.qq.com/rain/a/20260806A04J2F00"><div class="nscjk_card_main"><div class="nscjk_card_cap"><div class="news_footer ns_pub_area morespace"><div class="publogo" data-priority="2"><img title="腾讯网" width="16" height="16" class="pubimg rms_img"><cite title="腾讯网"><span class="na_footer_name">腾讯网</span><span class="b_secondaryText">&nbsp;· 10 小时</span></cite></div></div><div class="nscjk_card_title"><strong>特朗普</strong>声称<strong>叫停</strong>对伊朗“二战后最大规模打击”</div><div class="nscjk_card_snippet">美国总统特朗普5日在美国拉斯维加斯一场活动上表示，仍愿与伊朗达成协议。</div></div><div class="imagewrap itm_img"><img width="120" height="96"></div></div></a><a aria-label="腾讯网" url="/news/search?q=site%3anews.qq.com" class="pub_site_link" href="/news/search?q=site%3anews.qq.com&amp;FORM=NWBCLM"></a></div>`

const DEEP_ITEM =
	`<li><h3 role="presentation" class="deeplink_title"><a aria-label="今日头条" target="_blank" href="https://www.toutiao.com/?is_new_connect=0">今日头条</a></h3><p>女排国手李盈莹已做心脏手术，确定无缘今年亚锦赛和亚运会 澎湃新闻记者 祁东 8 …</p></li>`

function magazine(...cards: string[]): string {
	return `<li class="b_topborder b_scard"><div id="b_wpt_container_ml">
		<div data-tag="WholePageTemplate.MagazineContainer">
			<div id="ans_nws">${cards.join("")}</div>
		</div></div></li>`
}

Deno.test("a news card yields its title, url, snippet, source and age", () => {
	const out = parseSerp(serp(magazine(NEWS_CARD)), gate)
	assertEquals(out.news.length, 1)
	const card = out.news[0]
	assertEquals(card.title, "特朗普声称叫停对伊朗“二战后最大规模打击”")
	assertEquals(card.url, "https://news.qq.com/rain/a/20260806A04J2F00")
	assertEquals(card.source, "腾讯网")
	// Bing's separator is its own punctuation, not part of the interval.
	assertEquals(card.age, "10 小时")
	assert(card.snippet.startsWith("美国总统特朗普5日"), `snippet was ${card.snippet}`)
})

// `.nscjk_card_title` interleaves <strong> around the matched query terms, so its
// textContent needs flattening; `titletext` is the same string already clean.
Deno.test("the news title comes from titletext, not the emphasised markup", () => {
	const out = parseSerp(serp(magazine(NEWS_CARD)), gate)
	assert(!out.news[0].title.includes("<"), "no markup may survive into the title")
})

Deno.test("a magazine block that carried no card is reported as unknown", () => {
	// The shape of a rotted selector: the wrapper is recognised, the cards are not.
	const out = parseSerp(serp(magazine("<div class='something_else'>x</div>")), gate)
	assertEquals(out.news, [])
	assertEquals(out.unknownClasses, ["b_topborder"])
})

Deno.test("news cards are bounded", () => {
	const out = parseSerp(serp(magazine(...Array(80).fill(NEWS_CARD))), gate)
	assert(out.news.length <= 50, `kept ${out.news.length} cards`)
})

// `b_vtl_deeplinks` is a second class on `b_algo`, so dispatching on the first
// class token routes it to the plain organic parser and the deep links disappear
// with nothing recorded. This is the case that forced class-membership dispatch.
Deno.test("deep links attach to the organic result that carries them", () => {
	const html = serp(`<li class="b_algo b_vtl_deeplinks">
		<h2><a href="https://example.com/base">Base Result</a></h2>
		<div class="b_caption"><p>Base snippet.</p></div>
		<ul class="b_deep">${DEEP_ITEM}${DEEP_ITEM}</ul>
	</li>`)
	const out = parseSerp(html, gate)
	assertEquals(out.results.length, 1)
	assertEquals(out.results[0].title, "Base Result")
	assertEquals(out.results[0].deepLinks?.length, 2)
	assertEquals(out.results[0].deepLinks?.[0].title, "今日头条")
	assertEquals(out.results[0].deepLinks?.[0].url, "https://www.toutiao.com/?is_new_connect=0")
	assert(out.results[0].deepLinks?.[0].snippet?.startsWith("女排国手李盈莹"))
	// It is still an ordinary result, not an unhandled block.
	assertEquals(out.unknownClasses, [])
})

Deno.test("a plain organic result carries no deepLinks key at all", () => {
	const out = parseSerp(serp(organic()), gate)
	assert(!("deepLinks" in out.results[0]), "deepLinks must be omitted, not an empty array")
})

Deno.test("deep links whose url the gate refuses are dropped individually", () => {
	const html = serp(`<li class="b_algo b_vtl_deeplinks">
		<h2><a href="https://example.com/base">Base</a></h2>
		<div class="b_caption"><p>S.</p></div>
		<ul class="b_deep">
			<li><h3 class="deeplink_title"><a href="javascript:void(0)">Bad</a></h3></li>
			<li><h3 class="deeplink_title"><a href="https://ok.example/good">Good</a></h3></li>
		</ul>
	</li>`)
	const out = parseSerp(html, gate)
	// One bad deep link must not discard the result it hangs off.
	assertEquals(out.results.length, 1)
	assertEquals(out.results[0].deepLinks?.map((d) => d.title), ["Good"])
})

Deno.test("deep links are bounded", () => {
	const html = serp(`<li class="b_algo b_vtl_deeplinks">
		<h2><a href="https://example.com/base">Base</a></h2>
		<div class="b_caption"><p>S.</p></div>
		<ul class="b_deep">${DEEP_ITEM.repeat(30)}</ul>
	</li>`)
	const out = parseSerp(html, gate)
	assert((out.results[0].deepLinks?.length ?? 0) <= 8, "deep links must be capped")
})
