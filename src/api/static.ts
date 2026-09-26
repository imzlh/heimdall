import { Hono } from "hono"
import { serveStatic } from "hono/deno"

/**
 * Content-Security-Policy for the bundled UI.
 *
 * The chat page renders model output as HTML, and model output is untrusted: it
 * is steerable by anything that reached the model's context, and an upstream is
 * not trusted either. `sanitizeHtml` in the page is the first line, but it is one
 * allowlist away from being wrong, and the same origin holds the admin token in
 * `localStorage` — so a single sanitizer miss would escalate from a defaced chat
 * bubble to control of every channel credential. This policy is the layer that
 * still holds when that happens.
 *
 * Directive by directive, and why each is what it is:
 *
 * - `default-src 'self'` — nothing loads from anywhere else unless named below.
 * - `script-src` allows this origin and the CDN the pages load their libraries
 *   from. `'unsafe-eval'` is required because Alpine compiles its expressions
 *   with `new Function`; without it the pages do not run at all. No inline
 *   allowance is needed because the one inline script (the pre-paint theme
 *   setter) is served as a file.
 * - `style-src` needs `'unsafe-inline'`: both pages carry `style="…"` attributes
 *   and Alpine writes styles through `:style` bindings. Stylesheets can still
 *   only come from this origin and the CDN.
 * - `img-src 'self' data:` is the directive that closes an exfiltration channel.
 *   A markdown image in a model reply is fetched the instant the message renders
 *   — no click, nothing visible — so an off-origin `src` would carry the
 *   conversation out in a query string and report the reader's address. Every
 *   legitimate image here is a gateway asset URL.
 * - `connect-src 'self'` for the same reason applied to fetch, XHR and
 *   WebSocket, which is where a script would send data if one ever ran.
 * - `object-src 'none'`, `base-uri 'none'`, `form-action 'none'` remove three
 *   redirection primitives that survive many sanitizers: a plugin document, a
 *   rewritten relative-URL base, and a form posting to another host.
 * - `frame-ancestors 'none'` refuses framing, so the console cannot be embedded
 *   and clickjacked into performing an authenticated action.
 *
 * `'unsafe-eval'` and inline styles are real limits on how much this can promise,
 * and they are the cost of the CDN-delivered Alpine build. The directives that do
 * hold — where a page may send data, and where it may load a subresource from —
 * are the ones that matter for the credential on this origin.
 */
const CSP = [
	"default-src 'self'",
	"script-src 'self' blob: https://cdn.jsdelivr.net 'unsafe-eval'",
	"style-src 'self' https://cdn.jsdelivr.net 'unsafe-inline'",
	"img-src 'self' data:",
	"font-src 'self' https://cdn.jsdelivr.net data:",
	"connect-src 'self' https://cdn.jsdelivr.net",
	"object-src 'none'",
	"base-uri 'none'",
	"form-action 'none'",
	"frame-ancestors 'none'",
].join("; ")

/**
 * Serves the bundled web UI. Static assets live under `./ui` (relative to the
 * process CWD, i.e. the project root). `/` redirects to the dashboard. This
 * router carries NO auth itself — the admin API it talks to is the security
 * boundary, matching the legacy nginx-fronted layout.
 */
export function createStaticApp(): Hono {
	const app = new Hono()
	app.get("/", (c) => c.redirect("/ui/index.html"))
	// Set on every asset rather than only the documents: a policy is enforced from
	// the response that delivered the document, so missing it on a navigation would
	// leave that page unprotected entirely.
	app.use("/ui/*", async (c, next) => {
		await next()
		c.header("content-security-policy", CSP)
		// UI files are deployed in place under stable names such as chat.js. Force
		// browsers to revalidate them on refresh so a previous layout cannot keep
		// running after the server has been upgraded. `no-cache` still permits a
		// validated 304; it does not disable the browser cache outright.
		c.header("cache-control", "no-cache")
		// Defence in depth for a browser that ignores the policy, and against a
		// response whose type is guessed rather than trusted.
		c.header("x-content-type-options", "nosniff")
		c.header("referrer-policy", "no-referrer")
	})
	app.use("/ui/*", serveStatic({ root: "./" }))
	return app
}
