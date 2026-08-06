import { join } from "node:path"
import { DEFAULT_DATA_DIR, DEFAULT_PORT } from "./constants.ts"
import { isLoopbackAddress } from "../util/auth.ts"

/**
 * Startup configuration: read the process environment once, validate it, and
 * fail loudly on anything ambiguous.
 *
 * The guiding rule is that a misconfigured gateway must never look like a
 * healthy one. Previously an invalid `PORT` silently became 8088 and `HOST` was
 * not checked at all, so the two most common first-run mistakes — a typo'd port
 * and an unintended public bind — surfaced only as "why is nothing on the port
 * I asked for" or, worse, not at all.
 *
 * Every rejection names the variable, echoes the offending value (except
 * credentials), states the accepted range, and says what to do about it.
 */

/** Minimum `ADMIN_TOKEN` length before we start warning about brute force. */
export const MIN_ADMIN_TOKEN_CHARS = 16
/** Default grace period for draining in-flight requests on shutdown. */
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 30_000
/** Upper bound accepted for `SHUTDOWN_TIMEOUT_MS`. */
export const MAX_SHUTDOWN_TIMEOUT_MS = 600_000
/** Below this, a drain deadline is almost certainly a mistake. */
const SUSPICIOUS_SHUTDOWN_TIMEOUT_MS = 1_000

/** Addresses that bind every interface, including public ones. */
const WILDCARD_HOSTS: ReadonlySet<string> = new Set(["0.0.0.0", "::", "0:0:0:0:0:0:0:0"])

/**
 * Lower-cased substrings that mark a value copied out of `.env.example` instead
 * of a real credential.
 *
 * A search API key is an opaque random token, so an English word such as
 * "replace" inside one is near-certain evidence that the line was uncommented
 * without being edited. Matching on intent like this rather than on the exact
 * documented placeholder keeps the check working when that placeholder is
 * reworded, and still catches the hand-written variants operators reach for.
 */
const PLACEHOLDER_MARKERS: readonly string[] = [
	"replace",
	"your-key",
	"your_key",
	"yourkey",
	"changeme",
	"xxxx",
]

const HOSTNAME_PATTERN = /^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$/
const IPV6_PATTERN = /^[0-9A-Fa-f:.]+(%[A-Za-z0-9._-]+)?$/

/**
 * How the control plane (admin API + UI) is actually protected.
 *   - `token`    — `ADMIN_TOKEN` is set; requests are authenticated.
 *   - `loopback` — no token, but the listener is loopback-only, so the kernel
 *                  is the boundary. This is the safe default.
 *   - `insecure` — no token on a non-loopback bind. Operator opted in via
 *                  `ALLOW_INSECURE_ADMIN`; remote admin calls still get 403.
 */
export type AdminProtection = "token" | "loopback" | "insecure"

/** Fully-resolved runtime environment derived from process env vars. */
export interface Env {
	/** Base directory for all persisted state. */
	dataDir: string
	/** HTTP listen port. */
	port: number
	/** HTTP listen address. Defaults to loopback so optional auth is safe by default. */
	host: string
	/** Deno KV database path. */
	kvPath: string
	/** Plain-text application log path. */
	logPath: string
	/** SQLite database path for conversation history. */
	sqlitePath: string
	/** Filesystem directory for chat uploads and generated assets. */
	filesDir: string
	/**
	 * Optional admin bearer token. When set, the admin API requires it.
	 * FIX: the legacy admin API had no built-in auth and relied entirely on an
	 * external reverse proxy. When unset we log a loud warning at startup.
	 */
	adminToken?: string
	/**
	 * Optional Tavily API key enabling web search for the chat assistant.
	 * SECRET: never printed to the log or the startup banner, and never echoed in
	 * a diagnostic — only its presence and shape are ever described.
	 *
	 * Absent means search is off unless an operator turns on the scraped fallback
	 * in Settings.
	 */
	tavilyApiKey?: string
}

