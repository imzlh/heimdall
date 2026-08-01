/**
 * End-to-end coverage for TLS: the gateway talking to an HTTPS upstream, and the
 * SSRF-hardened image fetch performing its own handshake.
 *
 * Every real provider is HTTPS, yet the rest of the suite either replaces
 * `globalThis.fetch` or serves plain HTTP, so no test has ever completed a TLS
 * handshake. Two things go unverified without this file:
 *
 *   1. The proxy path over a real encrypted connection — that request framing,
 *      incremental SSE flushing, capability probing and credential forwarding all
 *      survive a TLS transport rather than only cleartext.
 *   2. `orchestrator.ts`'s pinned image fetch, which bypasses `fetch()` to defeat
 *      DNS rebinding: it resolves the host itself, validates the address, opens a
 *      TCP socket to that exact IP, then calls `Deno.startTls` with the original
 *      hostname so SNI and certificate verification stay intact. It also hand-rolls
 *      the HTTP/1.1 request and response parsing. All of that had only ever run
 *      against injected fakes.
 *
 * Certificates here are generated per test with SHA-256. `selfsigned`'s default
 * SHA-1 signature is rejected outright by rustls
 * (`UnsupportedSignatureAlgorithmContext`), which is why `harness.ts`'s
 * `selfSignedCert()` can only be used together with
 * `--unsafely-ignore-certificate-errors`. With SHA-256 the same self-signed
 * certificate validates cleanly as its own trust anchor, so the tests below can
 * pin trust explicitly — via `DENO_CERT` for the spawned gateway and `caCerts`
 * for in-process connections — and keep certificate verification switched on.
 */
import { assert, assertEquals, assertMatch, assertStringIncludes } from "@std/assert"
import { generate } from "selfsigned"
import {
	clientHeaders,
	configureChannel,
	freePort,
	type Gateway,
	getProxyKey,
	readSse,
	scratchDir,
	selfSignedCert,
	startFakeUpstream,
	startGateway,
} from "./harness.ts"
import { downloadGeneratedImageUrlForTesting } from "../../src/chat/orchestrator.ts"

/** The upstream credential configured by `configureChannel`. Must never leak. */
const UPSTREAM_KEY = "sk-upstream-secret"

/**
 * Fail fast instead of letting a stalled socket or handshake hold the suite.
 *
 * The abandoned body keeps running past the deadline, so its later rejection is
 * swallowed on purpose: otherwise it would surface as an unhandled rejection
 * attributed to an unrelated test.
 */
function withDeadline<T>(ms: number, what: string, body: () => Promise<T>): Promise<T> {
	const running = body()
	running.catch(() => {})
	let timer: ReturnType<typeof setTimeout> | undefined
	const guard = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`${what} exceeded ${ms}ms`)), ms)
	})
	return Promise.race([running, guard]).finally(() => {
		if (timer !== undefined) clearTimeout(timer)
	}) as Promise<T>
}

/**
 * A throwaway certificate that rustls will actually accept.
 *
 * `algorithm: "sha256"` is the load-bearing part: node-forge signs with SHA-1 by
 * default and rustls refuses to parse that signature at all, so a SHA-1 cert
 * fails before hostname or issuer checks are ever reached. `altNames` covers
 * every name the tests present for SNI.
 */
function testCert(extraNames: string[] = []): { cert: string; key: string } {
	const pems = generate([{ name: "commonName", value: "localhost" }], {
		days: 1,
		keySize: 2048,
		algorithm: "sha256",
		extensions: [{
			name: "subjectAltName",
			altNames: [
				{ type: 2, value: "localhost" },
				...extraNames.map((value) => ({ type: 2, value })),
				{ type: 7, ip: "127.0.0.1" },
			],
		}],
	})
	return { cert: pems.cert, key: pems.private }
}

interface TlsEnv {
	gw: Gateway
	upstream: ReturnType<typeof startFakeUpstream>
	cert: string
}

/**
 * Spawn a gateway plus an HTTPS upstream, with the upstream's certificate trusted.
 *
 * Trust is pinned through `DENO_CERT` rather than disabling verification, so these
 * tests exercise a fully validated handshake: chain, expiry and hostname are all
 * checked against the certificate the upstream actually serves.
 */
