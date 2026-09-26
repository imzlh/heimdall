import { assert, assertEquals, assertStringIncludes, assertThrows } from "@std/assert"
import { join } from "node:path"
import {
	DEFAULT_SHUTDOWN_TIMEOUT_MS,
	EnvConfigError,
	loadEnv,
	MAX_SHUTDOWN_TIMEOUT_MS,
	MIN_ADMIN_TOKEN_CHARS,
	searchApiKey,
} from "./env.ts"
import { DEFAULT_DATA_DIR, DEFAULT_PORT } from "./constants.ts"

/**
 * Every variable `loadEnv` reads. Tests clear all of them so an ambient value in
 * the developer's shell cannot change an assertion.
 */
const MANAGED = [
	"DATA_DIR",
	"PORT",
	"HOST",
	"KV_PATH",
	"LOG_PATH",
	"ADMIN_TOKEN",
	"TAVILY_API_KEY",
	"SHUTDOWN_TIMEOUT_MS",
	"ALLOW_INSECURE_ADMIN",
] as const

function withEnv<T>(overrides: Partial<Record<typeof MANAGED[number], string>>, fn: () => T): T {
	const saved = new Map<string, string | undefined>()
	for (const name of MANAGED) {
		saved.set(name, Deno.env.get(name))
		Deno.env.delete(name)
	}
	try {
		for (const [name, value] of Object.entries(overrides)) Deno.env.set(name, value)
		return fn()
	} finally {
		for (const [name, value] of saved) {
			if (value === undefined) Deno.env.delete(name)
			else Deno.env.set(name, value)
		}
	}
}

/** Assert that loading throws `EnvConfigError` and return the problem text. */
function loadError(
	overrides: Partial<Record<typeof MANAGED[number], string>>,
	forServing = true,
): string {
	return withEnv(overrides, () => {
		const error = assertThrows(
			() => loadEnv({ forServing }),
			EnvConfigError,
		)
		return error.message
	})
}

function separator(): string {
	return Deno.build.os === "windows" ? "\\" : "/"
}

Deno.test({
	name: "loadEnv supports an independent KV path and platform-native data paths",
	permissions: { env: true },
	fn: () => {
		withEnv({ DATA_DIR: "runtime-data", KV_PATH: ":memory:" }, () => {
			const env = loadEnv()
			assertEquals(env.kvPath, ":memory:")
			assertEquals(env.logPath, `runtime-data${separator()}heimdall.log`)
			assertEquals(env.sqlitePath, `runtime-data${separator()}conversations.sqlite3`)
			assertEquals(env.filesDir, `runtime-data${separator()}files`)
		})
	},
})

Deno.test({
	name: "loadEnv defaults to a loopback bind with no warnings",
	permissions: { env: true },
	fn: () => {
		withEnv({}, () => {
			const env = loadEnv({ forServing: true })
			assertEquals(env.port, DEFAULT_PORT)
			assertEquals(env.host, "127.0.0.1")
			assertEquals(env.dataDir, DEFAULT_DATA_DIR)
			assertEquals(env.hostIsLoopback, true)
			assertEquals(env.hostIsWildcard, false)
			assertEquals(env.adminProtection, "loopback")
			assertEquals(env.shutdownTimeoutMs, DEFAULT_SHUTDOWN_TIMEOUT_MS)
			assertEquals(env.warnings, [])
			assertEquals(env.kvPath, join(DEFAULT_DATA_DIR, "heimdall.db"))
		})
	},
})

Deno.test({
	name: "loadEnv keeps the shutdown drain longer than a truncating default",
	permissions: { env: true },
	fn: () => {
		// Regression guard: 3s cut off streaming responses, which are allowed 120s.
		assert(
			DEFAULT_SHUTDOWN_TIMEOUT_MS >= 30_000,
			`default drain ${DEFAULT_SHUTDOWN_TIMEOUT_MS}ms is too short for long responses`,
		)
	},
})

// ---------------------------------------------------------------------------
// PORT
// ---------------------------------------------------------------------------

Deno.test({
	name: "loadEnv rejects a non-numeric or out-of-range PORT instead of silently defaulting",
	permissions: { env: true },
	fn: () => {
		for (const value of ["abc", "8.5", "8088abc", "0", "-1", "65536", "99999", " "]) {
			const message = loadError({ PORT: value })
			assertStringIncludes(message, "PORT")
			assertStringIncludes(message, "1 to 65535")
		}
	},
})

