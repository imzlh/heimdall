import { assert, assertEquals, assertLess, assertRejects } from "@std/assert"
import type { Channel } from "../../src/types/channel.ts"
import { queryChannelBalance, runChannelCheckin } from "./registry.ts"

function channel(pluginId: string, pluginExtra: Record<string, unknown> = {}): Channel {
	return {
		id: `account-${pluginId}`,
		name: "account hook",
		enabled: true,
		priority: 1,
		apiKey: "secret-key",
		compat: { openai: { baseUrl: "https://provider.example", models: ["m"] } },
		pluginId,
		pluginExtra,
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	}
}

Deno.test("balance hooks have a hard deadline and receive cancellation", async () => {
	const originalFetch = globalThis.fetch
	let signal: AbortSignal | undefined
	globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
		signal = init?.signal ?? undefined
		return new Promise<Response>((_resolve, reject) => {
			const abort = () => reject(signal?.reason ?? new DOMException("Aborted", "AbortError"))
			if (signal?.aborted) abort()
			else signal?.addEventListener("abort", abort, { once: true })
		})
	}) as typeof fetch
	const started = performance.now()
	try {
		await assertRejects(
			() => queryChannelBalance(channel("openai-balance"), { timeoutMs: 10 }),
			Error,
			"balance timed out",
		)
		assert(signal?.aborted)
		assertLess(performance.now() - started, 250)
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("check-in hooks have a hard deadline and receive cancellation", async () => {
	const originalFetch = globalThis.fetch
	let signal: AbortSignal | undefined
	globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
		signal = init?.signal ?? undefined
		return new Promise<Response>((_resolve, reject) => {
			const abort = () => reject(signal?.reason ?? new DOMException("Aborted", "AbortError"))
			if (signal?.aborted) abort()
			else signal?.addEventListener("abort", abort, { once: true })
		})
	}) as typeof fetch
	const started = performance.now()
	try {
		await assertRejects(
			() =>
				runChannelCheckin(
					channel("generic-checkin", {
						checkin_url: "https://provider.example/checkin",
						cookie: "session=test",
					}),
					{ timeoutMs: 10 },
				),
			Error,
			"check-in timed out",
		)
		assert(signal?.aborted)
		assertLess(performance.now() - started, 250)
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("an already-aborted account hook is not invoked", async () => {
	const originalFetch = globalThis.fetch
	let calls = 0
	globalThis.fetch = (() => {
		calls++
		return Promise.resolve(Response.json({ total_available: 1 }))
	}) as typeof fetch
	const controller = new AbortController()
	controller.abort(new DOMException("admin left", "AbortError"))
	try {
		await assertRejects(
			() =>
				queryChannelBalance(channel("openai-balance"), {
					signal: controller.signal,
					timeoutMs: 100,
				}),
			DOMException,
			"admin left",
		)
		assertEquals(calls, 0)
	} finally {
		globalThis.fetch = originalFetch
	}
})
