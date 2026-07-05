import { Hono } from "jsr:@hono/hono"
import { loadEnv } from "./src/config/env.ts"
import { initKv } from "./src/store/kv.ts"
import { getSettings, updateSettings } from "./src/store/settings.ts"
import { createProxyApp } from "./src/api/proxy-routes.ts"
import { createAdminApp } from "./src/api/admin/index.ts"
import { createStaticApp } from "./src/api/static.ts"
import { startProbeLoop } from "./src/router/probe.ts"
import { startRateLimitSweeper } from "./src/util/ratelimit.ts"
import { startScheduler } from "./src/services/scheduler.ts"
import { configureLogger, flushLogs } from "./src/services/logger.ts"
import { newId } from "./src/util/id.ts"
import { log } from "./src/util/log.ts"

/**
 * Application entrypoint. Startup order is deliberate:
 *   1. resolve env, open KV (everything below depends on the store)
 *   2. ensure a gateway proxy key exists (generate + print on first run)
 *   3. mount routers: static UI, admin API (auth-gated), public gateway
 *   4. start background workers (recovery probing, rate-limit sweeper)
 *   5. serve, with graceful shutdown that stops the workers and drains requests
 *
 * Run: deno run --unstable-kv -A main.ts
 */

const SHUTDOWN_TIMEOUT_MS = 3_000

async function ensureProxyKey(): Promise<void> {
	const settings = await getSettings()
	if (settings.proxyApiKey) return
	const key = `sk-${newId("hk").replace("hk_", "")}${crypto.randomUUID().replace(/-/g, "")}`
	await updateSettings({ proxyApiKey: key })
	console.log("\n" + "=".repeat(64))
	console.log(`  Gateway proxy API key (save it — shown only once):\n  ${key}`)
	console.log("=".repeat(64) + "\n")
}

function buildApp(env: ReturnType<typeof loadEnv>): Hono {
	const app = new Hono()

	// Liveness probe (unauthenticated).
	app.get("/health", (c) => c.json({ status: "ok", ts: Date.now() }))

	// Admin API is auth-gated internally (ADMIN_TOKEN).
	app.route("/api/admin", createAdminApp({ adminToken: env.adminToken }))

	// Public gateway (proxy-key auth + rate limit) and the static UI.
	app.route("/", createProxyApp())
	app.route("/", createStaticApp())

	return app
}

async function main(): Promise<void> {
	const env = loadEnv()
	configureLogger({ path: env.logPath })
	await initKv(env.kvPath)
	await ensureProxyKey()


	const app = buildApp(env)

	// Background workers.
	const stopProbing = startProbeLoop()
	const stopSweeper = startRateLimitSweeper()
	const stopScheduler = startScheduler()

	log.info(`Heimdall listening on http://localhost:${env.port}`, { dataDir: env.dataDir })
	const server = Deno.serve({ port: env.port }, app.fetch)

	let shuttingDown = false
	const shutdown = () => {
		if (shuttingDown) return
		shuttingDown = true
		log.info("shutting down…")
		const force = setTimeout(() => {
			console.error(`shutdown timed out after ${SHUTDOWN_TIMEOUT_MS}ms; forcing exit`)
			Deno.exit(1)
		}, SHUTDOWN_TIMEOUT_MS)
		stopProbing()
		stopSweeper()
		stopScheduler()
		server.shutdown()
			.catch(() => {})
			.then(() => flushLogs())
			.catch(() => {})
			.finally(() => {
				clearTimeout(force)
				Deno.exit(0)
			})
	}
	Deno.addSignalListener("SIGTERM", shutdown)
	Deno.addSignalListener("SIGINT", shutdown)
}

globalThis.addEventListener("unhandledrejection", (e) => {
	log.error("unhandled rejection", { reason: String(e.reason) })
})

if (import.meta.main) {
	main().catch((err) => {
		console.error("startup failed:", err, err.stack)
		Deno.exit(1)
	})
}
