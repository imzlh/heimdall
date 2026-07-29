import { assertEquals, assertStrictEquals, assertThrows } from "@std/assert"
import { createBoundedFlight } from "./bounded-flight.ts"

function deferred<T>() {
	let resolve!: (value: T) => void
	return {
		promise: new Promise<T>((ok) => resolve = ok),
		resolve,
	}
}

Deno.test("bounded flight shares a live generation and permits one recovery generation", async () => {
	let now = 1_000
	let calls = 0
	const first = deferred<string>()
	const second = deferred<string>()
	const read = createBoundedFlight(
		() => ++calls === 1 ? first.promise : second.promise,
		10,
		() => now,
	)

	const poisoned = read()
	await Promise.resolve()
	assertStrictEquals(read(), poisoned)
	now += 10
	const recovery = read()
	await Promise.resolve()
	assertEquals(calls, 2)
	assertStrictEquals(read(), recovery)
	second.resolve("recovered")
	assertEquals(await recovery, "recovered")
	first.resolve("stale")
	assertEquals(await poisoned, "stale")

	// The settled recovery generation is no longer retained as a live flight.
	now += 10
	assertEquals(await read(), "recovered")
	assertEquals(calls, 3)
})

Deno.test("bounded flight caps permanently stalled generations", async () => {
	let now = 0
	let calls = 0
	const never = new Promise<never>(() => {})
	const read = createBoundedFlight(
		() => {
			calls++
			return never
		},
		5,
		() => now,
	)

	read()
	await Promise.resolve()
	now += 5
	const recovery = read()
	await Promise.resolve()
	for (let i = 0; i < 20; i++) {
		now += 5
		assertStrictEquals(read(), recovery)
	}
	assertEquals(calls, 2)
})

Deno.test("bounded flight validates its limits", () => {
	assertThrows(() => createBoundedFlight(async () => 1, 0), RangeError)
	assertThrows(() => createBoundedFlight(async () => 1, 1, Date.now, 0), RangeError)
})
