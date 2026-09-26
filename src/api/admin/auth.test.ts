import { assertEquals } from "@std/assert"
import { Hono } from "hono"
import { adminAuth } from "./auth.ts"

/**
 * Loopback gating is decided by the real transport peer address, which
 * `app.request` cannot supply. Tests inject a peer resolver so we exercise the
 * "peer is/ isn't loopback" branches deterministically.
 */
function protectedApp(token?: string, peer: string | undefined = "127.0.0.1"): Hono {
	const app = new Hono()
	// Pass the resolver explicitly so an intentional `undefined` peer is honored
	// (a default parameter would otherwise mask it).
	app.use("*", adminAuth(token, () => peer))
	app.get("/health", (c) => c.json({ ok: true }))
	return app
}

function appWithNoPeer(token?: string): Hono {
	const app = new Hono()
	app.use("*", adminAuth(token, () => undefined))
	app.get("/health", (c) => c.json({ ok: true }))
	return app
}

Deno.test("adminAuth without a token only allows loopback peer addresses", async () => {
	for (const peer of ["127.0.0.1", "127.42.7.9", "::1", "::ffff:127.0.0.1"]) {
		const app = protectedApp(undefined, peer)
		assertEquals((await app.request("http://localhost/health")).status, 200, peer)
	}
	for (const peer of ["10.0.0.5", "192.168.1.2", "203.0.113.9"]) {
		const app = protectedApp(undefined, peer)
		assertEquals((await app.request("http://localhost/health")).status, 403, peer)
	}
	// An unresolvable peer address is treated as non-loopback.
	assertEquals((await appWithNoPeer().request("http://localhost/health")).status, 403)
})

Deno.test("adminAuth without a token rejects a forged loopback Host from a remote peer", async () => {
	// The classic DNS-rebinding bypass: remote peer sends `Host: localhost`.
	const app = protectedApp(undefined, "203.0.113.9")
	assertEquals(
		(await app.request("http://localhost/health", { headers: { host: "localhost" } })).status,
		403,
	)
})

Deno.test("adminAuth rejects missing and incorrect credentials", async () => {
	const app = protectedApp("secret", undefined)
	assertEquals((await app.request("/health")).status, 401)
	assertEquals(
		(await app.request("/health", {
			headers: { authorization: "Bearer wrong" },
		})).status,
		401,
	)
})

Deno.test("adminAuth accepts Bearer and Basic credentials", async () => {
	const app = protectedApp("secret", undefined)
	assertEquals(
		(await app.request("/health", {
			headers: { authorization: "Bearer secret" },
		})).status,
		200,
	)
	assertEquals(
		(await app.request("/health", {
			headers: { authorization: `Basic ${btoa("admin:secret")}` },
		})).status,
		200,
	)
})

Deno.test("adminAuth rejects cross-origin browser requests even without a token", async () => {
	const app = protectedApp()
	const rejected = await app.request("http://localhost/health", {
		headers: { origin: "https://evil.example" },
	})
	const accepted = await app.request("http://localhost/health", {
		headers: { origin: "http://localhost" },
	})
	assertEquals(rejected.status, 403)
	assertEquals(accepted.status, 200)
})

Deno.test("adminAuth rejects same-origin evil Host and DNS-rebinding requests without a token", async () => {
	// Even with a loopback peer, an inconsistent Host/URL authority is refused.
	const app = protectedApp()
	assertEquals(
		(await app.request("http://localhost/health", {
			headers: { host: "evil.example" },
		})).status,
		403,
	)
})

Deno.test("adminAuth compares the full browser origin, including scheme and port", async () => {
	const app = protectedApp()
	assertEquals(
		(await app.request("http://localhost/health", {
			headers: { origin: "https://localhost" },
		})).status,
		403,
	)
	assertEquals(
		(await app.request("http://localhost:8080/health", {
			headers: { origin: "http://localhost:8081" },
		})).status,
		403,
	)
})

Deno.test("adminAuth with a token permits authenticated remote requests", async () => {
	const response = await protectedApp("secret", "203.0.113.9").request(
		"https://admin.example/health",
		{ headers: { origin: "https://admin.example", authorization: "Bearer secret" } },
	)
	assertEquals(response.status, 200)
})

Deno.test({
	name: "adminAuth meters failed attempts on a bucket of its own",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const { resetRateLimits } = await import("../../util/ratelimit.ts")
		resetRateLimits()
		try {
			const app = new Hono()
			// A ceiling low enough to exercise, injected the same way the peer resolver
			// is: the production value is generous for a mistyped token.
			app.use("*", adminAuth("correct-token", () => "203.0.113.9", 3))
			app.get("/health", (c) => c.json({ ok: true }))

			const guess = () =>
				app.request("/health", { headers: { authorization: "Bearer wrong" } })
			for (let i = 0; i < 3; i++) assertEquals((await guess()).status, 401)
			// An unmetered 401 costs a caller nothing, which leaves only token length
			// between an exposed admin plane and every channel credential it holds.
			const limited = await guess()
			assertEquals(limited.status, 429)
			assertEquals((await limited.json()).error.type, "rate_limit_error")

			// A correct token still works while the guessing bucket is spent, because
			// only the failure branch draws on it. That matters when an operator shares
			// an egress address with whatever is doing the guessing: bounding the
			// guesses must not lock out the person holding the real token.
			const valid = await app.request("/health", {
				headers: { authorization: "Bearer correct-token" },
			})
			assertEquals(valid.status, 200)

			// A different address is unaffected: one caller guessing must not lock out
			// an operator elsewhere.
			const other = new Hono()
			other.use("*", adminAuth("correct-token", () => "198.51.100.4", 3))
			other.get("/health", (c) => c.json({ ok: true }))
			assertEquals(
				(await other.request("/health", {
					headers: { authorization: "Bearer correct-token" },
				}))
					.status,
				200,
			)
		} finally {
			resetRateLimits()
		}
	},
})
