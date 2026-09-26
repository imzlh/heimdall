/**
 * A real HTTP forward proxy for end-to-end tests.
 *
 * Deno's custom HttpClient sends ordinary HTTP requests in absolute form and
 * adds Proxy-Authorization itself. Keeping this helper on a real socket proves
 * that traffic crossed the configured proxy rather than merely asserting that
 * a `client` property was passed to a mocked fetch implementation.
 */

export interface ForwardProxyRequest {
	method: string
	url: string
	proxyAuthorization: string | null
}

export interface ForwardProxy {
	readonly url: string
	readonly port: number
	readonly hits: number
	readonly requests: readonly ForwardProxyRequest[]
	reset(): void
	shutdown(): Promise<void>
}

export interface ForwardProxyOptions {
	requireBasicAuth?: { username: string; password: string }
}

const HOP_BY_HOP_HEADERS = [
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"proxy-connection",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
] as const

function forwardedHeaders(source: Headers): Headers {
	const headers = new Headers(source)
	for (const name of HOP_BY_HOP_HEADERS) headers.delete(name)
	// The target authority, not the proxy request, owns Host.
	headers.delete("host")
	return headers
}

function expectedBasicAuth(credentials: { username: string; password: string }): string {
	return `Basic ${btoa(`${credentials.username}:${credentials.password}`)}`
}

function isLoopbackTarget(url: URL): boolean {
	return url.hostname === "127.0.0.1" || url.hostname === "localhost" ||
		url.hostname === "[::1]" || url.hostname === "::1"
}

/** Start a loopback-only forward proxy suitable for Deno.createHttpClient tests. */
export function startForwardProxy(options: ForwardProxyOptions = {}): ForwardProxy {
	const requests: ForwardProxyRequest[] = []
	const server = Deno.serve({
		hostname: "127.0.0.1",
		port: 0,
		onListen: () => {},
	}, async (request) => {
		requests.push({
			method: request.method,
			url: request.url,
			proxyAuthorization: request.headers.get("proxy-authorization"),
		})

		if (
			options.requireBasicAuth &&
			request.headers.get("proxy-authorization") !==
				expectedBasicAuth(options.requireBasicAuth)
		) {
			return new Response("proxy authentication required", {
				status: 407,
				headers: { "proxy-authenticate": 'Basic realm="heimdall-test"' },
			})
		}

		if (request.method === "CONNECT") {
			return new Response("CONNECT is not needed by this HTTP-only test proxy", {
				status: 501,
			})
		}

		let target: URL
		try {
			target = new URL(request.url)
		} catch {
			return new Response("invalid absolute-form proxy target", { status: 400 })
		}
		if (target.protocol !== "http:" || !isLoopbackTarget(target)) {
			return new Response("test proxy only permits loopback HTTP targets", { status: 403 })
		}

		try {
			const upstream = await fetch(target, {
				method: request.method,
				headers: forwardedHeaders(request.headers),
				body: request.method === "GET" || request.method === "HEAD"
					? undefined
					: request.body,
				redirect: "error",
			})
			return new Response(upstream.body, {
				status: upstream.status,
				statusText: upstream.statusText,
				headers: forwardedHeaders(upstream.headers),
			})
		} catch (error) {
			return Response.json({
				error: error instanceof Error ? error.message : String(error),
			}, { status: 502 })
		}
	})
	const port = (server.addr as Deno.NetAddr).port

	return {
		url: `http://127.0.0.1:${port}`,
		port,
		get hits() {
			return requests.length
		},
		get requests() {
			return requests
		},
		reset() {
			requests.length = 0
		},
		shutdown: () => server.shutdown().catch(() => {}),
	}
}
