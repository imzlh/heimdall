import { assert, assertEquals, assertExists, assertLess } from "@std/assert"
import { createPluginsApp } from "./plugins.ts"
import { closeKv, setKvForTesting } from "../../store/kv.ts"
import { getBalanceSnapshot, getCheckinState, upsertChannel } from "../../store/channels.ts"
import {
	registerBusinessCapability,
	unregisterBusinessCapability,
} from "../../plugins/business/index.ts"
import { registerProtocol, unregisterProtocol } from "../../plugins/protocol/index.ts"

Deno.test("plugin admin surface discovers Phase 8 business capabilities", async () => {
	const id = `tool.admin-discovery-${crypto.randomUUID()}`
	registerBusinessCapability({
		id,
		role: "tool",
		invoke: async (input) => input,
	})
	const response = await createPluginsApp().request("/")
	assertEquals(response.status, 200)
	const body = await response.json()
	assertEquals(
		body.businessCapabilities.some(
			(capability: { id: string; role: string }) =>
				capability.id === id && capability.role === "tool",
		),
		true,
	)
})

Deno.test("plugin admin read surface includes persisted lifecycle state", async () => {
	const kv = await Deno.openKv(":memory:")
	setKvForTesting(kv)
	const id = `managed-read-${crypto.randomUUID()}`
	try {
		await kv.set(["plugins", "lifecycle", id], {
			id,
			packagePath: "file:///plugins/example/",
			enabled: false,
			installedAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-02T00:00:00.000Z",
			lastError: "restore failed",
		})

		const response = await createPluginsApp().request("/")
		assertEquals(response.status, 200)
		const body = await response.json()
		assertEquals(body.managed, [{
			id,
			packagePath: "file:///plugins/example/",
			enabled: false,
			installedAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-02T00:00:00.000Z",
			lastError: "restore failed",
		}])
	} finally {
		closeKv()
	}
})

Deno.test("plugin admin surface exposes registry-driven protocol definitions", async () => {
	const response = await createPluginsApp().request("/protocols")
	assertEquals(response.status, 200)
	const body = await response.json()
	assertEquals(body.protocols.map((protocol: { key: string }) => protocol.key), [
		"anthropic",
		"chathub",
		"openai",
	])
	assertEquals(
		body.protocols.find((protocol: { key: string }) => protocol.key === "openai")
			.baseUrlPlaceholder,
		"https://api.openai.com",
	)
	assertEquals(
		body.protocols.find((protocol: { key: string }) => protocol.key === "chathub").compatKey,
		"openai",
	)
})

Deno.test("plugin admin protocol endpoint reflects registered extensions", async () => {
	registerProtocol({
		key: "test-protocol",
		id: "test-protocol",
		name: "Test Protocol",
		protocol: "openai",
		compatKey: "openai",
		operations: [],
		plugin: {
			id: "test-protocol",
			protocol: "openai",
			operations: [],
			parseEndpoint: () => null,
		},
	})
	try {
		const response = await createPluginsApp().request("/protocols")
		const body = await response.json()
		assertEquals(
			body.protocols.some((protocol: { key: string; name: string }) =>
				protocol.key === "test-protocol" && protocol.name === "Test Protocol"
			),
			true,
		)
	} finally {
		unregisterProtocol("test-protocol")
	}
})

Deno.test("plugin admin surface serializes protocol config UI and omits it for built-ins", async () => {
	registerProtocol({
		key: "test-protocol-ui",
		id: "test-protocol-ui",
		name: "Test Protocol UI",
		protocol: "openai",
		compatKey: "openai",
		operations: [],
		plugin: {
			id: "test-protocol-ui",
			protocol: "openai",
			operations: [],
			parseEndpoint: () => null,
		},
		ui: { href: "/api/admin/plugins/pkg/assets/setup.html", title: "Setup" },
	})
	try {
		const response = await createPluginsApp().request("/protocols")
		const body = await response.json()
		assertEquals(
			body.protocols.find((protocol: { key: string }) => protocol.key === "test-protocol-ui")
				.ui,
			{ href: "/api/admin/plugins/pkg/assets/setup.html", title: "Setup" },
		)
		assertEquals(
			body.protocols.find((protocol: { key: string }) => protocol.key === "openai").ui,
			undefined,
		)
	} finally {
		unregisterProtocol("test-protocol-ui")
	}
})

