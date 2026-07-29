import { assertEquals } from "jsr:@std/assert"
import { TtlCache } from "./cache.ts"

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

Deno.test("TtlCache: caches within TTL, recomputes after expiry", async () => {
	let calls = 0
	const c = new TtlCache(async () => {
		calls++
		return calls
	}, 20)
	assertEquals(await c.get(), 1)
	assertEquals(await c.get(), 1) // cached
	await sleep(30)
	assertEquals(await c.get(), 2) // expired -> recomputed
})

Deno.test("TtlCache: concurrent callers share a single in-flight load", async () => {
	let calls = 0
	const c = new TtlCache(async () => {
		calls++
		await sleep(10)
		return calls
	}, 1000)
	const [a, b, d] = await Promise.all([c.get(), c.get(), c.get()])
	assertEquals(calls, 1)
	assertEquals([a, b, d], [1, 1, 1])
})

Deno.test("TtlCache: serves stale value when refresh throws", async () => {
	let mode: "ok" | "fail" = "ok"
	const c = new TtlCache(async () => {
		if (mode === "fail") throw new Error("boom")
		return "good"
	}, 5)
	assertEquals(await c.get(), "good")
	mode = "fail"
	await sleep(10) // force expiry
	assertEquals(await c.get(), "good") // stale served, no throw
})

Deno.test("TtlCache: invalidate forces recompute", async () => {
	let calls = 0
	const c = new TtlCache(async () => ++calls, 10_000)
	assertEquals(await c.get(), 1)
	c.invalidate()
	assertEquals(await c.get(), 2)
})