async function withTlsUpstream(
	label: string,
	body: (env: TlsEnv) => Promise<void>,
): Promise<void> {
	const scratch = await scratchDir(label)
	const { cert, key } = testCert()
	const upstream = startFakeUpstream({ tls: { cert, key } })
	const certPath = `${scratch.path}/upstream-ca.pem`
	await Deno.writeTextFile(certPath, cert)
	const gw = await startGateway({
		dataDir: `${scratch.path}/data`,
		env: { DENO_CERT: certPath },
	})
	try {
		await body({ gw, upstream, cert })
	} finally {
		await gw.stop()
		await upstream.shutdown()
		await scratch.cleanup()
	}
}

interface AdminChannel {
	id: string
	name: string
	compat?: { openai?: { baseUrl?: string } }
	capabilities?: {
		openai?: { reachable?: boolean; endpoints?: Record<string, boolean>; models?: string[] }
		error?: string
	}
	health?: { healthy?: boolean; lastError?: string }
}

async function listChannels(gw: Gateway): Promise<AdminChannel[]> {
	const res = await fetch(`${gw.url}/api/admin/channels`, { headers: gw.adminHeaders })
	assertEquals(res.status, 200)
	return (await res.json()).channels as AdminChannel[]
}

/**
 * A non-streaming completion over HTTPS has to work before anything subtler
 * matters: it is the shape of nearly every production request, and a TLS-only
 * failure in request framing or connection reuse would break all of them.
 */