Deno.test({
	name: "loadEnv accepts a valid PORT and tolerates surrounding whitespace",
	permissions: { env: true },
	fn: () => {
		withEnv({ PORT: "9090" }, () => assertEquals(loadEnv().port, 9090))
		withEnv({ PORT: " 9091 " }, () => assertEquals(loadEnv().port, 9091))
		withEnv({ PORT: "65535" }, () => assertEquals(loadEnv().port, 65535))
		withEnv({ PORT: "1" }, () => {
			// Privileged on POSIX, unremarkable on Windows.
			const env = loadEnv()
			assertEquals(env.port, 1)
			assertEquals(
				env.warnings.some((w) => w.includes("privileged")),
				Deno.build.os !== "windows",
			)
		})
	},
})

// ---------------------------------------------------------------------------
// HOST
// ---------------------------------------------------------------------------

Deno.test({
	name: "loadEnv rejects a malformed HOST with an actionable message",
	permissions: { env: true },
	fn: () => {
		assertStringIncludes(loadError({ HOST: "   " }), "empty or whitespace")
		assertStringIncludes(loadError({ HOST: "http://127.0.0.1" }), "looks like a URL")
		assertStringIncludes(loadError({ HOST: "127.0.0.1/api" }), "looks like a URL")
		assertStringIncludes(loadError({ HOST: "user@host" }), "looks like a URL")
		assertStringIncludes(loadError({ HOST: "127.0.0.1 8088" }), "whitespace")
		assertStringIncludes(
			loadError({ HOST: "host_name!" }),
			"not a valid IP address or hostname",
		)
		assertStringIncludes(loadError({ HOST: "[]" }), "empty brackets")
	},
})

Deno.test({
	name: "loadEnv rejects a HOST carrying a port and points at PORT",
	permissions: { env: true },
	fn: () => {
		const message = loadError({ HOST: "127.0.0.1:8088" })
		assertStringIncludes(message, "must not include a port")
		assertStringIncludes(message, "PORT=8088")
	},
})

Deno.test({
	name: "loadEnv accepts IPv6, bracketed IPv6, and hostname binds",
	permissions: { env: true },
	fn: () => {
		withEnv({ HOST: "::1" }, () => {
			const env = loadEnv({ forServing: true })
			assertEquals(env.host, "::1")
			assertEquals(env.hostIsLoopback, true)
			assertEquals(env.adminProtection, "loopback")
		})
		withEnv({ HOST: "[::1]" }, () => {
			// Brackets are URL syntax; Deno.serve wants the bare address.
			assertEquals(loadEnv({ forServing: true }).host, "::1")
		})
		withEnv({ HOST: "localhost" }, () => {
			assertEquals(loadEnv({ forServing: true }).hostIsLoopback, true)
		})
		withEnv({ HOST: "gateway.internal", ADMIN_TOKEN: "x".repeat(32) }, () => {
			const env = loadEnv({ forServing: true })
			assertEquals(env.host, "gateway.internal")
			assertEquals(env.hostIsLoopback, false)
		})
	},
})

// ---------------------------------------------------------------------------
// Public bind + admin protection
// ---------------------------------------------------------------------------

Deno.test({
	name: "loadEnv refuses to serve a non-loopback bind with no ADMIN_TOKEN",
	permissions: { env: true },
	fn: () => {
		for (const host of ["0.0.0.0", "::", "203.0.113.5"]) {
			const message = loadError({ HOST: host })
			assertStringIncludes(message, "ADMIN_TOKEN is unset")
			// Must name the escape hatch rather than failing opaquely.
			assertStringIncludes(message, "ALLOW_INSECURE_ADMIN=1")
			assertStringIncludes(message, "403")
		}
	},
})

Deno.test({
	name: "a wildcard bind is never treated as loopback",
	permissions: { env: true },
	fn: () => {
		// 0.0.0.0 does serve 127.0.0.1, but it also serves every public interface,
		// so it must not inherit the loopback trust that skips admin auth.
		for (const host of ["0.0.0.0", "::", "0:0:0:0:0:0:0:0"]) {
			withEnv({ HOST: host, ALLOW_INSECURE_ADMIN: "1" }, () => {
				const env = loadEnv({ forServing: true })
				assertEquals(env.hostIsWildcard, true)
				assertEquals(env.hostIsLoopback, false)
				assertEquals(env.adminProtection, "insecure")
			})
		}
	},
})

