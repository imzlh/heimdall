import { assert, assertEquals, assertLess } from "@std/assert"
import { createPluginsApp } from "./plugins.ts"
import { closeKv, setKvForTesting } from "../../store/kv.ts"
import { getBalanceSnapshot, getCheckinState, upsertChannel } from "../../store/channels.ts"

function accountChannel(
	id: string,
	pluginId: string,
	extra: Record<string, unknown> = {},
): Parameters<typeof upsertChannel>[0] {
	return {
		id,
		name: id,
		enabled: true,
		priority: 1,
		apiKey: "channel-secret",
		compat: { openai: { baseUrl: "https://provider.example", models: ["m"] } },
		pluginId,
		pluginExtra: extra,
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	}
}

Deno.test({
	name: "manual plugin check-in persists and returns its completion time",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		globalThis.fetch = (() => Promise.resolve(new Response("success: reward 5"))) as typeof fetch
		try {
			await upsertChannel({
				id: "c1",
				name: "check-in channel",
				enabled: true,
				priority: 1,
				apiKey: "sk-test",
				compat: { openai: { baseUrl: "https://example.com", models: ["m"] } },
				pluginId: "generic-checkin",
				pluginExtra: {
					checkin_url: "https://example.com/checkin",
					checkin_method: "POST",
					cookie: "session=test",
					success_keyword: "success",
				},
				checkinEnabled: true,
				createdAt: "2026-01-01T00:00:00.000Z",
				updatedAt: "2026-01-01T00:00:00.000Z",
			})

			const response = await createPluginsApp().request("/channels/c1/checkin", { method: "POST" })
			assertEquals(response.status, 200)
			const body = await response.json()
			assertEquals(body.result.success, true)
			assert(typeof body.lastCheckinAt === "number")
			assertEquals((await getCheckinState("c1"))?.lastCheckinAt, body.lastCheckinAt)
		} finally {
			globalThis.fetch = originalFetch
			closeKv()
		}
	},
})

Deno.test({
	name: "manual balance queries persist display-safe state and retain it after a failure",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		let fail = false
		globalThis.fetch = (() =>
			Promise.resolve(
				fail
					? new Response("busy", { status: 502 })
					: Response.json({ total_available: 12.5, total_granted: 20 }),
			)) as typeof fetch
		await upsertChannel(accountChannel("balance-state", "openai-balance"))
		try {
			const app = createPluginsApp()
			const success = await app.request("/channels/balance-state/balance", { method: "POST" })
			assertEquals(success.status, 200)
			const successBody = await success.json()
			assertEquals(successBody.snapshot.remaining, 12.5)
			assertEquals(successBody.snapshot.total, 20)
			assertEquals("raw" in successBody.snapshot, false)

			fail = true
			const failed = await app.request("/channels/balance-state/balance", { method: "POST" })
			assertEquals(failed.status, 502)
			const snapshot = await getBalanceSnapshot("balance-state")
			assertEquals(snapshot?.remaining, 12.5)
			assertEquals(snapshot?.lastError, "HTTP 502")
			assert(snapshot!.lastAttemptAt >= snapshot!.checkedAt!)
		} finally {
			globalThis.fetch = originalFetch
			kv.close()
		}
	},
})

Deno.test({
	name: "balance admin request propagates caller cancellation without leaking its reason",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		let started!: () => void
		const fetchStarted = new Promise<void>((resolve) => started = resolve)
		let upstreamSignal: AbortSignal | undefined
		globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
			upstreamSignal = init?.signal ?? undefined
			started()
			return new Promise<Response>((_resolve, reject) => {
				const signal = init?.signal
				const abort = () =>
					reject(
						signal?.reason ?? new DOMException("Aborted", "AbortError"),
					)
				if (signal?.aborted) abort()
				else signal?.addEventListener("abort", abort, { once: true })
			})
		}) as typeof fetch
		await upsertChannel(accountChannel("balance-cancel", "openai-balance"))
		const controller = new AbortController()
		const request = new Request("http://localhost/channels/balance-cancel/balance", {
			method: "POST",
			signal: controller.signal,
		})
		const startedAt = performance.now()
		try {
			const pending = createPluginsApp().request(request)
			await fetchStarted
			controller.abort(new DOMException("sensitive-admin-abort-reason", "AbortError"))
			const response = await pending
			assertEquals(response.status, 502)
			assertEquals(upstreamSignal?.aborted, true)
			assertLess(performance.now() - startedAt, 250)
			const body = await response.json()
			assertEquals(body, {
				error: { message: "balance request cancelled", type: "cancelled" },
			})
		} finally {
			globalThis.fetch = originalFetch
			kv.close()
		}
	},
})

Deno.test({
	name: "caller cancellation does not abort a shared manual check-in",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		let started!: () => void
		const fetchStarted = new Promise<void>((resolve) => started = resolve)
		let resolveFetch!: (response: Response) => void
		let checkinSignal: AbortSignal | undefined
		globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
			checkinSignal = init?.signal ?? undefined
			started()
			return new Promise<Response>((resolve) => resolveFetch = resolve)
		}) as typeof fetch
		await upsertChannel(accountChannel("checkin-cancel", "generic-checkin", {
			checkin_url: "https://provider.example/checkin",
			cookie: "session=test",
			success_keyword: "success",
		}))
		const controller = new AbortController()
		const request = new Request("http://localhost/channels/checkin-cancel/checkin", {
			method: "POST",
			signal: controller.signal,
		})
		try {
			const pending = createPluginsApp().request(request)
			await fetchStarted
			controller.abort(new DOMException("caller left", "AbortError"))
			await new Promise((resolve) => setTimeout(resolve, 0))
			assertEquals(checkinSignal?.aborted, false)
			resolveFetch(new Response("success"))
			const response = await pending
			assertEquals(response.status, 200)
			assertEquals((await response.json()).result.success, true)
		} finally {
			globalThis.fetch = originalFetch
			kv.close()
		}
	},
})
