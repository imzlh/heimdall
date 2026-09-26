import { Hono } from "hono"
import { type Env, EnvConfigError, type LoadedEnv, loadEnv } from "./src/config/env.ts"
import { closeKv, initKv } from "./src/store/kv.ts"
import { getSettings, updateSettings } from "./src/store/settings.ts"
import { drainPendingStats } from "./src/store/stats.ts"
import { createProxyApp } from "./src/api/proxy-routes.ts"
import { createAdminApp } from "./src/api/admin/index.ts"
import { pluginLifecycle } from "./src/api/admin/plugins.ts"
import { disposePluginRuntime } from "./src/plugins/registry.ts"
import { closeOutboundHttpClients } from "./src/core/outbound-proxy.ts"
import { createChatApi } from "./src/api/chat.ts"
import { createStaticApp } from "./src/api/static.ts"
import { createPluginStaticApp } from "./src/api/plugin-static.ts"
import { startProbeLoop } from "./src/router/probe.ts"
import { startRateLimitSweeper } from "./src/util/ratelimit.ts"
import { startScheduler } from "./src/services/scheduler.ts"
import { configureLogger, flushLogs } from "./src/services/logger.ts"
import { closeChatStore, initChatStore } from "./src/store/chat.ts"
import { checkReadiness } from "./src/services/readiness.ts"
import { newProxyApiKey } from "./src/util/id.ts"
import { log } from "./src/util/log.ts"

/**
 * Application entrypoint. Startup order is deliberate:
 *   1. resolve + validate env, open KV (everything below depends on the store)
 *   2. ensure a gateway proxy key exists (generated on first run, never logged)
 *   3. mount routers: static UI, admin API (auth-gated), public gateway
 *   4. start background workers (recovery probing, rate-limit sweeper)
 *   5. bind the listener, then print an operator summary of where to go next
 *   6. serve, with graceful shutdown that stops the workers and drains requests
 *
 * Run: deno run --unstable-kv -A main.ts
 */

/** Width of the startup banner rules. */
const BANNER_WIDTH = 68

/** Timeout for the log flush during graceful shutdown, in ms. */
const SHUTDOWN_FLUSH_TIMEOUT_MS = 5_000

/**
 * Ensure a gateway proxy key exists. Returns true when one was just generated.
 *
 * The key itself is deliberately NOT logged. It is a bearer credential for every
 * public inference route, and startup output routinely ends up in log files,
 * `nohup.out`, CI transcripts, and pasted issue reports. The UI settings page is
 * the one place it is shown.
 */
async function ensureProxyKey(): Promise<boolean> {
	const settings = await getSettings()
	if (settings.proxyApiKey) return false
	await updateSettings({ proxyApiKey: newProxyApiKey() })
	return true
}

/**
 * Address an operator can actually open in a browser. A wildcard bind serves
 * every interface, but "http://0.0.0.0:8088" is not a usable URL, so point at
 * loopback instead. IPv6 literals need brackets in a URL authority.
 */
function displayHost(env: Pick<LoadedEnv, "host" | "hostIsWildcard">): string {
	if (env.hostIsWildcard) return "localhost"
	return env.host.includes(":") ? `[${env.host}]` : env.host
}

const ADMIN_PROTECTION_SUMMARY: Record<LoadedEnv["adminProtection"], string> = {
	token: "ADMIN_TOKEN set (Bearer or Basic auth required)",
	loopback: "loopback-only (no ADMIN_TOKEN; remote requests get 403)",
	insecure: "UNPROTECTED BIND (no ADMIN_TOKEN; remote requests get 403)",
}

/**
 * Search *status* only — the key itself is a credential and startup output ends
 * up in log files and pasted issue reports. The distinction an operator needs is
 * whether a key was seen at all, because the failure mode of a missed one is a
 * model that merely looks unwilling to search.
 */
const SEARCH_SUMMARY: Record<"key" | "none", string> = {
	key: "TAVILY_API_KEY set (web search available)",
	none: "no TAVILY_API_KEY (search off unless enabled in Settings)",
}

function label(text: string): string {
	return `${text}:`.padEnd(18)
}

/**
 * Print the "what now?" banner. Everything here is non-secret: addresses,
 * paths, and protection *status* (never the token or the proxy key).
 */