/**
 * `Env` plus the startup-only diagnostics the entrypoint needs to print a
 * useful banner and to decide whether serving is safe. Kept separate from `Env`
 * so consumers that only need paths (for example the migrate script) are not
 * coupled to listener/security metadata.
 */
export interface LoadedEnv extends Env {
	/** True when `host` resolves to the local machine only. */
	hostIsLoopback: boolean
	/** True when `host` binds every interface (`0.0.0.0` / `::`). */
	hostIsWildcard: boolean
	/** Effective control-plane protection, for the startup summary. */
	adminProtection: AdminProtection
	/** Grace period for draining in-flight requests during shutdown. */
	shutdownTimeoutMs: number
	/**
	 * Non-fatal configuration concerns, worst-first. Returned rather than logged
	 * so `loadEnv` stays pure and unit-testable; the entrypoint prints them.
	 */
	warnings: readonly string[]
}

/**
 * One or more environment variables are unusable. Carries the individual
 * problems so the entrypoint can print them all at once — an operator fixing a
 * fresh `.env` should not have to restart five times to find five typos.
 */
export class EnvConfigError extends Error {
	readonly problems: readonly string[]

	constructor(problems: readonly string[]) {
		super(
			[
				`invalid environment configuration (${problems.length} problem${
					problems.length === 1 ? "" : "s"
				}):`,
				...problems.map((p) => `  - ${p}`),
				"",
				"See .env.example for every supported variable and its default.",
			].join("\n"),
		)
		this.name = "EnvConfigError"
		this.problems = problems
	}
}

/** Mutable collector so one pass can report every problem it finds. */
interface Diagnostics {
	problems: string[]
	warnings: string[]
}

function readStr(name: string, fallback?: string): string | undefined {
	const raw = Deno.env.get(name)
	return raw === undefined || raw === "" ? fallback : raw
}

function readPort(diag: Diagnostics): number {
	const raw = readStr("PORT")
	if (!raw) return DEFAULT_PORT
	const trimmed = raw.trim()
	// Number("") is 0 and Number(" 80 ") is 80, so require digits explicitly:
	// "80abc" or "8.5" must be rejected, not silently coerced.
	const n = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN
	if (!Number.isInteger(n) || n < 1 || n > 65535) {
		diag.problems.push(
			`PORT="${raw}" is not a valid TCP port. Expected an integer from 1 to 65535 ` +
				`(default ${DEFAULT_PORT}). Fix PORT in your environment or .env file.`,
		)
		return DEFAULT_PORT
	}
	if (n < 1024 && Deno.build.os !== "windows") {
		diag.warnings.push(
			`PORT=${n} is privileged; binding it needs root or CAP_NET_BIND_SERVICE. ` +
				`Prefer a port above 1024 with a reverse proxy in front.`,
		)
	}
	return n
}

function readHost(diag: Diagnostics): string {
	const raw = readStr("HOST", "127.0.0.1") as string
	const host = raw.trim()
	const reject = (reason: string, hint: string): string => {
		diag.problems.push(`HOST="${raw}" ${reason}. ${hint}`)
		return "127.0.0.1"
	}

	if (!host) {
		return reject(
			"is empty or whitespace",
			'Expected an IP or hostname, for example "127.0.0.1" (local only) or "0.0.0.0" (all interfaces).',
		)
	}
	if (/\s/.test(host)) {
		return reject("contains whitespace", 'Expected a bare address, for example "127.0.0.1".')
	}
	if (host.includes("://") || host.includes("/") || host.includes("@")) {
		return reject(
			"looks like a URL, not a listen address",
			'Expected a bare host such as "0.0.0.0" — no scheme, path, or credentials.',
		)
	}

	// Bracketed IPv6 (`[::1]`) is accepted and unwrapped; Deno.serve wants the
	// bare address.
	const bracketed = host.startsWith("[") && host.endsWith("]")
	const bare = bracketed ? host.slice(1, -1) : host
	if (!bare) {
		return reject("has empty brackets", 'Expected an IPv6 address such as "[::1]" or "::1".')
	}

	const colons = (bare.match(/:/g) ?? []).length
	if (!bracketed && colons === 1) {
		return reject(
			"must not include a port",
			`Set the port separately via PORT. For example HOST="${bare.split(":")[0]}" and PORT=${
				bare.split(":")[1] || DEFAULT_PORT
			}.`,
		)
	}
	const looksIpv6 = bracketed || colons >= 2
	if (looksIpv6 ? !IPV6_PATTERN.test(bare) : !HOSTNAME_PATTERN.test(bare)) {
		return reject(
			"is not a valid IP address or hostname",
			'Expected something like "127.0.0.1", "::1", "0.0.0.0", or "gateway.internal".',
		)
	}
	return bare
}

