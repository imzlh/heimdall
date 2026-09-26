import { assert, assertEquals } from "@std/assert"
import { createPluginStaticApp } from "./plugin-static.ts"
import { closeKv, setKvForTesting } from "../store/kv.ts"

/**
 * `/plugin/<id>/<path>` serves bundled plugin `static/` files
 * unauthenticated. The module import chain reaches the plugin registry, whose
 * top-level discovery records the bundled package roots these tests rely on.
 */
function withKv(): Promise<Deno.Kv> {
	return Deno.openKv(":memory:")
}

Deno.test("plugin static prefix serves bundled plugin files without auth", async () => {
	setKvForTesting(await withKv())
	try {
		const app = createPluginStaticApp()
		const response = await app.request("/plugin/frontend-insights/frontend-insights.js")
		assertEquals(response.status, 200)
		assertEquals(response.headers.get("content-type"), "text/javascript; charset=utf-8")
		assertEquals(response.headers.get("x-content-type-options"), "nosniff")
		const body = await response.text()
		assert(body.includes("export function init"))
	} finally {
		closeKv()
	}
})

Deno.test("plugin static prefix serves the chathub import assets", async () => {
	setKvForTesting(await withKv())
	try {
		const app = createPluginStaticApp()
		// The extension entry (console-side shell)…
		const entry = await app.request("/plugin/chathub/import-accounts.js")
		assertEquals(entry.status, 200)
		assert((await entry.text()).includes("chathub-import"))
		// …and the real page it frames: markup + stylesheet + page script.
		const page = await app.request("/plugin/chathub/import-accounts.html")
		assertEquals(page.status, 200)
		assertEquals(page.headers.get("content-type"), "text/html; charset=utf-8")
		const html = await page.text()
		assert(html.includes("chathub-import-raw"))
		for (
			const path of [
				"/plugin/chathub/import-accounts.css",
				"/plugin/chathub/import-accounts-page.js",
			]
		) {
			const response = await app.request(path)
			assertEquals(response.status, 200, path)
		}
	} finally {
		closeKv()
	}
})

Deno.test("plugin static prefix only exposes the static directory", async () => {
	setKvForTesting(await withKv())
	try {
		const app = createPluginStaticApp()
		const cases: Array<[string, number]> = [
			// The entry module lives at the package root, outside static/.
			["/plugin/frontend-insights/mod.ts", 404],
			// manifest.json is likewise never reachable through this prefix.
			["/plugin/frontend-insights/manifest.json", 404],
			// Encoded traversal decodes into a rejected path.
			["/plugin/frontend-insights/%2e%2e/mod.ts", 404],
			// Unknown plugin and unknown file.
			["/plugin/no-such-plugin/file.js", 404],
			["/plugin/frontend-insights/no-such-file.js", 404],
			// Bare plugin prefix names no file and must not list anything.
			["/plugin/frontend-insights", 404],
			["/plugin/frontend-insights/", 404],
		]
		for (const [url, expected] of cases) {
			const response = await app.request(url)
			assertEquals(response.status, expected, url)
		}
	} finally {
		closeKv()
	}
})
