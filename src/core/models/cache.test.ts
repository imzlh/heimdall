import { assertEquals } from "@std/assert"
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

Deno.test("TtlCache: invalidated in-flight load cannot overwrite a newer generation", async () => {
	let resolveOld!: (value: string) => void
	let calls = 0
	const cache = new TtlCache(async () => {
		calls++
		if (calls === 1) return await new Promise<string>((resolve) => resolveOld = resolve)
		return "new"
	}, 60_000)

	const old = cache.get()
	await Promise.resolve()
	cache.invalidate()
	assertEquals(await cache.get(), "new")
	resolveOld("old")
	assertEquals(await old, "old")
	assertEquals(cache.peek(), "new")
	assertEquals(await cache.get(), "new")
})

Deno.test("TtlCache: an expired poisoned flight can be replaced but generations stay bounded", async () => {
	let now = 1_000
	const never = new Promise<number>(() => {})
	let calls = 0
	let recover = false
	const cache = new TtlCache(
		() => {
			calls++
			return recover ? Promise.resolve(42) : never
		},
		10_000,
		10,
		() => now,
	)

	cache.get()
	await Promise.resolve()
	now += 10
	cache.get()
	await Promise.resolve()
	for (let i = 0; i < 20; i++) {
		now += 10
		cache.get()
	}
	assertEquals(calls, 2)

	// A replacement started after recovery can populate the cache.
	recover = true
	const recovering = new TtlCache(
		() => {
			calls++
			return calls % 2 === 1 ? never : Promise.resolve(42)
		},
		10_000,
		10,
		() => now,
	)
	recovering.get()
	await Promise.resolve()
	now += 10
	assertEquals(await recovering.get(), 42)
	assertEquals(await recovering.get(), 42)
})