function readAdminToken(diag: Diagnostics): string | undefined {
	const raw = Deno.env.get("ADMIN_TOKEN")
	if (raw === undefined || raw === "") return undefined
	// Deliberately not trimmed: the token is compared verbatim, so silently
	// changing it would make a "correct" token fail authentication. Warn instead.
	if (raw !== raw.trim()) {
		diag.warnings.push(
			"ADMIN_TOKEN has leading or trailing whitespace, which is part of the secret and " +
				"must be sent by clients too. Remove the padding unless it is intentional " +
				"(quote the value in .env to make it explicit).",
		)
	}
	if (raw.length < MIN_ADMIN_TOKEN_CHARS) {
		diag.warnings.push(
			`ADMIN_TOKEN is only ${raw.length} characters; at least ${MIN_ADMIN_TOKEN_CHARS} are ` +
				`recommended because the admin API is a full control plane and short tokens are ` +
				`guessable. Generate one with: deno eval "console.log(crypto.randomUUID().replace(/-/g,''))"`,
		)
	}
	return raw
}

/**
 * Resolve `TAVILY_API_KEY` to the exact string the search backend should send.
 *
 * Trimming is safe here, unlike `ADMIN_TOKEN`: this key travels as a field in a
 * JSON request body rather than being compared verbatim against a value a client
 * supplies, so padding can never be part of the real credential and removing it
 * only prevents an authentication failure. `readStr` is bypassed so this stays a
 * single definition of the resolved value, shared by startup validation and
 * {@link searchApiKey}.
 *
 * Returns undefined for unset, empty, or whitespace-only values so that
 * "configured" and "usable" are the same condition everywhere downstream.
 */
function resolveSearchApiKey(): string | undefined {
	let raw: string | undefined
	try {
		raw = Deno.env.get("TAVILY_API_KEY")
	} catch {
		// Env access can be withheld (a test with narrowed permissions, or a
		// hardened deployment). Search is optional, so degrade to "not configured"
		// rather than taking down a request path that works without it.
		return undefined
	}
	if (raw === undefined) return undefined
	const trimmed = raw.trim()
	return trimmed === "" ? undefined : trimmed
}

/**
 * The resolved search API key, or undefined when search is not configured.
 *
 * Safe to call before — or entirely without — {@link loadEnv}: it reads the
 * environment directly and never throws, which keeps chat construction working
 * on paths that never load startup config. Validation of the same value happens
 * once in `loadEnv`, so an operator who does load env still gets every warning
 * at startup instead of per request.
 */
export function searchApiKey(): string | undefined {
	return resolveSearchApiKey()
}

