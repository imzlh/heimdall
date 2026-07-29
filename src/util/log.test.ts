import { assert, assertEquals, assertStringIncludes } from "@std/assert"
import {
	getLogLevel,
	log,
	LOG_REDACTED,
	type LoggedError,
	MAX_LOG_MESSAGE_CHARS,
	MAX_LOG_STACK_CHARS,
	MAX_LOG_VALUE_CHARS,
	setLogLevel,
	summarizeError,
} from "./log.ts"

/**
 * Console capture has to be isolated: background work from other tests (probe
 * loops, notification retries, the file logger's drop reporter) also writes to
 * the console, and exact-count assertions against a shared buffer would flake
 * depending on test order. Every capture therefore tags its own messages and
 * keeps only matching lines, forwarding everything else to the real console.
 */
let markerSeq = 0

interface Captured {
	marker: string
	out: string[]
	err: string[]
	all: string[]
}

function captured(run: (marker: string) => void): Captured {
	const marker = `logtest-${(markerSeq++).toString(36)}-${crypto.randomUUID().slice(0, 8)}`
	const out: string[] = []
	const err: string[] = []
	const origLog = console.log
	const origError = console.error
	console.log = (...args: unknown[]) => {
		const line = args.map(String).join(" ")
		if (line.includes(marker)) out.push(line)
		else origLog(...args)
	}
	console.error = (...args: unknown[]) => {
		const line = args.map(String).join(" ")
		if (line.includes(marker)) err.push(line)
		else origError(...args)
	}
	try {
		run(marker)
	} finally {
		console.log = origLog
		console.error = origError
	}
	return { marker, out, err, all: [...out, ...err] }
}

function asError(value: LoggedError | string): LoggedError {
	assert(typeof value !== "string", "expected a structured error summary")
	return value
}

Deno.test("log routes warn and error to stderr and keeps info on stdout", () => {
	const info = captured((m) => log.info(m))
	assertEquals(info.err.length, 0)
	assertEquals(info.out.length, 1)
	assertStringIncludes(info.out[0], `INF  ${info.marker}`)

	const warned = captured((m) => log.warn(m))
	assertEquals(warned.out.length, 0)
	assertEquals(warned.err.length, 1)
	assertStringIncludes(warned.err[0], `WRN  ${warned.marker}`)

	const failed = captured((m) => log.error(m))
	assertEquals(failed.out.length, 0)
	assertStringIncludes(failed.err[0], `ERR  ${failed.marker}`)

	const debugged = captured((m) => log.debug(m))
	assertEquals(debugged.err.length, 0)
	assertStringIncludes(debugged.out[0], `DBG  ${debugged.marker}`)
})

Deno.test("log renders an Error in meta instead of an empty object", () => {
	// JSON.stringify(new Error("x")) is "{}", so the naive formatter dropped
	// every error it was given. The name/message/stack must survive.
	const { err } = captured((m) => log.error(m, { error: new Error("connect refused") }))
	const line = err[0]
	assertStringIncludes(line, "connect refused")
	assertStringIncludes(line, "Error")
	assertStringIncludes(line, "stack")
	assertEquals(line.includes("error={}"), false)
})

Deno.test("summarizeError keeps a bounded stack without duplicating the header", () => {
	const error = new Error("boom")
	const summary = asError(summarizeError(error))
	assertEquals(summary.name, "Error")
	assertEquals(summary.message, "boom")
	assert(summary.stack !== undefined)
	// name/message are separate fields; the stack must not repeat them.
	assertEquals(summary.stack!.startsWith("Error: boom"), false)
	assertStringIncludes(summary.stack!, "log.test.ts")
	assert(summary.stack!.length <= MAX_LOG_STACK_CHARS + 32)
})

Deno.test("summarizeError follows a cause chain and bounds its depth", () => {
	const root = new Error("root cause")
	const mid = new Error("middle", { cause: root })
	const top = new Error("top", { cause: mid })
	const summary = asError(summarizeError(top))
	const first = asError(summary.cause!)
	assertEquals(first.message, "middle")
	assertEquals(asError(first.cause!).message, "root cause")

	// Deeper than MAX_LOG_CAUSE_DEPTH must terminate, not recurse forever.
	let deep = new Error("level0")
	for (let i = 1; i < 12; i++) deep = new Error(`level${i}`, { cause: deep })
	let node = asError(summarizeError(deep))
	let hops = 0
	while (node.cause !== undefined && typeof node.cause !== "string") {
		node = asError(node.cause)
		hops++
		assert(hops < 10, "cause chain did not terminate")
	}
	assertEquals(node.cause, "[cause chain truncated]")
})

Deno.test("summarizeError survives a circular cause and non-Error throws", () => {
	const a = new Error("a")
	const b = new Error("b", { cause: a })
	;(a as { cause?: unknown }).cause = b
	const summary = asError(summarizeError(a))
	const cause = asError(summary.cause!)
	assertEquals(cause.message, "b")
	assertEquals(cause.cause, "[circular]")

	assertEquals(summarizeError("plain string"), "plain string")
	assertEquals(summarizeError(42), "42")
	assertEquals(summarizeError(null), "null")
	assertEquals(summarizeError({ weird: true }), "[object Object]")
})

