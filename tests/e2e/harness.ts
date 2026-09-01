/**
 * Shared harness for end-to-end tests that use real sockets.
 *
 * The unit suite replaces `globalThis.fetch`, so it cannot show that the
 * gateway serializes a request onto a wire, streams chunked bytes back with
 * correct framing, completes a WebSocket upgrade, or survives a peer that dies
 * mid-response. These tests spawn the real `main.ts` and a real upstream server
 * and let actual bytes flow between them.
 *
 * Ports are allocated by the OS rather than hard-coded so test files never
 * collide with each other or with a gateway the developer happens to be running.
 */

/** Behaviours a fake upstream can be told to exhibit. */
export type UpstreamMode =
	| "ok"
	| "stream"
	| "stream-abrupt-close"
	| "stream-slow"
	| "hang"
	| "500"
	| "404"
	| "429"
	| "html-200"
	| "malformed-sse"

export interface FakeUpstream {
	/** Base URL to configure as a channel, e.g. `http://127.0.0.1:1234/v1`. */
	readonly baseUrl: string
	readonly port: number
	/** Total requests received. */
	readonly hits: number
	/** Paths seen, in order. */
	readonly paths: readonly string[]
	/** Authorization headers seen, in order. */
	readonly auths: readonly string[]
	/** How many streams were cancelled by the gateway (client disconnect). */
	readonly cancels: number
	setMode(mode: UpstreamMode): void
	/** Reset counters without restarting. */
	resetCounters(): void
	shutdown(): Promise<void>
}

/** Ask the OS for a free port. */
export function freePort(): number {
	const l = Deno.listen({ hostname: "127.0.0.1", port: 0 })
	const { port } = l.addr as Deno.NetAddr
	l.close()
	return port
}

const enc = new TextEncoder()

function sseFrame(delta: unknown, finish: string | null = null, model = "e2e-stream") {
	return {
		id: "chatcmpl-e2e",
		object: "chat.completion.chunk",
		created: 1,
		model,
		choices: [{ index: 0, delta, finish_reason: finish }],
	}
}

/**
 * Start an upstream that speaks OpenAI protocol over a real socket.
 *
 * `tls` serves HTTPS with the supplied cert so certificate handling and SNI can
 * be exercised; without it the listener is plain HTTP.
 */