function readSearchApiKey(diag: Diagnostics): string | undefined {
	const raw = Deno.env.get("TAVILY_API_KEY")
	if (raw === undefined || raw === "") return undefined
	const key = resolveSearchApiKey()
	if (key === undefined) {
		diag.warnings.push(
			"TAVILY_API_KEY is only whitespace and was treated as unset, so web search is off " +
				"unless you enable the scraped fallback in Settings. Remove the variable or give " +
				"it a real key.",
		)
		return undefined
	}
	// Padding is nearly always an accident in a .env line, and trimming it away in
	// silence would hide the typo that produced it.
	if (raw !== key) {
		diag.warnings.push(
			"TAVILY_API_KEY has leading or trailing whitespace, which is ignored when the key is " +
				"sent upstream. Remove the padding so the value in .env is exactly the key " +
				"(quote it if the spacing is intentional).",
		)
	}
	const lowered = key.toLowerCase()
	if (PLACEHOLDER_MARKERS.some((marker) => lowered.includes(marker))) {
		// Without this, an unedited placeholder is a syntactically valid string that
		// switches search on and then fails every upstream call as denied — which
		// surfaces only as an assistant that appears to refuse to search.
		diag.warnings.push(
			"TAVILY_API_KEY looks like the example placeholder rather than a real key. Tavily " +
				"will reject it and every search will fail. Copy your key from " +
				"https://tavily.com, or comment the variable out to leave search off.",
		)
	} else if (/\s/.test(key)) {
		// Interior whitespace survives trimming and usually means a wrapped or
		// partially pasted line, which fails upstream exactly like a typo.
		diag.warnings.push(
			"TAVILY_API_KEY contains whitespace inside the value, which suggests it was pasted " +
				"across a line break. Check that it is the whole key on one line.",
		)
	}
	// No format or length check beyond this: the provider's key format is not
	// something this repo should assume, and rejecting a valid key an operator
	// really holds is a worse failure than staying quiet about an odd-looking one.
	return key
}

function readShutdownTimeout(diag: Diagnostics): number {
	const raw = readStr("SHUTDOWN_TIMEOUT_MS")
	if (!raw) return DEFAULT_SHUTDOWN_TIMEOUT_MS
	const trimmed = raw.trim()
	const n = /^\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN
	if (!Number.isInteger(n) || n < 1 || n > MAX_SHUTDOWN_TIMEOUT_MS) {
		diag.problems.push(
			`SHUTDOWN_TIMEOUT_MS="${raw}" is not a valid drain deadline. Expected an integer from ` +
				`1 to ${MAX_SHUTDOWN_TIMEOUT_MS} milliseconds (default ${DEFAULT_SHUTDOWN_TIMEOUT_MS}).`,
		)
		return DEFAULT_SHUTDOWN_TIMEOUT_MS
	}
	if (n < SUSPICIOUS_SHUTDOWN_TIMEOUT_MS) {
		diag.warnings.push(
			`SHUTDOWN_TIMEOUT_MS=${n} is shorter than a second, so in-flight responses will be ` +
				`cut off on restart. Upstream streaming allows up to 120000ms per request.`,
		)
	}
	return n
}

function readBoolFlag(name: string, diag: Diagnostics): boolean {
	const raw = readStr(name)
	if (!raw) return false
	const value = raw.trim().toLowerCase()
	if (["1", "true", "yes", "on"].includes(value)) return true
	if (["0", "false", "no", "off"].includes(value)) return false
	diag.warnings.push(
		`${name}="${raw}" is not a recognized boolean and was treated as false. ` +
			`Use 1 or 0.`,
	)
	return false
}

/**
 * Classify control-plane protection and record the operator-facing warning for
 * the dangerous combination (public bind + no token).
 *
 * `enforce` is false for non-serving callers (for example the migrate script),
 * which must not be blocked by a listener policy they never act on.
 */
