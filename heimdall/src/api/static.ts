import { Hono } from "jsr:@hono/hono"
import { serveStatic } from "jsr:@hono/hono/deno"

/**
 * Serves the bundled web UI. Static assets live under `./ui` (relative to the
 * process CWD, i.e. the project root). `/` redirects to the dashboard. This
 * router carries NO auth itself — the admin API it talks to is the security
 * boundary, matching the legacy nginx-fronted layout.
 */
export function createStaticApp(): Hono {
	const app = new Hono()
	app.get("/", (c) => c.redirect("/ui/index.html"))
	app.use("/ui/*", serveStatic({ root: "./" }))
	return app
}
