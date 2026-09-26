import { type Context, Hono } from "hono"
import { pluginLifecycle } from "./admin/plugins.ts"

/**
 * Public static prefix for plugin packages.
 *
 * `/plugin/<id>/<path>` serves `<package root>/static/<path>` — the files a
 * plugin author explicitly placed in its `static/` directory. This is a
 * static-file convention, not an API: no auth applies, mirroring how the
 * dashboard serves its own `/ui` assets. Everything outside `static/` (entry
 * modules, manifests, anything sensitive) is only reachable through the
 * authenticated admin asset endpoint.
 */
export function createPluginStaticApp(): Hono {
	const app = new Hono()

	const serve = async (c: Context) => {
		// Slice the raw (still percent-encoded) path off the URL rather than
		// trusting route params: `staticAsset` decodes and validates it, and
		// param decoding differences between Hono versions must not matter.
		const rest = new URL(c.req.url).pathname.slice("/plugin/".length)
		const slash = rest.indexOf("/")
		const id = slash < 0 ? "" : rest.slice(0, slash)
		const path = slash < 0 ? "" : rest.slice(slash + 1)
		try {
			return await pluginLifecycle.staticAsset(id, path)
		} catch {
			// Unknown plugin, unreadable file, bad encoding — all plain 404s on a
			// static route. No error detail leaves here.
			return new Response("Not Found", { status: 404 })
		}
	}

	app.get("/:id/*", serve)
	// "/plugin/<id>" and "/plugin/<id>/" name no file; serve() still runs so
	// the response is a uniform 404 instead of a route miss.
	app.get("/:id", serve)

	return app
}
