import { assert, assertEquals, assertStringIncludes } from "@std/assert"
import {
	clientHeaders,
	getProxyKey,
	scratchDir,
	startFakeUpstream,
	startGateway,
} from "./harness.ts"
import { startForwardProxy } from "./forward-proxy.ts"

function withDeadline<T>(ms: number, what: string, fn: () => Promise<T>): Promise<T> {
	return Promise.race([
		fn(),
		new Promise<never>((_, reject) =>
			setTimeout(() => reject(new Error(`timed out after ${ms}ms: ${what}`)), ms)
		),
	])
}

async function denoCacheEnv(): Promise<Record<string, string>> {
	const configured = Deno.env.get("DENO_DIR")
	if (configured) return { DENO_DIR: configured }
	try {
		const output = await new Deno.Command(Deno.execPath(), { args: ["info", "--json"] })
			.output()
		const info = JSON.parse(new TextDecoder().decode(output.stdout)) as { denoDir?: unknown }
		if (typeof info.denoDir === "string" && info.denoDir) return { DENO_DIR: info.denoDir }
	} catch {
		// The child can still use a platform default on runtimes that do not expose denoDir.
	}
	return {}
}

Deno.test("outbound proxy harness carries traffic and keeps proxy auth off the upstream", async () => {
	let upstreamProxyAuthorization: string | null = null
	const upstream = Deno.serve({
		hostname: "127.0.0.1",
		port: 0,
		onListen: () => {},
	}, async (request) => {
		upstreamProxyAuthorization = request.headers.get("proxy-authorization")
		return new Response(`upstream:${await request.text()}`)
	})
	const upstreamPort = (upstream.addr as Deno.NetAddr).port
	const credentials = { username: "proxy-user", password: "proxy-pass" }
	const proxy = startForwardProxy({ requireBasicAuth: credentials })
	const client = Deno.createHttpClient({
		proxy: { url: proxy.url, basicAuth: credentials },
	})

	try {
		const response = await fetch(`http://127.0.0.1:${upstreamPort}/v1/test?trace=yes`, {
			method: "POST",
			headers: { "content-type": "text/plain" },
			body: "payload",
			client,
		})

		assertEquals(response.status, 200)
		assertEquals(await response.text(), "upstream:payload")
		assertEquals(proxy.hits, 1)
		assertStringIncludes(proxy.requests[0].url, `/v1/test?trace=yes`)
		assertEquals(
			proxy.requests[0].proxyAuthorization,
			`Basic ${btoa(`${credentials.username}:${credentials.password}`)}`,
		)
		assertEquals(upstreamProxyAuthorization, null)
	} finally {
		client.close()
		await proxy.shutdown()
		await upstream.shutdown()
	}
})

Deno.test("a channel-bound proxy carries both save-time probes and inference", async () => {
	const scratch = await scratchDir("outbound-proxy")
	const upstream = startFakeUpstream()
	const credentials = { username: "gateway-proxy-user", password: "gateway-proxy-pass" }
	const proxy = startForwardProxy({ requireBasicAuth: credentials })
	const gw = await startGateway({ dataDir: `${scratch.path}/data`, env: await denoCacheEnv() })

	try {
		await withDeadline(60_000, "channel proxy probe and inference", async () => {
			const createdProxyResponse = await fetch(`${gw.url}/api/admin/proxy-pool`, {
				method: "POST",
				headers: gw.adminHeaders,
				body: JSON.stringify({
					name: "authenticated e2e proxy",
					url: proxy.url,
					username: credentials.username,
					password: credentials.password,
				}),
			})
			const createdProxy = await createdProxyResponse.json()
			assertEquals(createdProxyResponse.status, 201, JSON.stringify(createdProxy))
			const proxyId = createdProxy.proxy.id as string

			const channelResponse = await fetch(`${gw.url}/api/admin/channels`, {
				method: "POST",
				headers: gw.adminHeaders,
				body: JSON.stringify({
					name: "proxied e2e upstream",
					enabled: true,
					priority: 1,
					apiKey: "sk-proxied-upstream",
					proxyId,
					compat: { openai: { baseUrl: upstream.baseUrl } },
				}),
			})
			const createdChannel = await channelResponse.json()
			assertEquals(channelResponse.status, 201, JSON.stringify(createdChannel))

			const probePaths = proxy.requests.map((request) => new URL(request.url).pathname)
			assert(
				probePaths.some((path) => path.endsWith("/models")),
				`save-time model discovery did not use the proxy: ${probePaths.join(", ")}`,
			)
			assert(
				probePaths.some((path) => path.endsWith("/chat/completions")),
				`save-time endpoint probing did not use the proxy: ${probePaths.join(", ")}`,
			)
			const expectedAuth = `Basic ${btoa(`${credentials.username}:${credentials.password}`)}`
			assert(
				proxy.requests.every((request) => request.proxyAuthorization === expectedAuth),
				"every save-time request must authenticate to the selected proxy",
			)

			proxy.reset()
			const gatewayKey = await getProxyKey(gw)
			const response = await fetch(`${gw.url}/v1/chat/completions`, {
				method: "POST",
				headers: clientHeaders(gatewayKey),
				body: JSON.stringify({
					model: "e2e-model",
					messages: [{ role: "user", content: "through the proxy" }],
				}),
			})
			const body = await response.json()
			assertEquals(response.status, 200, JSON.stringify(body))
			assertEquals(body.choices[0].message.content, "real socket reply")
			assert(
				proxy.requests.some((request) =>
					new URL(request.url).pathname.endsWith("/chat/completions")
				),
				"inference did not use the channel-bound proxy",
			)
			assert(
				proxy.requests.every((request) => request.proxyAuthorization === expectedAuth),
				"every inference request must authenticate to the selected proxy",
			)
		})
	} finally {
		await gw.stop()
		await proxy.shutdown()
		await upstream.shutdown()
		await scratch.cleanup()
	}
})