Deno.test("tls: non-streaming inference reaches an HTTPS upstream", async () => {
	await withTlsUpstream(
		"tls-basic",
		({ gw, upstream }) =>
			withDeadline(60_000, "https completion", async () => {
				await configureChannel(gw, { baseUrl: upstream.baseUrl })
				// Guard the premise: a plain-HTTP baseUrl would make this test vacuous.
				assertMatch(upstream.baseUrl, /^https:\/\//)
				const channels = await listChannels(gw)
				assertEquals(channels.length, 1)
				assertEquals(channels[0].compat?.openai?.baseUrl, upstream.baseUrl)

				const before = upstream.hits
				const key = await getProxyKey(gw)
				const res = await fetch(`${gw.url}/v1/chat/completions`, {
					method: "POST",
					headers: clientHeaders(key),
					body: JSON.stringify({
						model: "e2e-model",
						messages: [{ role: "user", content: "hi" }],
					}),
				})
				const body = await res.json()
				assertEquals(res.status, 200, `unexpected status: ${JSON.stringify(body)}`)
				assertEquals(body.choices[0].message.content, "real socket reply")
				assert(
					upstream.hits > before,
					"the completion must have crossed the TLS connection to the upstream",
				)
			}),
	)
})

/**
 * Streaming is where TLS can silently break the user-visible behaviour: if
 * records are buffered until the response ends, the client still receives correct
 * bytes but tokens stop appearing progressively. The multi-chunk assertion is the
 * point of this test — a single arrival means the stream was collected whole.
 */
Deno.test("tls: SSE streams incrementally over TLS", async () => {
	await withTlsUpstream(
		"tls-stream",
		({ gw, upstream }) =>
			withDeadline(60_000, "https stream", async () => {
				await configureChannel(gw, { baseUrl: upstream.baseUrl })
				upstream.setMode("stream")
				const key = await getProxyKey(gw)
				const res = await fetch(`${gw.url}/v1/chat/completions`, {
					method: "POST",
					headers: clientHeaders(key),
					body: JSON.stringify({
						model: "e2e-stream",
						stream: true,
						messages: [{ role: "user", content: "go" }],
					}),
				})
				assertEquals(res.status, 200)
				assertStringIncludes(res.headers.get("content-type") ?? "", "text/event-stream")

				const { text, arrivals, dataLines, error } = await readSse(res)
				assertEquals(error, undefined, `stream failed: ${error}`)
				assertStringIncludes(text, "Hello")
				assert(text.trimEnd().endsWith("data: [DONE]"), "the stream must terminate with [DONE]")
				assert(dataLines.length > 3, `expected several SSE frames, got ${dataLines.length}`)
				assert(
					arrivals.length > 1,
					`TLS records must be flushed incrementally, but the body arrived in ` +
						`${arrivals.length} chunk(s)`,
				)
			}),
	)
})

/**
 * Capability probing runs on save and decides which models the channel is allowed
 * to serve. It uses a different code path from inference, so an HTTPS-only
 * failure here would leave a healthy-looking channel that routes nothing.
 */
Deno.test("tls: capability probing discovers models over TLS", async () => {
	await withTlsUpstream(
		"tls-probe",
		({ gw, upstream }) =>
			withDeadline(60_000, "https probe", async () => {
				upstream.resetCounters()
				await configureChannel(gw, { baseUrl: upstream.baseUrl })
				assert(
					upstream.paths.some((p) => p.endsWith("/v1/models")),
					`probe should have listed models over TLS, saw paths: ${JSON.stringify(upstream.paths)}`,
				)

				const channels = await listChannels(gw)
				assertEquals(channels.length, 1)
				const caps = channels[0].capabilities
				assert(caps, "the saved channel must carry a capability snapshot")
				assertEquals(caps.error, undefined)
				assertEquals(caps.openai?.reachable, true, `probe not reachable: ${JSON.stringify(caps)}`)
				assertEquals(caps.openai?.endpoints?.models, true)
				// The upstream advertises exactly these two ids; discovery must reflect them.
				assertEquals([...(caps.openai?.models ?? [])].sort(), ["e2e-model", "e2e-stream"])
			}),
	)
})

/**
 * The negative case that gives the others their meaning: with the certificate
 * untrusted, the upstream must be unreachable. If traffic ever flows here, then
 * verification is off globally and none of the tests above prove anything about
 * certificates.
 *
 * Two gateways run against the *same* upstream, differing only in whether the
 * certificate is trusted. That isolates the certificate as the single variable —
 * an untrusted upstream that merely looked broken for some other reason would let
 * the trusted half fail too.
 */
Deno.test("tls: an untrusted certificate makes the upstream unusable", async () => {
	const scratch = await scratchDir("tls-untrusted")
	const { cert, key } = testCert()
	const upstream = startFakeUpstream({ tls: { cert, key } })
	const certPath = `${scratch.path}/upstream-ca.pem`
	await Deno.writeTextFile(certPath, cert)
	// No DENO_CERT and no --unsafely-ignore-certificate-errors: nothing vouches
	// for this certificate.
	const untrusting = await startGateway({ dataDir: `${scratch.path}/untrusting` })
	let trusting: Gateway | undefined
	try {
		await withDeadline(120_000, "untrusted https", async () => {
			// Probing reports the source unreachable across every endpoint.
			const probe = await fetch(`${untrusting.url}/api/admin/channels/probe`, {
				method: "POST",
				headers: untrusting.adminHeaders,
				body: JSON.stringify({
					name: "untrusted",
					enabled: true,
					priority: 1,
					apiKey: UPSTREAM_KEY,
					compat: { openai: { baseUrl: upstream.baseUrl } },
				}),
			})
			assertEquals(probe.status, 200)
			const probed = (await probe.json()).capabilities as AdminChannel["capabilities"]
			assertEquals(
				probed?.openai?.reachable,
				false,
				`an untrusted upstream must not probe as reachable: ${JSON.stringify(probed)}`,
			)
			assertEquals(probed?.openai?.endpoints?.models, false)
			assertEquals(probed?.openai?.endpoints?.chat, false)

			// Probe-on-save then refuses the channel outright, so the operator cannot
			// persist a source the gateway is unable to contact. A manual model list
			// does not buy an exemption.
			const created = await fetch(`${untrusting.url}/api/admin/channels`, {
				method: "POST",
				headers: untrusting.adminHeaders,
				body: JSON.stringify({
					name: "untrusted",
					enabled: true,
					priority: 1,
					apiKey: UPSTREAM_KEY,
					compat: { openai: { baseUrl: upstream.baseUrl, models: ["e2e-model"] } },
				}),
			})
			assertEquals(created.status, 400, "an unreachable TLS source must not be saved")
			const failure = await created.json()
			assertEquals(failure.error.type, "validation_error")
			assert(
				Array.isArray(failure.error.reasons) && failure.error.reasons.length > 0,
				`the rejection must explain itself: ${JSON.stringify(failure)}`,
			)
			assertEquals(await listChannels(untrusting), [], "no channel may have been persisted")

			// The decisive evidence: the upstream's request handler never ran. The
			// connection died during the handshake, so no HTTP request was ever
			// exchanged — this is certificate verification, not an HTTP-level refusal.
			assertEquals(
				upstream.hits,
				0,
				`no request may reach an untrusted upstream, saw paths ${JSON.stringify(upstream.paths)}`,
			)

			// With no channel saved there is nothing to route to, and the client is told
			// so rather than being handed a silent empty success.
			const proxyKey = await getProxyKey(untrusting)
			const res = await fetch(`${untrusting.url}/v1/chat/completions`, {
				method: "POST",
				headers: clientHeaders(proxyKey),
				body: JSON.stringify({
					model: "e2e-model",
					messages: [{ role: "user", content: "hi" }],
				}),
			})
			const text = await res.text()
			assertEquals(res.status, 503, `expected no-upstream failure, got ${res.status}: ${text}`)
			assert(
				!text.includes("real socket reply"),
				"no upstream payload may reach the client across a rejected certificate",
			)
			assertEquals(upstream.hits, 0, "the proxy attempt must not have reached the upstream either")

			// Control: the same upstream, same certificate, now trusted. This must
			// succeed, which proves the failures above were caused by trust alone.
			trusting = await startGateway({
				dataDir: `${scratch.path}/trusting`,
				env: { DENO_CERT: certPath },
			})
			await configureChannel(trusting, { baseUrl: upstream.baseUrl })
			assert(upstream.hits > 0, "the trusting gateway must reach the same upstream")
			const okKey = await getProxyKey(trusting)
			const okRes = await fetch(`${trusting.url}/v1/chat/completions`, {
				method: "POST",
				headers: clientHeaders(okKey),
				body: JSON.stringify({
					model: "e2e-model",
					messages: [{ role: "user", content: "hi" }],
				}),
			})
			const okBody = await okRes.json()
			assertEquals(okRes.status, 200, `the trusted control must succeed: ${JSON.stringify(okBody)}`)
			assertEquals(okBody.choices[0].message.content, "real socket reply")
		})
	} finally {
		await untrusting.stop()
		await trusting?.stop()
		await upstream.shutdown()
		await scratch.cleanup()
	}
})

/**
 * The upstream credential must travel to the provider and stop there. A key that
 * is echoed to the caller or written to logs is a credential disclosure, and the
 * TLS path is worth checking separately because it builds its own request.
 */
Deno.test("tls: the upstream key crosses TLS but never leaks", async () => {
	await withTlsUpstream(
		"tls-secret",
		({ gw, upstream }) =>
			withDeadline(60_000, "credential handling", async () => {
				await configureChannel(gw, { baseUrl: upstream.baseUrl, apiKey: UPSTREAM_KEY })
				const key = await getProxyKey(gw)
				const res = await fetch(`${gw.url}/v1/chat/completions`, {
					method: "POST",
					headers: clientHeaders(key),
					body: JSON.stringify({
						model: "e2e-model",
						messages: [{ role: "user", content: "hi" }],
					}),
				})
				const raw = await res.text()
				assertEquals(res.status, 200, `unexpected status: ${raw}`)

				assert(
					upstream.auths.includes(`Bearer ${UPSTREAM_KEY}`),
					`the upstream key must be presented over TLS, saw: ${JSON.stringify(upstream.auths)}`,
				)
				// The client's own key is not the upstream's, and must not be swapped in.
				assert(
					!upstream.auths.includes(`Bearer ${key}`),
					"the client's proxy key must never be forwarded upstream",
				)
				assert(!raw.includes(UPSTREAM_KEY), "the upstream key must not appear in the response body")
				for (const [name, value] of res.headers) {
					assert(!value.includes(UPSTREAM_KEY), `the upstream key leaked in header ${name}`)
				}
				assert(
					!gw.output().includes(UPSTREAM_KEY),
					"the upstream key must not be written to gateway output",
				)

				// The admin API is authenticated but still must not hand back the secret.
				const admin = await fetch(`${gw.url}/api/admin/channels`, { headers: gw.adminHeaders })
				const adminBody = await admin.text()
				assert(
					!adminBody.includes(UPSTREAM_KEY),
					"the admin channel listing must return a masked key, not the secret",
				)
			}),
	)
})

/**
 * The harness's own `selfSignedCert()` plus `ignoreCertErrors` must keep working,
 * because that is the pairing other TLS tests will reach for. The certificate it
 * produces is signed with SHA-1, which rustls will not validate under any trust
 * configuration, so the two are only usable together — this guards the
 * combination rather than the certificate.
 *
 * Verification being off makes this weaker than the tests above, which is why it
 * is not the only HTTPS coverage: the handshake, SNI and encryption are still
 * real, but nothing here constrains certificate checking.
 */
Deno.test("tls: the harness self-signed cert works with certificate errors ignored", async () => {
	const scratch = await scratchDir("tls-harness-cert")
	const { cert, key } = await selfSignedCert()
	const upstream = startFakeUpstream({ tls: { cert, key } })
	const gw = await startGateway({
		dataDir: `${scratch.path}/data`,
		ignoreCertErrors: true,
	})
	try {
		await withDeadline(60_000, "ignored-cert https", async () => {
			await configureChannel(gw, { baseUrl: upstream.baseUrl })
			const proxyKey = await getProxyKey(gw)
			const res = await fetch(`${gw.url}/v1/chat/completions`, {
				method: "POST",
				headers: clientHeaders(proxyKey),
				body: JSON.stringify({
					model: "e2e-model",
					messages: [{ role: "user", content: "hi" }],
				}),
			})
			const body = await res.json()
			assertEquals(res.status, 200, `unexpected status: ${JSON.stringify(body)}`)
			assertEquals(body.choices[0].message.content, "real socket reply")
			assert(upstream.hits > 0, "the request must have crossed the TLS connection")
		})
	} finally {
		await gw.stop()
		await upstream.shutdown()
		await scratch.cleanup()
	}
})

/** A tiny valid PNG, so the download path sees a real image content type. */
const PNG_BYTES = new Uint8Array([
	0x89,
	0x50,
	0x4e,
	0x47,
	0x0d,
	0x0a,
	0x1a,
	0x0a,
	0x00,
	0x00,
	0x00,
	0x0d,
	0x49,
	0x48,
	0x44,
	0x52,
	0x00,
	0x00,
	0x00,
	0x01,
	0x00,
	0x00,
	0x00,
	0x01,
	0x08,
	0x06,
	0x00,
	0x00,
	0x00,
	0x1f,
	0x15,
	0xc4,
	0x89,
])

/**
 * The hostname the pinned fetch is asked for. It must be a name (not a literal
 * IP) so DNS resolution and address validation actually run, and it must not be
 * `localhost` or `*.local`, which `isSafeGeneratedImageUrl` rejects outright.
 */
const PINNED_HOST = "images.pinned-e2e.test"

interface PinnedServer {
	port: number
	cert: string
	/** `host` header values the server received, proving what the client sent. */
	readonly hosts: readonly string[]
	shutdown(): Promise<void>
}

/**
 * An HTTPS server that returns a PNG, either with `content-length` or chunked.
 *
 * The pinned fetch parses HTTP/1.1 by hand, so both framings need to be exercised
 * over a real TLS stream rather than a fake duplex.
 */
function startPinnedImageServer(framing: "identity" | "chunked"): PinnedServer {
	const { cert, key } = testCert([PINNED_HOST])
	const port = freePort()
	const hosts: string[] = []
	const server = Deno.serve({
		hostname: "127.0.0.1",
		port,
		cert,
		key,
		onListen: () => {},
	}, (req) => {
		hosts.push(req.headers.get("host") ?? "(none)")
		if (framing === "identity") {
			return new Response(PNG_BYTES, {
				headers: {
					"content-type": "image/png",
					"content-length": String(PNG_BYTES.length),
				},
			})
		}
		// Deno applies chunked framing itself when the length is unknown.
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(PNG_BYTES.subarray(0, 8))
				controller.enqueue(PNG_BYTES.subarray(8))
				controller.close()
			},
		})
		return new Response(body, { headers: { "content-type": "image/png" } })
	})
	return {
		port,
		cert,
		get hosts() {
			return hosts
		},
		shutdown: () => server.shutdown().catch(() => {}),
	}
}