Deno.test({
	name: "ALLOW_INSECURE_ADMIN permits a public bind but warns loudly",
	permissions: { env: true },
	fn: () => {
		withEnv({ HOST: "0.0.0.0", ALLOW_INSECURE_ADMIN: "1" }, () => {
			const env = loadEnv({ forServing: true })
			assertEquals(env.adminProtection, "insecure")
			const warning = env.warnings.find((w) => w.includes("INSECURE"))
			assert(warning, "expected an INSECURE warning")
			assertStringIncludes(warning, "0.0.0.0")
			assertStringIncludes(warning, "ADMIN_TOKEN")
		})
	},
})

Deno.test({
	name: "non-serving callers are not blocked by the public-bind gate",
	permissions: { env: true },
	fn: () => {
		// scripts/migrate.ts calls loadEnv() only to resolve kvPath and opens no
		// socket, so a public HOST must not stop a migration.
		withEnv({ HOST: "0.0.0.0", KV_PATH: ":memory:" }, () => {
			const env = loadEnv()
			assertEquals(env.kvPath, ":memory:")
			assertEquals(env.adminProtection, "insecure")
			assertEquals(env.warnings, [])
		})
	},
})

Deno.test({
	name: "ADMIN_TOKEN on a public bind reports token protection and no exposure warning",
	permissions: { env: true },
	fn: () => {
		withEnv({ HOST: "0.0.0.0", ADMIN_TOKEN: "a".repeat(32) }, () => {
			const env = loadEnv({ forServing: true })
			assertEquals(env.adminProtection, "token")
			assertEquals(env.warnings, [])
		})
	},
})

// ---------------------------------------------------------------------------
// ADMIN_TOKEN
// ---------------------------------------------------------------------------

Deno.test({
	name: "a short ADMIN_TOKEN warns without echoing the secret",
	permissions: { env: true },
	fn: () => {
		const token = "qw12rt"
		withEnv({ ADMIN_TOKEN: token }, () => {
			const env = loadEnv({ forServing: true })
			assertEquals(env.adminToken, token)
			assertEquals(env.adminProtection, "token")
			const warning = env.warnings.find((w) => w.includes("ADMIN_TOKEN"))
			assert(warning, "expected a short-token warning")
			assertStringIncludes(warning, String(token.length))
			assertStringIncludes(warning, String(MIN_ADMIN_TOKEN_CHARS))
			// The whole point: diagnostics must never leak the credential.
			assert(!warning.includes(token), "warning leaked the token value")
		})
	},
})

Deno.test({
	name: "a long ADMIN_TOKEN is accepted verbatim with no warning",
	permissions: { env: true },
	fn: () => {
		const token = "S".repeat(MIN_ADMIN_TOKEN_CHARS)
		withEnv({ ADMIN_TOKEN: token }, () => {
			const env = loadEnv({ forServing: true })
			assertEquals(env.adminToken, token)
			assertEquals(env.warnings, [])
		})
	},
})

Deno.test({
	name: "a padded ADMIN_TOKEN warns but is not silently trimmed",
	permissions: { env: true },
	fn: () => {
		const padded = ` ${"t".repeat(32)} `
		withEnv({ ADMIN_TOKEN: padded }, () => {
			const env = loadEnv({ forServing: true })
			// Trimming would make the operator's "correct" token fail auth.
			assertEquals(env.adminToken, padded)
			const warning = env.warnings.find((w) => w.includes("whitespace"))
			assert(warning, "expected a padding warning")
			assert(!warning.includes(padded.trim()), "warning leaked the token value")
		})
	},
})

Deno.test({
	name: "an empty ADMIN_TOKEN is treated as unset",
	permissions: { env: true },
	fn: () => {
		withEnv({ ADMIN_TOKEN: "" }, () => {
			const env = loadEnv({ forServing: true })
			assertEquals(env.adminToken, undefined)
			assertEquals(env.adminProtection, "loopback")
		})
	},
})

// ---------------------------------------------------------------------------
// SHUTDOWN_TIMEOUT_MS / flags / aggregation
// ---------------------------------------------------------------------------