Deno.test("log redacts credential-shaped keys but keeps token usage counters", () => {
	const { err } = captured((m) =>
		log.error(m, {
			apiKey: "sk-abcdef0123456789",
			api_key: "sk-abcdef0123456789",
			Authorization: "Bearer abcdef0123456789",
			cookie: "session=abc123456",
			password: "hunter22",
			pluginExtra: { userPassword: "s3cret-value", endpoint: "https://api.example.com" },
			// Usage counters must not be mistaken for credentials.
			totalTokens: 1234,
			promptTokens: 56,
			completionTokens: 78,
			cacheKey: "models:ch_1",
			channelId: "ch_1",
		})
	)
	const line = err[0]
	assertEquals(line.includes("sk-abcdef0123456789"), false)
	assertEquals(line.includes("hunter22"), false)
	assertEquals(line.includes("s3cret-value"), false)
	assertEquals(line.includes("abc123456"), false)
	assertStringIncludes(line, LOG_REDACTED)
	// Non-secret diagnostics survive.
	assertStringIncludes(line, "totalTokens=1234")
	assertStringIncludes(line, "promptTokens=56")
	assertStringIncludes(line, "completionTokens=78")
	assertStringIncludes(line, 'cacheKey="models:ch_1"')
	assertStringIncludes(line, 'channelId="ch_1"')
	assertStringIncludes(line, "https://api.example.com")
})

Deno.test("log redacts credential shapes embedded in free text", () => {
	const { err } = captured((m) =>
		log.error(`${m} upstream said: Authorization: Bearer abcdef0123456789 rejected`, {
			url: "https://api.example.com/v1/chat?api_key=abcdef0123456789",
			detail: "sk-live_abcdef0123456789 is invalid",
		})
	)
	const line = err[0]
	assertEquals(line.includes("abcdef0123456789"), false)
	assertStringIncludes(line, LOG_REDACTED)
})

Deno.test("log bounds oversized messages and values", () => {
	const huge = "x".repeat(20_000)
	const capture = captured((m) => log.error(`${m} ${huge}`, { body: huge }))
	const line = capture.err[0]
	assert(line.length < 4_000, `log line was not bounded: ${line.length}`)
	// The message budget and the per-value budget are separate.
	const messageLength = capture.marker.length + 1 + huge.length
	assertStringIncludes(line, `(+${messageLength - MAX_LOG_MESSAGE_CHARS} chars)`)
	assertStringIncludes(line, `(+${huge.length - MAX_LOG_VALUE_CHARS} chars)`)
	assertEquals(line.includes("x".repeat(MAX_LOG_MESSAGE_CHARS + 1)), false)
})

Deno.test("log bounds wide and deep meta structures", () => {
	const wide: Record<string, unknown> = {}
	for (let i = 0; i < 100; i++) wide[`k${i}`] = i
	const deep: Record<string, unknown> = {}
	let node = deep
	for (let i = 0; i < 12; i++) {
		node.next = {}
		node = node.next as Record<string, unknown>
	}
	const { err } = captured((m) =>
		log.error(m, { wide, deep, list: Array.from({ length: 200 }, (_, i) => i) })
	)
	const line = err[0]
	assertStringIncludes(line, "_omitted")
	assertStringIncludes(line, "[truncated]")
	assertStringIncludes(line, "more]")
})

Deno.test("log never throws on hostile or unserializable meta", () => {
	const circular: Record<string, unknown> = { name: "root" }
	circular.self = circular
	const hostile = {
		get boom() {
			throw new Error("hostile getter")
		},
	}

	const first = captured((m) => log.error(m, { circular }))
	assertStringIncludes(first.err[0], "[circular]")

	// A throwing getter must be contained, not propagated to the caller.
	const second = captured((m) => log.error(m, { hostile }))
	assertEquals(second.err.length, 1)

	const third = captured((m) =>
		log.info(m, { size: 9_007_199_254_740_993n, when: new Date(0), fn: () => {} })
	)
	assertStringIncludes(third.out[0], "9007199254740993n")
	assertStringIncludes(third.out[0], "1970-01-01T00:00:00.000Z")
	assertStringIncludes(third.out[0], "[function]")

	const fourth = captured((m) => log.info(m, { ratio: Number.NaN, max: Infinity }))
	assertStringIncludes(fourth.out[0], '"NaN"')
	assertStringIncludes(fourth.out[0], '"Infinity"')
})

Deno.test("log level gating drops records below the configured level", () => {
	const original = getLogLevel()
	try {
		setLogLevel("warn")
		assertEquals(getLogLevel(), "warn")
		const quiet = captured((m) => {
			log.debug(`${m} dropped`)
			log.info(`${m} dropped`)
		})
		assertEquals(quiet.all.length, 0)

		const loud = captured((m) => {
			log.warn(`${m} kept`)
			log.error(`${m} kept`)
		})
		assertEquals(loud.err.length, 2)
	} finally {
		setLogLevel(original)
	}
	// The default level must be restored for the rest of the suite.
	assertEquals(getLogLevel(), original)
})

Deno.test("log emits an ISO-like timestamp and a level tag in a stable layout", () => {
	const capture = captured((m) => log.info(m, { a: 1 }))
	// [YYYY-MM-DD HH:MM:SS.mmm] TAG  message key=value
	const pattern = new RegExp(
		`^\\[\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}\\.\\d{3}\\] INF {2}${capture.marker} a=1$`,
	)
	assert(pattern.test(capture.out[0]), `unexpected layout: ${capture.out[0]}`)
})