interface PinnedDial {
	ip: string
	port: number
	hostname: string
}

/**
 * Drive the pinned download against a real TLS server, recording what it dialled.
 *
 * The connector performs the same two steps as production
 * (`defaultPinnedTlsConnector`): `Deno.connect` to a bare IP, then
 * `Deno.startTls` with the original hostname for SNI. Two deviations are
 * unavoidable in a test and are deliberately narrow:
 *
 *   - `caCerts` pins trust to the throwaway certificate instead of the system
 *     roots. Verification still runs, and it is the hostname from the URL that is
 *     verified against the certificate.
 *   - The socket is dialled at 127.0.0.1 while `remoteAddr` reports the public
 *     address that was validated. `pinnedHttpsGet` re-checks `remoteAddr` against
 *     the private-range blocklist, and a loopback peer would be rejected — as it
 *     should be. Only a globally routable listener could avoid this, which is not
 *     something a test can arrange.
 *
 * Everything else is the production path: the address the code chooses to dial,
 * the handshake, the hand-written request, and all response parsing.
 */
async function fetchPinnedImage(
	server: PinnedServer,
	opts: { publicIp?: string } = {},
): Promise<{ bytes: Uint8Array; mime: string; name: string; dials: PinnedDial[] }> {
	const publicIp = opts.publicIp ?? "93.184.216.34"
	const dials: PinnedDial[] = []
	const open: Deno.TlsConn[] = []
	try {
		const result = await downloadGeneratedImageUrlForTesting(
			`https://${PINNED_HOST}:${server.port}/generated.png`,
			{
				resolveDns: async (hostname, type) => {
					assertEquals(hostname, PINNED_HOST, "the pinned fetch must resolve the URL's host")
					return type === "A" ? [publicIp] : []
				},
				connect: async (ip, port, hostname) => {
					dials.push({ ip, port, hostname })
					const tcp = await Deno.connect({ hostname: "127.0.0.1", port, transport: "tcp" })
					const tls = await Deno.startTls(tcp, {
						hostname,
						caCerts: [server.cert],
						alpnProtocols: ["http/1.1"],
					})
					open.push(tls)
					return {
						readable: tls.readable,
						writable: tls.writable,
						remoteAddr: { transport: "tcp", hostname: ip, port },
						close: () => tls.close(),
					}
				},
			},
		)
		return { ...result, dials }
	} finally {
		for (const conn of open) {
			try {
				conn.close()
			} catch {
				// Already closed by the download path or the peer.
			}
		}
	}
}