Deno.test({
	name: "SHUTDOWN_TIMEOUT_MS is validated and overridable",
	permissions: { env: true },
	fn: () => {
		withEnv({ SHUTDOWN_TIMEOUT_MS: "120000" }, () => {
			assertEquals(loadEnv().shutdownTimeoutMs, 120_000)
		})
		for (const value of ["0", "-5", "abc", String(MAX_SHUTDOWN_TIMEOUT_MS + 1)]) {
			const message = loadError({ SHUTDOWN_TIMEOUT_MS: value })
			assertStringIncludes(message, "SHUTDOWN_TIMEOUT_MS")
			assertStringIncludes(message, String(MAX_SHUTDOWN_TIMEOUT_MS))
		}
		withEnv({ SHUTDOWN_TIMEOUT_MS: "250" }, () => {
			const env = loadEnv()
			assertEquals(env.shutdownTimeoutMs, 250)
			assert(
				env.warnings.some((w) => w.includes("shorter than a second")),
				"expected a warning for a sub-second drain",
			)
		})
	},
})

Deno.test({
	name: "LOG_PATH overrides the derived log location",
	permissions: { env: true },
	fn: () => {
		withEnv({ DATA_DIR: "runtime-data", LOG_PATH: "/var/log/heimdall.log" }, () => {
			const env = loadEnv()
			assertEquals(env.logPath, "/var/log/heimdall.log")
			// Other derived paths still follow DATA_DIR.
			assertEquals(env.filesDir, `runtime-data${separator()}files`)
		})
	},
})

Deno.test({
	name: "an unrecognized boolean flag falls back to false with a warning",
	permissions: { env: true },
	fn: () => {
		withEnv({ ALLOW_INSECURE_ADMIN: "maybe", ADMIN_TOKEN: "z".repeat(32) }, () => {
			const env = loadEnv({ forServing: true })
			assert(
				env.warnings.some((w) => w.includes("ALLOW_INSECURE_ADMIN")),
				"expected a warning for an unparseable flag",
			)
		})
		for (const value of ["1", "true", "TRUE", "yes", "on"]) {
			withEnv({ HOST: "0.0.0.0", ALLOW_INSECURE_ADMIN: value }, () => {
				assertEquals(loadEnv({ forServing: true }).adminProtection, "insecure")
			})
		}
		for (const value of ["0", "false", "no", "off"]) {
			assertStringIncludes(
				loadError({ HOST: "0.0.0.0", ALLOW_INSECURE_ADMIN: value }),
				"ALLOW_INSECURE_ADMIN=1",
			)
		}
	},
})

Deno.test({
	name: "DATA_DIR must not be blank",
	permissions: { env: true },
	fn: () => {
		const message = loadError({ DATA_DIR: "   " })
		assertStringIncludes(message, "DATA_DIR")
		assertStringIncludes(message, "writable directory path")
	},
})

// ---------------------------------------------------------------------------
// TAVILY_API_KEY
// ---------------------------------------------------------------------------

Deno.test({
	name: "an absent TAVILY_API_KEY leaves search unconfigured without complaint",
	permissions: { env: true },
	fn: () => {
		withEnv({}, () => {
			const env = loadEnv({ forServing: true })
			assertEquals(env.tavilyApiKey, undefined)
			assertEquals(env.warnings, [])
			assertEquals(searchApiKey(), undefined)
		})
	},
})

Deno.test({
	name: "a normal TAVILY_API_KEY is returned with no warning",
	permissions: { env: true },
	fn: () => {
		const key = "tvly-dev-9f8e7d6c5b4a3210fedc"
		withEnv({ TAVILY_API_KEY: key }, () => {
			const env = loadEnv({ forServing: true })
			assertEquals(env.tavilyApiKey, key)
			assertEquals(env.warnings, [])
		})
	},
})

Deno.test({
	name: "a padded TAVILY_API_KEY is trimmed and the padding is reported",
	permissions: { env: true },
	fn: () => {
		const key = "tvly-dev-0123456789abcdef0123"
		withEnv({ TAVILY_API_KEY: `  ${key}\t` }, () => {
			const env = loadEnv({ forServing: true })
			// Trimming is safe because the key is sent as a JSON body field rather
			// than compared verbatim, so padding can never be part of the secret.
			assertEquals(env.tavilyApiKey, key)
			const warning = env.warnings.find((w) => w.includes("whitespace"))
			assert(warning, "expected a padding warning")
			// Silent trimming would hide the typo that produced the padding.
			assert(!warning.includes(key), "warning leaked the key value")
		})
	},
})