function printStartupSummary(
	env: LoadedEnv,
	channelCount: number | undefined,
	proxyKeyCreated: boolean,
): void {
	const authority = `${displayHost(env)}:${env.port}`
	const rule = "=".repeat(BANNER_WIDTH)

	console.log(`\n${rule}`)
	console.log("  Heimdall gateway is up")
	console.log(rule)
	console.log(`  ${label("Listening")}http://${env.host}:${env.port}`)
	console.log(`  ${label("Web UI")}http://${authority}/ui/index.html`)
	console.log(`  ${label("Liveness")}http://${authority}/health`)
	console.log(`  ${label("Readiness")}http://${authority}/ready`)
	console.log(`  ${label("Admin API")}${ADMIN_PROTECTION_SUMMARY[env.adminProtection]}`)
	console.log(`  ${label("Web search")}${SEARCH_SUMMARY[env.tavilyApiKey ? "key" : "none"]}`)
	console.log(`  ${label("Data dir")}${env.dataDir}`)
	console.log(`  ${label("KV store")}${env.kvPath}`)
	console.log(`  ${label("Log file")}${env.logPath}`)
	console.log(`  ${label("Drain on exit")}${env.shutdownTimeoutMs}ms (SHUTDOWN_TIMEOUT_MS)`)
	console.log(rule)

	if (channelCount === 0) {
		console.log("  First run — no upstream channels yet. Next steps:")
		console.log(`    1. Open  http://${authority}/ui/index.html`)
		console.log("    2. Go to Channels and add one (base URL + API key)")
		console.log("    3. Save — capabilities and models are probed automatically")
	} else if (channelCount !== undefined) {
		console.log(`  ${channelCount} channel(s) configured.`)
	}
	if (proxyKeyCreated) {
		console.log("  A gateway proxy API key was generated for this install.")
		console.log("  It is not printed here — copy it from the UI Settings page.")
	}
	if (env.adminProtection === "loopback") {
		console.log("  To reach the UI from another machine, set ADMIN_TOKEN and restart.")
	}
	console.log(`${rule}\n`)
}

/**
 * Channel inventory for the first-run hint. Reuses the readiness path so a
 * wedged store cannot hang startup. `undefined` means "could not tell", in
 * which case the caller stays silent rather than claiming a fresh install.
 */
async function countChannels(): Promise<number | undefined> {
	try {
		const result = await checkReadiness({ includeInventory: true })
		return result.body.channels?.configured
	} catch {
		return undefined
	}
}

export function buildApp(env: Env): Hono {
	const app = new Hono()

	// Liveness probe (unauthenticated).
	app.get("/health", (c) => c.json({ status: "ok", ts: Date.now() }))
	// Readiness probe (also unauthenticated): unlike liveness, this verifies the
	// persistent control-plane store and reports whether any channels are
	// configured. It deliberately does not make an upstream network call.
	app.get("/ready", async (c) => {
		const result = await checkReadiness()
		return c.json(result.body, result.httpStatus)
	})

	// Admin API is auth-gated internally (ADMIN_TOKEN).
	app.route("/api/admin", createAdminApp({ adminToken: env.adminToken }))
	// Chat is a separate product surface. Its deployment-level access control
	// (for example nginx Basic Auth) covers both its REST requests and WebSocket
	// upgrade, without requiring the browser to expose an admin credential.
	app.route("/api/chat", createChatApi())
	// Plugin static files: unauthenticated by design, like /ui — see
	// createPluginStaticApp for the scope of what is exposed.
	app.route("/plugin", createPluginStaticApp())

	// Public gateway (proxy-key auth + rate limit) and the static UI.
	app.route("/", createProxyApp())
	app.route("/", createStaticApp())

	return app
}

/**
 * Collaborators the shutdown sequence needs. Injected rather than captured so
 * the sequence can be driven directly in a test: on Windows a child process
 * cannot be sent a real console-ctrl event from Deno, so a signal-driven test
 * would silently verify nothing.
 */
export interface ShutdownDeps {
	/** Grace period for draining in-flight requests. */
	timeoutMs: number
	/** Hard cap on the log flush, so a wedged filesystem cannot block closing. */
	flushTimeoutMs?: number
	/** Stop background workers (probe loop, sweeper, scheduler). */
	stopWorkers: () => void
	/** Stop accepting connections and wait for in-flight requests. */
	drainServer: () => Promise<void>
	/** Dispose plugin instances after requests drain and before stores close. */
	disposePlugins?: () => Promise<void>
	/** Drain buffered log records. */
	flush: () => Promise<void>
	/** Close KV and the chat store. */
	closeStores: () => void
	/** Terminate the process. */
	exit: (code: number) => void
}

/**
 * Build the shutdown sequence. Returns an idempotent function: signals can
 * arrive more than once (an impatient operator pressing Ctrl+C twice), and a
 * second pass must not close stores a first pass is still using.
 *
 * Order matters. Workers stop first so nothing new is queued, then in-flight
 * requests drain, then logs flush, and only then are the stores closed —
 * closing them earlier would make the fire-and-forget health/stats writes those
 * requests emit fail against a closed handle.
 */
export function createShutdownSequence(deps: ShutdownDeps): () => Promise<void> {
	let running: Promise<void> | null = null
	return () => {
		if (running) return running
		// Long-running streams are the norm for this workload (up to 120s), so say
		// what we are waiting for instead of looking hung.
		log.info(`shutting down; draining in-flight requests (up to ${deps.timeoutMs}ms)…`)
		const force = setTimeout(() => {
			// log.error (not console.error) so the reason reaches the log file: the
			// record is enqueued synchronously, and installExitFlush's `unload`
			// handler drains it with flushLogsSync on the way out. A forced exit is
			// exactly the shutdown an operator needs a durable record of.
			log.error(`shutdown timed out after ${deps.timeoutMs}ms; forcing exit`, {
				hint: "Raise SHUTDOWN_TIMEOUT_MS if long responses are being cut off.",
			})
			deps.exit(1)
		}, deps.timeoutMs)

		// flush is bounded internally, but race it against a hard timeout so a
		// wedged filesystem can never prevent KV/SQLite from closing.
		const flushWithTimeout = () =>
			Promise.race([
				deps.flush(),
				new Promise<void>((_, reject) =>
					setTimeout(
						() => reject(new Error("flush timeout")),
						deps.flushTimeoutMs ?? SHUTDOWN_FLUSH_TIMEOUT_MS,
					)
				),
			])

		running = (async () => {
			deps.stopWorkers()
			await deps.drainServer().catch(() => {})
			await deps.disposePlugins?.().catch(() => {
				log.warn("plugin runtime disposal failed during shutdown")
			})
			await flushWithTimeout().catch(() => {})
			deps.closeStores()
			clearTimeout(force)
			deps.exit(0)
		})()
		return running
	}
}