function resolveAdminProtection(
	host: string,
	hostIsLoopback: boolean,
	adminToken: string | undefined,
	allowInsecure: boolean,
	enforce: boolean,
	diag: Diagnostics,
): AdminProtection {
	if (adminToken) return "token"
	if (hostIsLoopback) return "loopback"
	if (!enforce) return "insecure"
	if (!allowInsecure) {
		diag.problems.push(
			`HOST="${host}" is not loopback but ADMIN_TOKEN is unset. Without a token the admin ` +
				`API can only authorize callers by peer address, so every remote request — ` +
				`including your own browser — is rejected with 403, while the port is still ` +
				`reachable by anyone who can route to it. Set a strong ADMIN_TOKEN (recommended), ` +
				`or bind HOST=127.0.0.1 and use a reverse proxy / SSH tunnel. To start anyway, ` +
				`set ALLOW_INSECURE_ADMIN=1.`,
		)
		return "insecure"
	}
	diag.warnings.push(
		`INSECURE: listening on non-loopback HOST="${host}" with no ADMIN_TOKEN ` +
			`(ALLOW_INSECURE_ADMIN=1). The admin API falls back to peer-address checks, so remote ` +
			`admin/UI requests will be refused with 403 and only local access works. Anyone who ` +
			`can reach this port also reaches the public gateway routes. Set ADMIN_TOKEN.`,
	)
	return "insecure"
}

/** Options for {@link loadEnv}. */
export interface LoadEnvOptions {
	/**
	 * Enforce listener security policy — currently: refuse a non-loopback bind
	 * that has no `ADMIN_TOKEN` unless `ALLOW_INSECURE_ADMIN` is set.
	 *
	 * Only the server entrypoint passes true. Tools such as `scripts/migrate.ts`
	 * call `loadEnv()` purely to resolve `kvPath` and must keep working on a host
	 * configured for a public bind, since they open no socket.
	 */
	forServing?: boolean
}

/**
 * Read and validate the environment once at startup.
 *
 * Throws {@link EnvConfigError} listing every unusable variable at once.
 * Malformed values (`PORT`, `HOST`, `SHUTDOWN_TIMEOUT_MS`) are always fatal;
 * the public-bind-without-token gate applies only when `forServing` is set.
 */
export function loadEnv(options: LoadEnvOptions = {}): LoadedEnv {
	const diag: Diagnostics = { problems: [], warnings: [] }

	const dataDirRaw = readStr("DATA_DIR", DEFAULT_DATA_DIR) as string
	const dataDir = dataDirRaw.trim() || DEFAULT_DATA_DIR
	if (!dataDirRaw.trim()) {
		diag.problems.push(
			`DATA_DIR="${dataDirRaw}" is empty or whitespace. Expected a writable directory path ` +
				`(default "${DEFAULT_DATA_DIR}").`,
		)
	}

	const port = readPort(diag)
	const host = readHost(diag)
	const adminToken = readAdminToken(diag)
	const tavilyApiKey = readSearchApiKey(diag)
	const shutdownTimeoutMs = readShutdownTimeout(diag)
	const allowInsecureAdmin = readBoolFlag("ALLOW_INSECURE_ADMIN", diag)

	const hostIsWildcard = WILDCARD_HOSTS.has(host.toLowerCase())
	// A wildcard bind reaches public interfaces, so it is never "loopback" for
	// security purposes even though 127.0.0.1 is among the addresses it serves.
	const hostIsLoopback = !hostIsWildcard && isLoopbackAddress(host)
	const adminProtection = resolveAdminProtection(
		host,
		hostIsLoopback,
		adminToken,
		allowInsecureAdmin,
		options.forServing === true,
		diag,
	)

	if (diag.problems.length > 0) throw new EnvConfigError(diag.problems)

	return {
		dataDir,
		port,
		host,
		kvPath: readStr("KV_PATH", join(dataDir, "heimdall.db")) as string,
		logPath: readStr("LOG_PATH", join(dataDir, "heimdall.log")) as string,
		sqlitePath: join(dataDir, "conversations.sqlite3"),
		filesDir: join(dataDir, "files"),
		adminToken,
		tavilyApiKey,
		hostIsLoopback,
		hostIsWildcard,
		adminProtection,
		shutdownTimeoutMs,
		warnings: diag.warnings,
	}
}
