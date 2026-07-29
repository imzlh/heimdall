import { assertEquals, assertLess, assertObjectMatch } from "@std/assert"
import {
	checkReadiness,
	createReadinessChannelReader,
	type ReadinessFailureEvent,
} from "./readiness.ts"

Deno.test("checkReadiness reports KV-backed channel inventory to authenticated callers", async () => {
	let now = 1_000
	const result = await checkReadiness({
		timeoutMs: 50,
		includeInventory: true,
		loadChannels: () =>
			Promise.resolve([
				{ enabled: true },
				{ enabled: false },
				{ enabled: true },
			]),
		now: () => now++,
	})

	assertEquals(result.httpStatus, 200)
	assertEquals(result.body.status, "ready")
	assertEquals(result.body.state, "ok")
	assertEquals(result.body.reason, "ok")
	assertEquals(result.body.dependencies.kv, "ok")
	assertEquals(result.body.channels, { configured: 3, enabled: 2 })
	assertEquals(result.body.timeoutMs, 50)
})

Deno.test("checkReadiness withholds channel inventory from unauthenticated callers", async () => {
	const result = await checkReadiness({
		timeoutMs: 50,
		loadChannels: () => Promise.resolve([{ enabled: true }, { enabled: false }]),
	})

	assertEquals(result.httpStatus, 200)
	assertEquals(result.body.state, "ok")
	// Inventory size is reconnaissance for an unauthenticated prober.
	assertEquals(result.body.channels, undefined)
	assertEquals(Object.hasOwn(result.body, "channels"), false)
})

Deno.test("checkReadiness separates an empty inventory from a disabled one", async () => {
	const empty = await checkReadiness({ timeoutMs: 50, loadChannels: () => Promise.resolve([]) })
	assertEquals(empty.httpStatus, 200)
	// Config problems must not flap the orchestrator gate, but they are not "ok".
	assertEquals(empty.body.status, "ready")
	assertEquals(empty.body.state, "degraded")
	assertEquals(empty.body.reason, "no_channels_configured")

	const disabled = await checkReadiness({
		timeoutMs: 50,
		loadChannels: () => Promise.resolve([{ enabled: false }, { enabled: false }]),
	})
	assertEquals(disabled.httpStatus, 200)
	assertEquals(disabled.body.status, "ready")
	assertEquals(disabled.body.state, "degraded")
	assertEquals(disabled.body.reason, "no_enabled_channels")
	assertEquals(disabled.body.summary.length > 0, true)
})

Deno.test("checkReadiness returns a bounded 503 when KV stalls", async () => {
	const started = performance.now()
	const events: ReadinessFailureEvent[] = []
	const result = await checkReadiness({
		timeoutMs: 10,
		loadChannels: () => new Promise(() => {}),
		report: (event) => events.push(event),
	})
	const elapsed = performance.now() - started

	assertEquals(result.httpStatus, 503)
	assertEquals(result.body.status, "not_ready")
	assertEquals(result.body.state, "unready")
	assertEquals(result.body.reason, "store_timeout")
	assertEquals(result.body.dependencies.kv, "timeout")
	assertLess(elapsed, 250)
	assertEquals(events.map((event) => event.reason), ["store_timeout"])
})

Deno.test("checkReadiness distinguishes KV errors from deadline expiry", async () => {
	const events: ReadinessFailureEvent[] = []
	const result = await checkReadiness({
		timeoutMs: 50,
		includeInventory: true,
		loadChannels: () => Promise.reject(new Error("store unavailable at /srv/data/heimdall.db")),
		report: (event) => events.push(event),
	})

	assertEquals(result.httpStatus, 503)
	assertEquals(result.body.reason, "store_unavailable")
	assertEquals(result.body.dependencies.kv, "unavailable")
	// The store's message can embed a filesystem path; it belongs in the log only.
	assertEquals(JSON.stringify(result.body).includes("heimdall.db"), false)
	// Even an authenticated caller gets no inventory when it could not be read.
	assertEquals(result.body.channels, undefined)
	assertEquals(events.length, 1)
	assertObjectMatch(events[0], { reason: "store_unavailable", timeoutMs: 50 })
})

Deno.test("checkReadiness rejects a non-positive deadline", async () => {
	for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
		let thrown: unknown
		try {
			await checkReadiness({ timeoutMs, loadChannels: () => Promise.resolve([]) })
		} catch (err) {
			thrown = err
		}
		assertEquals(thrown instanceof RangeError, true)
	}
})

Deno.test("readiness channel reader shares a stalled scan and bounds recovery generations", async () => {
	let now = 1_000
	let calls = 0
	const never = new Promise<ReadonlyArray<{ enabled: boolean }>>(() => {})
	const read = createReadinessChannelReader(
		() => {
			calls++
			return never
		},
		10,
		() => now,
	)

	const first = read()
	await Promise.resolve()
	now += 10
	const second = read()
	await Promise.resolve()
	for (let i = 0; i < 20; i++) {
		now += 10
		if (read() !== second) throw new Error("readiness created an extra stalled generation")
	}
	if (first === second) throw new Error("readiness failed to create a recovery generation")
	assertEquals(calls, 2)
})
