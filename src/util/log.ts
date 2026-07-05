/** Minimal logger — human-readable output, not JSON blobs. */

export type LogLevel = "debug" | "info" | "warn" | "error"

type Meta = Record<string, unknown>

const LEVEL_TAG: Record<LogLevel, string> = {
	debug: "DBG",
	info:  "INF",
	warn:  "WRN",
	error: "ERR",
}

function emit(level: LogLevel, msg: string, meta?: Meta): void {
	const ts = new Date().toISOString().replace("T", " ").slice(0, 23)
	const tag = LEVEL_TAG[level]
	const metaPart = meta && Object.keys(meta).length
		? " " + Object.entries(meta).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(" ")
		: ""
	const line = `[${ts}] ${tag}  ${msg}${metaPart}`
	if (level === "error" || level === "warn") console.error(line)
	else console.log(line)
}

export const log = {
	debug: (msg: string, meta?: Meta) => emit("debug", msg, meta),
	info:  (msg: string, meta?: Meta) => emit("info",  msg, meta),
	warn:  (msg: string, meta?: Meta) => emit("warn",  msg, meta),
	error: (msg: string, meta?: Meta) => emit("error", msg, meta),
}