export function startFakeUpstream(
	opts: { mode?: UpstreamMode; tls?: { cert: string; key: string }; models?: string[] } = {},
): FakeUpstream {
	let mode: UpstreamMode = opts.mode ?? "ok"
	const models = opts.models ?? ["e2e-model", "e2e-stream"]
	const port = freePort()
	const paths: string[] = []
	const auths: string[] = []
	let hits = 0
	let cancels = 0

	const handler = async (req: Request): Promise<Response> => {
		hits++
		const url = new URL(req.url)
		paths.push(url.pathname)
		auths.push(req.headers.get("authorization") ?? "(none)")

		if (url.pathname.endsWith("/models")) {
			return Response.json({
				object: "list",
				data: models.map((id) => ({ id, object: "model" })),
			})
		}

		// Reject a request with no model, the way a real inference endpoint does.
		// Capability probing POSTs an empty `{}` precisely to see that rejection: an
		// endpoint that answers 200 to it is indistinguishable from a stub or a
		// retired route, and is treated as unusable. Answering a probe with a
		// pretend completion would make this fake more permissive than any real
		// provider and hide that check from every test built on it.
		let probeBody: Record<string, unknown> = {}
		if (req.method === "POST") {
			probeBody = await req.clone().json().catch(() => ({}))
		}
		if (req.method === "POST" && !probeBody.model) {
			return Response.json(
				{ error: { message: "you must provide a model parameter", type: "invalid_request_error" } },
				{ status: 400 },
			)
		}

		switch (mode) {
			case "hang":
				await new Promise((r) => setTimeout(r, 120_000))
				return new Response("never")
			case "500":
				return new Response("upstream exploded", { status: 500 })
			case "404":
				return new Response("no such endpoint", { status: 404 })
			case "429":
				return new Response("slow down", { status: 429, headers: { "retry-after": "1" } })
			case "html-200":
				// A WAF error page wearing a 200. Must not count as success.
				return new Response("<html><body>Access Denied</body></html>", {
					status: 200,
					headers: { "content-type": "text/html" },
				})
			case "malformed-sse":
				return new Response("data: {not json at all\n\n", {
					headers: { "content-type": "text/event-stream" },
				})
		}

		if (mode === "stream" || mode === "stream-abrupt-close" || mode === "stream-slow") {
			let cancelled = false
			const body = new ReadableStream<Uint8Array>({
				async start(controller) {
					const send = (o: unknown) =>
						controller.enqueue(enc.encode(`data: ${JSON.stringify(o)}\n\n`))
					try {
						send(sseFrame({ role: "assistant", content: "" }))
						for (const piece of ["Hello", " from", " a", " real", " socket"]) {
							if (cancelled) return
							send(sseFrame({ content: piece }))
							await new Promise((r) => setTimeout(r, mode === "stream-slow" ? 120 : 15))
						}
						if (mode === "stream-abrupt-close") {
							// Die mid-stream, before [DONE]: the common real failure.
							controller.error(new Error("upstream vanished"))
							return
						}
						if (cancelled) return
						send(sseFrame({}, "stop"))
						send({
							id: "chatcmpl-e2e",
							object: "chat.completion.chunk",
							choices: [],
							usage: { prompt_tokens: 11, completion_tokens: 5, total_tokens: 16 },
						})
						controller.enqueue(enc.encode("data: [DONE]\n\n"))
						controller.close()
					} catch {
						// Controller already closed by a cancel; nothing to do.
					}
				},
				cancel() {
					cancelled = true
					cancels++
				},
			})
			return new Response(body, {
				headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
			})
		}

		return Response.json({
			id: "chatcmpl-e2e",
			object: "chat.completion",
			created: 1,
			model: models[0],
			choices: [{
				index: 0,
				message: { role: "assistant", content: "real socket reply" },
				finish_reason: "stop",
			}],
			usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
		})
	}

	const server = opts.tls
		? Deno.serve({
			hostname: "127.0.0.1",
			port,
			cert: opts.tls.cert,
			key: opts.tls.key,
			onListen: () => {},
		}, handler)
		: Deno.serve({ hostname: "127.0.0.1", port, onListen: () => {} }, handler)

	return {
		baseUrl: `${opts.tls ? "https" : "http"}://127.0.0.1:${port}/v1`,
		port,
		get hits() {
			return hits
		},
		get paths() {
			return paths
		},
		get auths() {
			return auths
		},
		get cancels() {
			return cancels
		},
		setMode: (m) => {
			mode = m
		},
		resetCounters: () => {
			hits = 0
			cancels = 0
			paths.length = 0
			auths.length = 0
		},
		shutdown: () => server.shutdown().catch(() => {}),
	}
}

export interface Gateway {
	readonly url: string
	readonly port: number
	readonly adminHeaders: Record<string, string>
	/** Everything the process has written to stdout/stderr so far. */
	output(): string
	stop(): Promise<void>
}

/**
 * A throwaway self-signed certificate for a TLS upstream.
 *
 * `algorithm: "sha256"` is essential. `selfsigned` signs with SHA-1 by default,
 * and rustls refuses to even parse that signature
 * (`UnsupportedSignatureAlgorithmContext`) — it fails before issuer or hostname
 * checks are reached, which makes the failure look like a trust problem and
 * invites disabling verification to work around it. With SHA-256 the cert
 * validates cleanly as its own trust anchor, so tests can keep verification on:
 * pass the PEM via `DENO_CERT` to a spawned gateway, or `caCerts` for an
 * in-process connection.
 */
export async function selfSignedCert(
	opts: { hostnames?: string[] } = {},
): Promise<{ cert: string; key: string }> {
	const { generate } = await import("selfsigned")
	const names = opts.hostnames ?? ["localhost"]
	const pems = generate([{ name: "commonName", value: names[0] }], {
		days: 1,
		keySize: 2048,
		algorithm: "sha256",
		extensions: [{
			name: "subjectAltName",
			altNames: [
				...names.map((value) => ({ type: 2, value })),
				{ type: 7, ip: "127.0.0.1" },
			],
		}],
	} as never)
	return { cert: pems.cert, key: pems.private }
}

