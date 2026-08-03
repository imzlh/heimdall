import { assert, assertEquals, assertStringIncludes } from "@std/assert"
import {
	boundText,
	getLogLevel,
	getLogSink,
	log,
	LOG_REDACTED,
	type LoggedError,
	type LogSinkRecord,
	MAX_LOG_MESSAGE_CHARS,
	MAX_LOG_STACK_CHARS,
	MAX_LOG_VALUE_CHARS,
	redactText,
	redactValues,
	setLogLevel,
	setLogSink,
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

Deno.test("redactText masks cookie and session credentials in free text", () => {
	// The credential the generic HTTP check-in plugin sends is a cookie, and the
	// text carrying it reaches email, so each of these shapes is a live leak.
	const leaks = [
		"Cookie: session=a1b2c3d4e5f6g7h8",
		"Cookie: PHPSESSID=9f8e7d6c5b4a3210zzzz",
		"Cookie: sessionid=abcdef1234567890",
		"Cookie: remember_me=zzzzyyyyxxxxwwww1234",
	]
	const values = [
		"a1b2c3d4e5f6g7h8",
		"9f8e7d6c5b4a3210zzzz",
		"abcdef1234567890",
		"zzzzyyyyxxxxwwww1234",
	]
	for (let i = 0; i < leaks.length; i++) {
		const masked = redactText(leaks[i])
		assertEquals(masked.includes(values[i]), false, leaks[i])
		assertStringIncludes(masked, LOG_REDACTED)
	}

	// The same identifiers outside a Cookie header — query strings, form bodies,
	// JSON — where no header name precedes them.
	for (
		const [text, secret] of [
			["PHPSESSID=9f8e7d6c5b4a3210zzzz", "9f8e7d6c5b4a3210zzzz"],
			["JSESSIONID=abcdef1234567890", "abcdef1234567890"],
			["sessionid: abcdef1234567890", "abcdef1234567890"],
			["remember-me=zzzzyyyyxxxxwwww1234", "zzzzyyyyxxxxwwww1234"],
			["?session=a1b2c3d4e5f6g7h8&page=2", "a1b2c3d4e5f6g7h8"],
			['{"cookie":"session=abc123456","url":"https://api.example.com"}', "abc123456"],
		]
	) {
		const masked = redactText(text)
		assertEquals(masked.includes(secret), false, text)
		assertStringIncludes(masked, LOG_REDACTED)
	}

	// Masking one cookie must not swallow the neighbouring diagnostics.
	assertStringIncludes(
		redactText('{"cookie":"session=abc123456","url":"https://api.example.com"}'),
		"https://api.example.com",
	)
	// The shapes already covered keep working.
	assertEquals(
		redactText("Authorization: Bearer abcdef0123456789").includes("abcdef0123456789"),
		false,
	)
	assertEquals(redactText("api_key=abcdef0123456789").includes("abcdef0123456789"), false)
})

Deno.test("session-shaped wording that is not a credential stays readable", () => {
	// `session` is an ordinary English word in operational prose, and a too-greedy
	// rule would blank the diagnostics an operator is reading the log for. Only
	// the assignment forms above are credentials.
	for (
		const innocuous of [
			"session: closed after 30s",
			"session established",
			"sessionCount=5",
			"sessionsActive=12",
			"totalTokens=1234 promptTokens=56 completionTokens=78",
			"cacheKey=models:ch_1",
			"processid=48122",
		]
	) {
		assertEquals(redactText(innocuous), innocuous, innocuous)
	}
})

Deno.test("log masks cookie-shaped meta keys that survive word splitting", () => {
	const { err } = captured((m) =>
		log.error(m, {
			// Each of these collapses to a single word, so the per-word secret list
			// cannot see it; they are matched as whole-key shapes instead.
			PHPSESSID: "9f8e7d6c5b4a3210zzzz",
			JSESSIONID: "abcdef1234567890",
			sessionid: "abcdef1234567890",
			remember_me: "zzzzyyyyxxxxwwww1234",
			rememberMe: "zzzzyyyyxxxxwwww1234",
			totalTokens: 1234,
		})
	)
	const line = err[0]
	for (const secret of ["9f8e7d6c5b4a3210zzzz", "abcdef1234567890", "zzzzyyyyxxxxwwww1234"]) {
		assertEquals(line.includes(secret), false, secret)
	}
	// The usage counters operators read the log for are untouched.
	assertStringIncludes(line, "totalTokens=1234")
})

Deno.test("redactValues masks a configured credential with no key name near it", () => {
	// A panel that echoes the bare cookie value defeats every pattern rule, and
	// the notification path cannot un-send the mail. The configured value is a
	// fact, so it is masked on sight.
	const cookie = "session=a1b2c3d4e5f6g7h8"
	const echoed = `签到成功 (welcome back, a1b2c3d4e5f6g7h8)`
	assertEquals(redactValues(echoed, ["a1b2c3d4e5f6g7h8"]).includes("a1b2c3d4e5f6g7h8"), false)
	assertStringIncludes(redactValues(echoed, ["a1b2c3d4e5f6g7h8"]), LOG_REDACTED)
	// Non-secret context survives, and the whole configured value matches too.
	const both = redactValues(`ok ${cookie} done`, [cookie])
	assertEquals(both, `ok ${LOG_REDACTED} done`)
	// No secrets configured is a no-op rather than a mask-everything.
	assertEquals(redactValues("plain text", []), "plain text")
	assertEquals(redactValues("plain text", [""]), "plain text")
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

/**
 * Sink tests restore the previously registered sink rather than clearing it:
 * the real file logger registers itself from `configureLogger`, and another test
 * file in the same suite may legitimately own it while these run.
 */
function withSink(sink: (record: LogSinkRecord) => void, run: (marker: string) => void): Captured {
	const previous = getLogSink()
	setLogSink(sink)
	try {
		return captured(run)
	} finally {
		setLogSink(previous)
	}
}

Deno.test("log forwards warn and error to a registered sink", () => {
	const records: LogSinkRecord[] = []
	const capture = withSink((r) => records.push(r), (m) => {
		log.warn(`${m} probe failed`, { channel: "ch_1" })
		log.error(`${m} unhandled rejection`, { errorId: "e_42" })
	})

	assertEquals(records.length, 2)
	assertEquals(records[0].level, "warn")
	assertStringIncludes(records[0].msg, "probe failed")
	assertEquals(records[0].meta?.channel, "ch_1")
	assertEquals(records[1].level, "error")
	// The errorId an admin caller is handed must be the one persisted.
	assertEquals(records[1].meta?.errorId, "e_42")
	// Console output is unaffected by the sink.
	assertEquals(capture.err.length, 2)
})

Deno.test("log forwards info to the sink but not debug", () => {
	const records: LogSinkRecord[] = []
	withSink((r) => records.push(r), (m) => {
		log.info(`${m} listening`)
		log.debug(`${m} verbose detail`)
	})
	assertEquals(records.map((r) => r.level), ["info"])
})

Deno.test("sink records carry redacted, JSON-serializable meta", () => {
	const records: LogSinkRecord[] = []
	withSink(
		(r) => records.push(r),
		(m) =>
			log.error(`${m} upstream rejected Bearer abcdef0123456789`, {
				apiKey: "sk-abcdef0123456789",
				totalTokens: 1234,
				error: new Error("connect refused"),
			}),
	)

	assertEquals(records.length, 1)
	const [record] = records
	assertEquals(record.msg.includes("abcdef0123456789"), false)
	assertStringIncludes(record.msg, LOG_REDACTED)
	assertEquals(record.meta?.apiKey, LOG_REDACTED)
	// Usage counters are not credentials.
	assertEquals(record.meta?.totalTokens, 1234)
	// An Error must survive as structured data, not "{}".
	const serialized = JSON.stringify(record.meta)
	assertStringIncludes(serialized, "connect refused")
	assertStringIncludes(serialized, "stack")
})

Deno.test("a throwing sink neither recurses nor reaches the caller", () => {
	let calls = 0
	const capture = withSink(() => {
		calls++
		throw new Error("disk full")
	}, (m) => {
		// Must not throw out of log.error.
		log.error(`${m} first`)
		log.error(`${m} second`)
	})
	// One call per record: the sink's own failure must not re-enter the sink.
	assertEquals(calls, 2)
	assertEquals(capture.err.length, 2)
})

Deno.test("a sink that logs re-entrantly is not called recursively", () => {
	let depth = 0
	let maxDepth = 0
	let calls = 0
	const capture = withSink((record) => {
		calls++
		depth++
		maxDepth = Math.max(maxDepth, depth)
		try {
			// A real sink reporting its own write failure looks exactly like this.
			log.error(`${record.msg} sink write failed`)
		} finally {
			depth--
		}
	}, (m) => log.error(`${m} original`))

	assertEquals(maxDepth, 1)
	assertEquals(calls, 1)
	// The re-entrant record still reaches the console.
	assertEquals(capture.err.length, 2)
})

Deno.test("log stays console-only when no sink is registered", () => {
	const previous = getLogSink()
	setLogSink(null)
	try {
		assertEquals(getLogSink(), null)
		const capture = captured((m) => {
			log.info(`${m} info`)
			log.warn(`${m} warn`)
			log.error(`${m} error`)
		})
		assertEquals(capture.out.length, 1)
		assertEquals(capture.err.length, 2)
	} finally {
		setLogSink(previous)
	}
})

Deno.test("a sink receives nothing for records below the log level", () => {
	const records: LogSinkRecord[] = []
	const original = getLogLevel()
	try {
		setLogLevel("error")
		withSink((r) => records.push(r), (m) => {
			log.info(`${m} dropped`)
			log.warn(`${m} dropped`)
			log.error(`${m} kept`)
		})
		assertEquals(records.map((r) => r.level), ["error"])
	} finally {
		setLogLevel(original)
	}
})

Deno.test("redactText and boundText expose the log's masking to other channels", () => {
	assertEquals(
		redactText("Authorization: Bearer abcdef0123456789").includes("abcdef0123456789"),
		false,
	)
	assertStringIncludes(redactText("api_key=abcdef0123456789"), LOG_REDACTED)
	assertEquals(redactText("nothing to hide"), "nothing to hide")

	assertEquals(boundText("short", 100), "short")
	const bounded = boundText("y".repeat(500), 100)
	assertStringIncludes(bounded, "(+400 chars)")
	assertEquals(bounded.startsWith("y".repeat(100)), true)
	// A secret must be masked before the cut, never half-exposed by it.
	const masked = boundText(`${"z".repeat(90)} sk-abcdef0123456789`, 200)
	assertEquals(masked.includes("sk-abcdef0123456789"), false)
	assertEquals(boundText("anything", 0), "")
})

Deno.test("redactValues ignores a secret too short to match usefully", () => {
	// Substring replacement of a one- or two-character credential blanks most of
	// the line, leaving a log that explains nothing about the failure it exists to
	// record. Such a value is not protectable this way; the key-name patterns still
	// cover it wherever it appears labelled.
	const line = "upstream returned 502 after 3 attempts on channel a"
	assertEquals(redactValues(line, ["a"]), line)
	assertEquals(redactValues(line, ["502"]), line)
	// A credential of real length is still masked everywhere it appears.
	const withSecret = "auth failed for s3cr3t-value and retried with s3cr3t-value"
	assertEquals(
		redactValues(withSecret, ["s3cr3t-value"]),
		"auth failed for [redacted] and retried with [redacted]",
	)
})