Deno.test({
	name: "a whitespace-only TAVILY_API_KEY is treated as unset and warns",
	permissions: { env: true },
	fn: () => {
		withEnv({ TAVILY_API_KEY: "   " }, () => {
			const env = loadEnv({ forServing: true })
			assertEquals(env.tavilyApiKey, undefined)
			assert(
				env.warnings.some((w) => w.includes("TAVILY_API_KEY")),
				"expected a warning for a whitespace-only key",
			)
		})
	},
})

Deno.test({
	name: "an empty TAVILY_API_KEY is treated as unset",
	permissions: { env: true },
	fn: () => {
		withEnv({ TAVILY_API_KEY: "" }, () => {
			const env = loadEnv({ forServing: true })
			assertEquals(env.tavilyApiKey, undefined)
			assertEquals(env.warnings, [])
		})
	},
})

Deno.test({
	name: "a placeholder TAVILY_API_KEY warns but still starts and is still returned",
	permissions: { env: true },
	fn: () => {
		// Refusing to start over a warning is the worse failure: an operator may
		// genuinely hold a key that trips the heuristic.
		for (
			const key of [
				"REPLACE-THIS-WITH-YOUR-TAVILY-KEY",
				"tvly-replace-with-your-key",
				"tvly-your-key-here",
				"changeme",
				"tvly-xxxxxxxxxxxx",
			]
		) {
			withEnv({ TAVILY_API_KEY: key }, () => {
				const env = loadEnv({ forServing: true })
				assertEquals(env.tavilyApiKey, key)
				const warning = env.warnings.find((w) => w.includes("placeholder"))
				assert(warning, `expected a placeholder warning for ${key}`)
				assert(!warning.includes(key), "warning leaked the key value")
			})
		}
	},
})

Deno.test({
	name: "a TAVILY_API_KEY split across a line break is reported",
	permissions: { env: true },
	fn: () => {
		withEnv({ TAVILY_API_KEY: "tvly-dev-0123 456789abcdef" }, () => {
			const env = loadEnv({ forServing: true })
			assert(
				env.warnings.some((w) => w.includes("whitespace inside")),
				"expected a warning for interior whitespace",
			)
		})
	},
})

Deno.test({
	name: "no TAVILY_API_KEY warning ever contains the key itself",
	permissions: { env: true },
	fn: () => {
		// A startup banner and its warnings routinely end up in log files and
		// pasted issue reports, so the credential must never appear in one.
		const secret = "tvly-replace-secret-value-42"
		withEnv({ TAVILY_API_KEY: `  ${secret}  ` }, () => {
			const env = loadEnv({ forServing: true })
			assert(env.warnings.length > 0, "expected warnings for a padded placeholder")
			for (const warning of env.warnings) {
				assert(!warning.includes(secret), `warning leaked the key: ${warning}`)
			}
		})
	},
})

Deno.test({
	name: "searchApiKey resolves the trimmed key with or without loadEnv",
	permissions: { env: true },
	fn: () => {
		const key = "tvly-dev-abcdef0123456789abcd"
		// Chat construction happens on paths that never load startup config, so the
		// accessor must not depend on loadEnv having run.
		withEnv({ TAVILY_API_KEY: `\t${key} ` }, () => {
			assertEquals(searchApiKey(), key)
			loadEnv({ forServing: true })
			assertEquals(searchApiKey(), key)
		})
		withEnv({}, () => assertEquals(searchApiKey(), undefined))
	},
})

Deno.test({
	name: "every problem is reported in one pass",
	permissions: { env: true },
	fn: () => {
		// An operator fixing a fresh .env should not need five restarts to find
		// five typos.
		const error = withEnv(
			{ PORT: "nope", HOST: "http://x", SHUTDOWN_TIMEOUT_MS: "-1" },
			() => assertThrows(() => loadEnv({ forServing: true }), EnvConfigError),
		)
		assertEquals(error.problems.length, 3)
		assertStringIncludes(error.message, "3 problems")
		assertStringIncludes(error.message, ".env.example")
	},
})
