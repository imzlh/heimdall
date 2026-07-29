import { DEFAULT_DATA_DIR, DEFAULT_PORT } from "./constants.ts"

/** Fully-resolved runtime environment derived from process env vars. */
export interface Env {
	/** Base directory for all persisted state. */
	dataDir: string
	/** HTTP listen port. */
	port: number
	/** Deno KV database path. */
	kvPath: string
	/** Plain-text application log path. */
	logPath: string
	/** SQLite database path for conversation history. */
	sqlitePath: string
	/**
	 * Optional admin bearer token. When set, the admin API requires it.
	 * FIX: the legacy admin API had no built-in auth and relied entirely on an
	 * external reverse proxy. When unset we log a loud warning at startup.
	 */
	adminToken?: string
}

function readStr(name: string, fallback?: string): string | undefined {
	const raw = Deno.env.get(name)
	return raw === undefined || raw === "" ? fallback : raw
}

function readPort(): number {
	const raw = readStr("PORT")
	if (!raw) return DEFAULT_PORT
	const n = Number(raw)
	return Number.isInteger(n) && n > 0 && n < 65536 ? n : DEFAULT_PORT
}

/** Read and validate the environment once at startup. */
export function loadEnv(): Env {
	const dataDir = readStr("DATA_DIR", DEFAULT_DATA_DIR) as string
	return {
		dataDir,
		port: readPort(),
		kvPath: `${dataDir}/heimdall.db`,
		logPath: `${dataDir}/heimdall.log`,
		sqlitePath: `${dataDir}/conversations.sqlite3`,
		adminToken: readStr("ADMIN_TOKEN"),
	}
}