/**
 * The pinned image fetch exists to stop DNS rebinding: it validates an address
 * and must then connect to that exact address, with SNI and certificate checks
 * still applied to the original hostname. Proving the handshake completes matters
 * because the whole mechanism is hand-rolled — `Deno.startTls` on a raw socket
 * plus manual HTTP/1.1 — and a mistake there fails every remote image, or worse,
 * silently drops the certificate check.
 */
Deno.test("tls: the pinned image fetch completes a real handshake", async () => {
	const server = startPinnedImageServer("identity")
	try {
		await withDeadline(60_000, "pinned image download", async () => {
			const { bytes, mime, name, dials } = await fetchPinnedImage(server)

			assertEquals(mime, "image/png")
			assertEquals(name, "generated.png")
			assertEquals(bytes, PNG_BYTES, "the decrypted image bytes must match what was served")

			// The dialled address is the one DNS returned, not a re-resolved name:
			// this is the anti-rebinding property.
			assertEquals(dials.length, 1, `expected exactly one dial, got ${dials.length}`)
			assertEquals(dials[0].ip, "93.184.216.34")
			assertEquals(dials[0].port, server.port)
			// SNI and certificate verification use the URL's hostname, never the IP.
			assertEquals(dials[0].hostname, PINNED_HOST)

			// The request that crossed the tunnel addressed the original host, so the
			// upstream sees a normal virtual-host request.
			assertEquals(server.hosts, [`${PINNED_HOST}:${server.port}`])
		})
	} finally {
		await server.shutdown()
	}
})