const REPO_ROOT = new URL("../../", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")

/**
 * Non-secret parent paths Deno needs to resolve the same module cache after
 * `clearEnv` removes the rest of the process environment.
 *
 * `DENO_DIR` is often unset: Deno then derives its cache from LOCALAPPDATA on
 * Windows, HOME on macOS, or XDG_CACHE_HOME/HOME on Linux. Dropping all of
 * those made every spawned gateway use a fresh implicit cache and attempt to
 * download JSR/npm dependencies. In an offline test run the child exited before
 * binding, while the harness misleadingly polled `/health` for 30 seconds.
 */
function denoRuntimePathEnv(): Record<string, string> {
	const inherited: Record<string, string> = {}
	for (
		const name of [
			"DENO_DIR",
			"LOCALAPPDATA",
			"USERPROFILE",
			"HOME",
			"XDG_CACHE_HOME",
			"TMPDIR",
			"TEMP",
			"TMP",
		]
	) {
		const value = Deno.env.get(name)
		if (value) inherited[name] = value
	}
	return inherited
}

/**
 * Spawn the real gateway process and wait until it serves `/health`.
 *
 * A spawned process (rather than `buildApp` in-process) is deliberate: it covers
 * the startup chain — env validation, KV open, logger config, chat store init,
 * first-run key generation, `Deno.serve` bind — which nothing else exercises.
 */
export async function startGateway(
	opts: {
		dataDir: string
		adminToken?: string
		env?: Record<string, string>
		/** Fail the caller if health is not reached within this budget. */
		timeoutMs?: number
		/**
		 * Accept the self-signed certificate of a TLS test upstream. Only affects
		 * validation; the handshake itself is real.
		 */
		ignoreCertErrors?: boolean
	},
): Promise<Gateway> {
	const port = freePort()
	const adminToken = opts.adminToken ?? "e2e-token-0123456789abcdef"
	await Deno.mkdir(opts.dataDir, { recursive: true })

	const child = new Deno.Command(Deno.execPath(), {
		args: [
			"run",
			"--unstable-kv",
			"-A",
			...(opts.ignoreCertErrors
				? ["--unsafely-ignore-certificate-errors=localhost,127.0.0.1"]
				: []),
			"main.ts",
		],
		cwd: REPO_ROOT,
		clearEnv: true,
		env: {
			...denoRuntimePathEnv(),
			DATA_DIR: opts.dataDir,
			PORT: String(port),
			HOST: "127.0.0.1",
			ADMIN_TOKEN: adminToken,
			SHUTDOWN_TIMEOUT_MS: "5000",
			SystemRoot: Deno.env.get("SystemRoot") ?? "C:\\Windows",
			PATH: Deno.env.get("PATH") ?? "",
			...opts.env,
		},
		stdout: "piped",
		stderr: "piped",
	}).spawn()
	let exitStatus: Deno.CommandStatus | undefined
	const childStatus = child.status.then((status) => {
		exitStatus = status
		return status
	})

	const chunks: Uint8Array[] = []
	const outputReaders = [child.stdout.getReader(), child.stderr.getReader()]
	const pumps = outputReaders.map(async (reader) => {
		while (true) {
			const { done, value } = await reader.read()
			if (done) return
			if (value?.byteLength) chunks.push(value)
		}
	})
	const dec = new TextDecoder()
	const output = () => dec.decode(concat(chunks))

	const stop = async () => {
		// A child cannot be sent a console-ctrl event from Deno on Windows, so use
		// the process handle Deno already owns. An external `taskkill` can be denied
		// in a sandbox; swallowing that failure and awaiting `child.status` then
		// hangs the whole suite. The gateway starts no OS child processes, so there
		// is no process tree to preserve here. Graceful shutdown ordering is covered
		// by unit tests against createShutdownSequence instead.
		if (Deno.build.os === "windows") {
			try {
				child.kill("SIGKILL")
			} catch { /* already gone */ }
		} else {
			try {
				child.kill("SIGTERM")
			} catch { /* already gone */ }
		}
		// Windows can leave a pending read on a killed child's pipe even after the
		// process has disappeared. The async iterator then keeps the entire test
		// alive forever. We no longer need additional output after an intentional
		// stop, so release both pipe reads explicitly before joining the pumps.
		await Promise.allSettled(outputReaders.map((reader) => reader.cancel()))
		await childStatus.catch(() => {})
		await Promise.allSettled(pumps)
	}

	const url = `http://127.0.0.1:${port}`
	const deadline = Date.now() + (opts.timeoutMs ?? 30_000)
	while (Date.now() < deadline) {
		if (exitStatus) {
			await Promise.allSettled(pumps)
			const tail = output()
			throw new Error(
				`gateway exited before becoming healthy (code ${exitStatus.code}). Output:\n${tail}`,
			)
		}
		try {
			const r = await fetch(`${url}/health`)
			await r.body?.cancel()
			if (r.ok) {
				return {
					url,
					port,
					adminHeaders: {
						Authorization: `Bearer ${adminToken}`,
						"content-type": "application/json",
					},
					output,
					stop,
				}
			}
		} catch {
			// not listening yet
		}
		await new Promise((r) => setTimeout(r, 150))
	}
	const tail = output()
	await stop()
	throw new Error(`gateway did not become healthy in time. Output:\n${tail}`)
}

function concat(chunks: Uint8Array[]): Uint8Array {
	let total = 0
	for (const c of chunks) total += c.length
	const out = new Uint8Array(total)
	let at = 0
	for (const c of chunks) {
		out.set(c, at)
		at += c.length
	}
	return out
}

/** Register a channel pointing at `baseUrl`. Throws with the server's reasons. */
export async function configureChannel(
	gw: Gateway,
	opts: {
		name?: string
		baseUrl: string
		apiKey?: string
		priority?: number
		models?: string[]
		anthropicBaseUrl?: string
	},
): Promise<string> {
	const openai: Record<string, unknown> = { baseUrl: opts.baseUrl }
	if (opts.models) openai.models = opts.models
	const body: Record<string, unknown> = {
		name: opts.name ?? "e2e-upstream",
		enabled: true,
		priority: opts.priority ?? 1,
		apiKey: opts.apiKey ?? "sk-upstream-secret",
		compat: opts.anthropicBaseUrl
			? { openai, anthropic: { baseUrl: opts.anthropicBaseUrl } }
			: { openai },
	}
	const res = await fetch(`${gw.url}/api/admin/channels`, {
		method: "POST",
		headers: gw.adminHeaders,
		body: JSON.stringify(body),
	})
	const parsed = await res.json()
	if (!res.ok) {
		throw new Error(`channel creation failed (${res.status}): ${JSON.stringify(parsed)}`)
	}
	return parsed.channel.id as string
}

/** Read the gateway proxy key, so requests can authenticate as a client. */
export async function getProxyKey(gw: Gateway): Promise<string> {
	const res = await fetch(`${gw.url}/api/admin/settings/proxy-key`, { headers: gw.adminHeaders })
	if (!res.ok) throw new Error(`could not read proxy key: ${res.status}`)
	return (await res.json()).proxyApiKey as string
}

/** Client headers carrying the proxy key. */
export function clientHeaders(proxyKey: string): Record<string, string> {
	return { Authorization: `Bearer ${proxyKey}`, "content-type": "application/json" }
}

/** Poll until `check` returns true, or throw. */
export async function waitFor(
	check: () => boolean | Promise<boolean>,
	opts: { timeoutMs?: number; intervalMs?: number; what?: string } = {},
): Promise<void> {
	const deadline = Date.now() + (opts.timeoutMs ?? 10_000)
	while (Date.now() < deadline) {
		if (await check()) return
		await new Promise((r) => setTimeout(r, opts.intervalMs ?? 100))
	}
	throw new Error(`timed out waiting for ${opts.what ?? "condition"}`)
}

/**
 * Read an SSE body, recording when each network chunk arrived.
 *
 * The arrival timestamps are the point: they distinguish genuine incremental
 * delivery from a response that was buffered whole and handed over at once.
 */
export async function readSse(
	res: Response,
): Promise<{ text: string; arrivals: number[]; dataLines: string[]; error?: string }> {
	const dec = new TextDecoder()
	const arrivals: number[] = []
	let text = ""
	const t0 = Date.now()
	if (!res.body) return { text, arrivals, dataLines: [] }
	const reader = res.body.getReader()
	try {
		while (true) {
			const { done, value } = await reader.read()
			if (done) break
			arrivals.push(Date.now() - t0)
			text += dec.decode(value, { stream: true })
		}
	} catch (err) {
		return {
			text,
			arrivals,
			dataLines: text.split("\n").filter((l) => l.startsWith("data: ")),
			error: String(err),
		}
	}
	return { text, arrivals, dataLines: text.split("\n").filter((l) => l.startsWith("data: ")) }
}

/** A unique scratch directory under the OS temp dir, plus its cleanup. */
export async function scratchDir(
	label: string,
): Promise<{ path: string; cleanup: () => Promise<void> }> {
	const path = await Deno.makeTempDir({ prefix: `heimdall-e2e-${label}-` })
	return {
		path,
		cleanup: async () => {
			await Deno.remove(path, { recursive: true }).catch(() => {})
		},
	}
}