Deno.test("plugin admin surface reports manifest roles, trust, and contributed protocol", async () => {
	const response = await createPluginsApp().request("/")
	assertEquals(response.status, 200)
	const body = await response.json()
	const chathub = body.plugins.find((plugin: { id: string }) => plugin.id === "chathub")
	assertExists(chathub)
	// An operator deciding whether a package is safe to enable needs more than
	// its name: what it is allowed to do, how isolated it runs, and which
	// protocol it contributes.
	assertEquals(chathub.roles, ["source", "protocol", "authentication", "ui", "account"])
	assertEquals(chathub.trust, "in-process")
	assertEquals(chathub.protocolKey, "chathub")

	// A plugin that contributes no protocol simply omits the key.
	const balance = body.plugins.find((plugin: { id: string }) => plugin.id === "openai-balance")
	assertExists(balance)
	assertEquals(balance.protocolKey, undefined)
	assertEquals(balance.capabilities.balance, true)
})

Deno.test("plugin admin surface loads registered UI extensions", async () => {
	const id = "ui.admin.extensions"
	unregisterBusinessCapability(id)
	registerBusinessCapability({
		id,
		role: "ui",
		invoke: () =>
			Promise.resolve([
				{ id: "diagnostics", title: "Diagnostics", href: "/admin/diagnostics" },
			]),
	})
	try {
		const response = await createPluginsApp().request("/")
		assertEquals(response.status, 200)
		const body = await response.json()
		assertEquals(body.uiExtensions, [
			{ id: "diagnostics", title: "Diagnostics", href: "/admin/diagnostics" },
		])
	} finally {
		unregisterBusinessCapability(id)
	}
})

Deno.test("plugin admin surface invokes namespaced business capabilities over POST", async () => {
	const prefix = `captest-${crypto.randomUUID().slice(0, 8)}`
	const echoId = `${prefix}.echo`
	registerBusinessCapability({
		id: echoId,
		role: "tool",
		invoke: async (input) => ({ echo: input, seen: true }),
	})
	const boomId = `${prefix}.boom`
	registerBusinessCapability({
		id: boomId,
		role: "tool",
		invoke: async () => {
			throw new Error("upstream exploded with a secret: super-token")
		},
	})
	try {
		const app = createPluginsApp()
		const echoed = await app.request(`/${prefix}/business/${echoId}`, {
			method: "POST",
			body: JSON.stringify({ hello: "world" }),
			headers: { "content-type": "application/json" },
		})
		assertEquals(echoed.status, 200)
		assertEquals(await echoed.json(), { echo: { hello: "world" }, seen: true })

		// A missing JSON body is a valid empty input.
		const empty = await app.request(`/${prefix}/business/${echoId}`, { method: "POST" })
		assertEquals(empty.status, 200)
		assertEquals(await empty.json(), { echo: {}, seen: true })

		// Another plugin's capability id cannot be invoked through this route.
		const hijack = await app.request(`/${prefix}/business/other-plugin.capability`, {
			method: "POST",
		})
		assertEquals(hijack.status, 400)

		const missing = await app.request(`/${prefix}/business/${prefix}.missing`, {
			method: "POST",
		})
		assertEquals(missing.status, 404)

		const boom = await app.request(`/${prefix}/business/${boomId}`, {
			method: "POST",
			body: "{}",
			headers: { "content-type": "application/json" },
		})
		assertEquals(boom.status, 502)
		const boomBody = await boom.json()
		assertEquals(boomBody.error.type, "plugin_error")
		assert(typeof boomBody.error.ref === "string")
		// The sanitized envelope must not carry plugin error text.
		assert(!JSON.stringify(boomBody).includes("super-token"))
	} finally {
		unregisterBusinessCapability(echoId)
		unregisterBusinessCapability(boomId)
	}
})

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
		globalThis.fetch = (() =>
			Promise.resolve(new Response("success: reward 5"))) as typeof fetch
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

			const response = await createPluginsApp().request("/channels/c1/checkin", {
				method: "POST",
			})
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
	name: "plugin failures return a bounded, non-leaking 502 envelope",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		// An upstream error message that carries everything a 502 must not echo:
		// the internal URL (with a token in the query), the channel's own secrets,
		// and a huge body fragment.
		const upstreamUrl = "https://internal-billing.corp.example:8443/v1/dashboard/billing"
		const leakyMessage = [
			`request to ${upstreamUrl}?access_token=leaked-query-token failed`,
			"apiKey=channel-secret",
			"cookie=session=stored-cookie-secret",
			"body: " + "A".repeat(50_000),
		].join(" ")
		globalThis.fetch = (() => Promise.reject(new Error(leakyMessage))) as typeof fetch
		await upsertChannel(
			accountChannel("leaky-balance", "generic-checkin", {
				checkin_url: "https://provider.example/checkin",
				cookie: "session=stored-cookie-secret",
				success_keyword: "success",
				balance_url: "https://provider.example/account",
				balance_path: "data.balance",
			}),
		)
		try {
			const response = await createPluginsApp().request("/channels/leaky-balance/balance", {
				method: "POST",
			})
			assertEquals(response.status, 502)
			const raw = await response.text()

			// Bounded: the envelope is a fixed sentence plus a short ref, so a 50 KB
			// upstream message cannot amplify the response.
			assertLess(raw.length, 512)

			const body = JSON.parse(raw)
			assertEquals(body.error.type, "plugin_error")
			assertEquals(body.error.message, "balance query failed; see the server log for details")
			// A correlation id ties the response to the sanitized server log line.
			assert(typeof body.error.ref === "string" && body.error.ref.length > 0)

			// No upstream identity, no credentials, no body fragment.
			for (
				const leak of [
					"internal-billing.corp.example",
					"8443",
					"/v1/dashboard/billing",
					"leaked-query-token",
					"channel-secret",
					"stored-cookie-secret",
					"AAAA",
				]
			) {
				assertEquals(raw.includes(leak), false, leak)
			}

			// The admin-visible persisted error is sanitized and bounded too. It may
			// still carry a bounded, credential-free body fragment: `lastError` is a
			// debugging aid shown only to admins, unlike the 502 envelope.
			const snapshot = await getBalanceSnapshot("leaky-balance")
			const lastError = snapshot?.lastError ?? ""
			assertLess(lastError.length, 300)
			assertEquals(lastError.includes("leaked-query-token"), false)
			assertEquals(lastError.includes("stored-cookie-secret"), false)
			assertEquals(lastError.includes("channel-secret"), false)
		} finally {
			globalThis.fetch = originalFetch
			kv.close()
		}
	},
})