/**
 * Chunked responses are the default whenever a provider streams an image without
 * a known length, and the chunk parser is hand-written. Running it over TLS
 * checks that record boundaries — which do not line up with chunk boundaries —
 * are reassembled correctly.
 */
Deno.test("tls: the pinned image fetch parses a chunked response", async () => {
	const server = startPinnedImageServer("chunked")
	try {
		await withDeadline(60_000, "pinned chunked download", async () => {
			const { bytes, mime, dials } = await fetchPinnedImage(server)
			assertEquals(mime, "image/png")
			assertEquals(bytes, PNG_BYTES, "chunked framing must reassemble to the exact image")
			assertEquals(dials.length, 1)
			assertEquals(dials[0].hostname, PINNED_HOST)
		})
	} finally {
		await server.shutdown()
	}
})

/**
 * Address validation must hold at the moment of dialling, not only at resolution
 * time. A hostname that resolves into a private range is the classic SSRF probe
 * for cloud metadata and internal services, and it must fail before any socket is
 * opened — the request must never reach a listener at all.
 */
Deno.test("tls: the pinned image fetch refuses a private resolved address", async () => {
	const server = startPinnedImageServer("identity")
	try {
		await withDeadline(60_000, "pinned private address", async () => {
			let failure: unknown
			try {
				// 169.254.169.254 is the cloud metadata endpoint this guard exists for.
				await fetchPinnedImage(server, { publicIp: "169.254.169.254" })
			} catch (err) {
				failure = err
			}
			assert(failure instanceof Error, "a private resolved address must be rejected")
			assertStringIncludes(failure.message, "disallowed address")
			assertEquals(
				server.hosts.length,
				0,
				"no request may reach the server when the address is disallowed",
			)
		})
	} finally {
		await server.shutdown()
	}
})
