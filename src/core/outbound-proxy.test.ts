import { assertEquals, assertNotEquals, assertRejects, assertThrows } from "@std/assert"
import { createProxy } from "../store/proxies.ts"
import { setKvForTesting } from "../store/kv.ts"
import type { Channel } from "../types/channel.ts"
import type { OutboundProxy } from "../types/proxy.ts"
import {
	ChannelProxyConfigurationError,
	closeOutboundHttpClients,
	evictOutboundProxyClients,
	getChannelHttpClient,
	normalizeProxyUrl,
} from "./outbound-proxy.ts"

function channel(proxyId?: string): Channel {
	return {
		id: "proxy-test-channel",
		name: "proxy-test-channel",
		enabled: true,
		priority: 0,
		apiKey: "sk-test",
		proxyId,
		compat: { openai: { baseUrl: "https://upstream.example" } },
		createdAt: "",
		updatedAt: "",
	}
}

function proxy(partial: Partial<OutboundProxy> = {}): OutboundProxy {
	return {
		id: "proxy-1",
		name: "Proxy 1",
		url: "http://127.0.0.1:8080",
		enabled: true,
		createdAt: "",
		updatedAt: "",
		...partial,
	}
}

Deno.test("normalizeProxyUrl accepts native schemes and separates embedded credentials", () => {
	assertEquals(
		normalizeProxyUrl("  http://user%40example:p%3Ass@proxy.example:8080/  "),
		{
			url: "http://proxy.example:8080",
			username: "user@example",
			password: "p:ss",
		},
	)
	assertEquals(normalizeProxyUrl("socks5h://proxy.example:1080"), {
		url: "socks5h://proxy.example:1080",
	})
})

Deno.test("normalizeProxyUrl rejects ambiguous or unsupported proxy URLs", () => {
	for (
		const value of [
			"proxy.example:8080",
			"ftp://proxy.example:21",
			"http://proxy.example:8080/path",
			"http://proxy.example:8080?mode=test",
			"http://proxy.example:8080#fragment",
		]
	) {
		assertThrows(() => normalizeProxyUrl(value), Error, "proxy URL", value)
	}
})

Deno.test({
	name: "bound channels fail closed for missing or disabled proxies",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		try {
			await assertRejects(
				() => getChannelHttpClient(channel("missing")),
				ChannelProxyConfigurationError,
				"missing outbound proxy",
			)
			await createProxy(proxy({ enabled: false }))
			await assertRejects(
				() => getChannelHttpClient(channel("proxy-1")),
				ChannelProxyConfigurationError,
				"disabled outbound proxy",
			)
			assertEquals(await getChannelHttpClient(channel()), undefined)
		} finally {
			closeOutboundHttpClients()
			kv.close()
		}
	},
})

Deno.test({
	name: "enabled proxies reuse a native client until the shared pool is closed",
	permissions: { env: true, net: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		try {
			await createProxy(proxy())
			const first = await getChannelHttpClient(channel("proxy-1"))
			const reused = await getChannelHttpClient(channel("proxy-1"))
			assertEquals(reused, first)

			closeOutboundHttpClients()
			// Cleanup is intentionally idempotent even though HttpClient.close() is not.
			closeOutboundHttpClients()
			const replacement = await getChannelHttpClient(channel("proxy-1"))
			assertNotEquals(replacement, first)
		} finally {
			closeOutboundHttpClients()
			kv.close()
		}
	},
})

Deno.test({
	name: "evicting a proxy retires its client without aborting an in-flight borrower",
	permissions: { env: true, net: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const proxyServerAbort = new AbortController()
		const proxyServer = Deno.serve({
			hostname: "127.0.0.1",
			port: 0,
			signal: proxyServerAbort.signal,
			onListen: () => {},
		}, () => new Response("through retired client"))
		const proxyUrl = `http://127.0.0.1:${(proxyServer.addr as Deno.NetAddr).port}`
		try {
			await createProxy(proxy({ url: proxyUrl }))
			const borrowed = await getChannelHttpClient(channel("proxy-1"))
			if (!borrowed) throw new Error("expected a proxy-bound HTTP client")

			evictOutboundProxyClients("proxy-1")
			const replacement = await getChannelHttpClient(channel("proxy-1"))
			assertNotEquals(replacement, borrowed)

			const response = await fetch(`${proxyUrl}/in-flight`, {
				client: borrowed,
			})
			assertEquals(await response.text(), "through retired client")
		} finally {
			closeOutboundHttpClients()
			proxyServerAbort.abort()
			await proxyServer.finished.catch(() => {})
			kv.close()
		}
	},
})