Deno.test({
	name: "manual check-in failures do not echo an unbounded plugin error",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const originalFetch = globalThis.fetch
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		// The scheduler turns a thrown plugin error into an unsuccessful *result*
		// carried by a 200 response, so that message is the real leak path.
		const leakyMessage =
			"POST https://provider.example/checkin?token=leaked-checkin-token failed " +
			"cookie=session=checkin-cookie-secret body: " + "B".repeat(20_000)
		globalThis.fetch = (() => Promise.reject(new Error(leakyMessage))) as typeof fetch
		await upsertChannel({
			...accountChannel("leaky-checkin", "generic-checkin", {
				checkin_url: "https://provider.example/checkin",
				checkin_method: "POST",
				cookie: "session=checkin-cookie-secret",
				success_keyword: "success",
			}),
			checkinEnabled: true,
		})
		try {
			const response = await createPluginsApp().request("/channels/leaky-checkin/checkin", {
				method: "POST",
			})
			const raw = await response.text()
			// Bounded regardless of which shape the failure takes: the 20 KB upstream
			// message cannot amplify the response.
			assertLess(raw.length, 512)
			// Credentials never survive, and the body fragment is truncated rather
			// than echoed whole.
			for (const leak of ["leaked-checkin-token", "checkin-cookie-secret"]) {
				assertEquals(raw.includes(leak), false, leak)
			}
			assertEquals(raw.includes("B".repeat(300)), false)
			if (response.status === 502) {
				const body = JSON.parse(raw)
				assertEquals(body.error.type, "plugin_error")
				assertEquals(body.error.message, "check-in failed; see the server log for details")
				assert(typeof body.error.ref === "string" && body.error.ref.length > 0)
			} else {
				assertEquals(response.status, 200)
				const result = JSON.parse(raw).result
				assertEquals(result.success, false)
				assertLess(String(result.message).length, 300)
			}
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