async function main(): Promise<void> {
	const env = loadEnv({ forServing: true })
	// Warn before any I/O so a misconfiguration is visible even if a later step
	// (KV open, which fails closed by design) aborts startup.
	for (const warning of env.warnings) log.warn(warning)

	await Deno.mkdir(env.dataDir, { recursive: true })
	await Deno.chmod(env.dataDir, 0o700).catch(() => {})
	await initKv(env.kvPath)
	const pluginRestoreResults = await pluginLifecycle.restore()
	for (const result of pluginRestoreResults) {
		if (result.error) {
			log.warn("dynamic plugin restore failed", {
				plugin: result.id,
				error: result.error,
			})
		}
	}
	const settings = await getSettings()
	configureLogger({ path: env.logPath, maxBytes: (settings.logMaxMb ?? 10) * 1024 * 1024 })
	await initChatStore({ dbPath: env.sqlitePath, filesDir: env.filesDir })
	await Promise.all([
		Deno.chmod(env.kvPath, 0o600).catch(() => {}),
		Deno.chmod(env.sqlitePath, 0o600).catch(() => {}),
	])
	const proxyKeyCreated = await ensureProxyKey()

	const app = buildApp(env)

	// Background workers.
	const stopProbing = startProbeLoop()
	const stopSweeper = startRateLimitSweeper()
	const stopScheduler = startScheduler()

	// Bind before announcing: a port conflict must not print a summary claiming
	// an address we never got. Deno.serve binds synchronously and throws here.
	let server: Deno.HttpServer
	try {
		server = Deno.serve({
			hostname: env.host,
			port: env.port,
			// Suppress Deno's own listen line; the summary below supersedes it.
			onListen: () => {},
		}, app.fetch)
	} catch (err) {
		stopProbing()
		stopSweeper()
		stopScheduler()
		if (err instanceof Deno.errors.AddrInUse) {
			throw new Error(
				`port ${env.port} on ${env.host} is already in use. Stop the process using it, ` +
					`or start with a different PORT (for example PORT=8099).`,
				{ cause: err },
			)
		}
		if (err instanceof Deno.errors.AddrNotAvailable) {
			throw new Error(
				`cannot bind HOST="${env.host}": no local interface has that address. Use ` +
					`127.0.0.1 for local-only, or 0.0.0.0 for all interfaces.`,
				{ cause: err },
			)
		}
		throw err
	}

	log.info(`Heimdall listening on http://${env.host}:${env.port}`, { dataDir: env.dataDir })
	printStartupSummary(env, await countChannels(), proxyKeyCreated)

	const shutdown = createShutdownSequence({
		timeoutMs: env.shutdownTimeoutMs,
		stopWorkers: () => {
			stopProbing()
			stopSweeper()
			stopScheduler()
		},
		drainServer: () => server.shutdown(),
		disposePlugins: disposePluginRuntime,
		flush: async () => {
			// Counted work must not be lost on exit: stat increments are buffered per
			// date and committed by a single writer, so a burst can still be pending
			// after the last response was sent.
			await drainPendingStats().catch(() => {})
			await flushLogs()
		},
		closeStores: () => {
			closeOutboundHttpClients()
			closeChatStore()
			closeKv()
		},
		exit: (code) => Deno.exit(code),
	})
	// Deno on Windows only supports SIGINT/SIGBREAK; registering SIGTERM there
	// throws and would crash startup right after the port is bound.
	const signals: Deno.Signal[] = Deno.build.os === "windows"
		? ["SIGINT", "SIGBREAK"]
		: ["SIGINT", "SIGTERM"]
	for (const signal of signals) {
		try {
			Deno.addSignalListener(signal, shutdown)
		} catch (err) {
			log.warn(`could not register ${signal} handler`, { error: String(err) })
		}
	}
}

globalThis.addEventListener("unhandledrejection", (e) => {
	log.error("unhandled rejection", { reason: String(e.reason) })
})

if (import.meta.main) {
	main().catch((err) => {
		// A bad .env is an operator error, not a crash: print the actionable list
		// without a stack trace, which would only bury it.
		if (err instanceof EnvConfigError) {
			console.error(`\n${err.message}\n`)
		} else {
			console.error("startup failed:", err, err?.stack)
		}
		Deno.exit(1)
	})
}
