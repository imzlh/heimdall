import { assertEquals, assertRejects } from "@std/assert"
import {
	PLUGIN_API_VERSION,
	type PluginInvocationLimits,
	type PluginManifest,
} from "../api/index.ts"
import { ExternalPluginHost } from "./external-host.ts"
import { CredentialBroker } from "./external-security.ts"

const manifest: PluginManifest = {
	id: "external-test",
	name: "External test plugin",
	version: "1.0.0",
	apiVersion: PLUGIN_API_VERSION,
	roles: ["source"],
	config: { fields: [] },
	trust: "isolated-process",
}

const limits: PluginInvocationLimits = {
	timeoutMs: 1_000,
	maxActive: 1,
	maxActivePerInstance: 1,
	maxRequestBytes: 1_024,
	maxResponseBytes: 1_024,
	maxRestarts: 1,
}

function scriptedHost(
	script: string,
	overrides: Partial<PluginInvocationLimits> = {},
	restartBackoffMs = 0,
) {
	return new ExternalPluginHost({
		manifest,
		limits: { ...limits, ...overrides },
		command: {
			command: Deno.execPath(),
			args: ["eval", script],
			env: {},
		},
		restartBackoffMs,
	})
}

const hello = JSON.stringify({
	type: "hello",
	apiVersions: [PLUGIN_API_VERSION],
	manifest,
})

const ndjsonWorker = `
const decoder = new TextDecoder()
const encoder = new TextEncoder()
let buffered = ""
await Deno.stdout.write(encoder.encode(${JSON.stringify(hello)} + "\\n"))
for await (const chunk of Deno.stdin.readable) {
	buffered += decoder.decode(chunk, { stream: true })
	let newline
	while ((newline = buffered.indexOf("\\n")) >= 0) {
		const line = buffered.slice(0, newline)
		buffered = buffered.slice(newline + 1)
		if (!line) continue
		const message = JSON.parse(line)
		if (message.type !== "request") continue
		const delay = message.params?.delay ?? 0
		setTimeout(async () => {
			await Deno.stdout.write(encoder.encode(JSON.stringify({
				type: "result",
				id: message.id,
				result: message.params?.value,
			}) + "\\n"))
		}, delay)
	}
}
`

Deno.test("ExternalPluginHost starts an isolated child with a cleared environment", async () => {
	const host = new ExternalPluginHost({
		manifest,
		limits,
		command: {
			command: Deno.execPath(),
			args: ["eval", "setInterval(() => {}, 1_000)"],
			env: {},
		},
		restartBackoffMs: 0,
	})
	try {
		const child = host.start()
		assertEquals(host.running, true)
		assertEquals(host.start(), child)
	} finally {
		await host.stop()
	}
	assertEquals(host.running, false)
})

Deno.test("ExternalPluginHost bounds restart attempts", async () => {
	const host = new ExternalPluginHost({
		manifest,
		limits,
		command: {
			command: Deno.execPath(),
			args: ["eval", "setInterval(() => {}, 1_000)"],
			env: {},
		},
		restartBackoffMs: 0,
	})
	try {
		host.start()
		await host.restart()
		assertEquals(host.restartCount, 1)
		await assertRejects(() => host.restart(), Error, "restart limit exhausted")
	} finally {
		await host.stop()
	}
})

Deno.test("ExternalPluginHost cancels an automatic restart during backoff", async () => {
	const host = scriptedHost(
		`
const encoder = new TextEncoder()
await Deno.stdout.write(encoder.encode(${JSON.stringify(hello)} + "\\n"))
Deno.exit(0)
`,
		{ maxRestarts: 2 },
		200,
	)
	try {
		host.start()
		for (let index = 0; index < 100 && host.restartCount === 0; index++) {
			await new Promise((resolve) => setTimeout(resolve, 2))
		}
		assertEquals(host.restartCount, 1)
		// The crashed child is gone and restart() is sleeping. stop() must make
		// that pending restart obsolete so disposal cannot leak a new child.
		await host.stop()
		await new Promise((resolve) => setTimeout(resolve, 260))
		assertEquals(host.running, false)
	} finally {
		await host.stop()
	}
})

Deno.test("ExternalPluginHost recovers the outbound queue after a failed write", async () => {
	const root = await Deno.makeTempDir()
	const launchFile = `${root}/launches`
	const script = `
const launchFile = ${JSON.stringify(launchFile)}
let launches = 0
try {
  launches = Number(await Deno.readTextFile(launchFile))
} catch {
  // First launch has no marker yet.
}
launches += 1
await Deno.writeTextFile(launchFile, String(launches))
const encoder = new TextEncoder()
const decoder = new TextDecoder()
await Deno.stdout.write(encoder.encode(${JSON.stringify(hello)} + "\\n"))
if (launches === 1) {
  // Close the read side after hello so the host's welcome write fails. The
  // restarted child must still be able to send its welcome and accept work.
  Deno.stdin.close()
  await new Promise((resolve) => setTimeout(resolve, 50))
  Deno.exit(0)
}
let buffered = ""
for await (const chunk of Deno.stdin.readable) {
  buffered += decoder.decode(chunk, { stream: true })
  let newline
  while ((newline = buffered.indexOf("\\n")) >= 0) {
    const line = buffered.slice(0, newline)
    buffered = buffered.slice(newline + 1)
    if (!line) continue
    const message = JSON.parse(line)
    if (message.type === "request") {
      await Deno.stdout.write(encoder.encode(JSON.stringify({
        type: "result", id: message.id, result: "recovered",
      }) + "\\n"))
    }
  }
}
`
	const host = scriptedHost(script, { maxRestarts: 2 })
	try {
		await assertRejects(() => host.invoke("first"), Error)
		for (let index = 0; index < 100 && host.restartCount === 0; index++) {
			await new Promise((resolve) => setTimeout(resolve, 2))
		}
		assertEquals(host.restartCount, 1)
		assertEquals(await host.invoke("second"), "recovered")
	} finally {
		await host.stop()
		await Deno.remove(root, { recursive: true })
	}
})

Deno.test("ExternalPluginHost rejects trusted in-process manifests", async () => {
	await assertRejects(
		() =>
			Promise.resolve().then(() =>
				new ExternalPluginHost({
					manifest: { ...manifest, trust: "in-process" },
					limits,
					command: { command: Deno.execPath() },
				})
			),
		TypeError,
		"isolated-process trust",
	)
})

Deno.test("ExternalPluginHost correlates concurrent out-of-order NDJSON results", async () => {
	const host = scriptedHost(ndjsonWorker)
	try {
		const slow = host.invoke("echo", { value: "slow", delay: 40 })
		const fast = host.invoke("echo", { value: "fast", delay: 0 })
		assertEquals(await fast, "fast")
		assertEquals(await slow, "slow")
	} finally {
		await host.stop()
	}
})

Deno.test("ExternalPluginHost gates requests until the hello handshake succeeds", async () => {
	const script = `
const decoder = new TextDecoder()
const encoder = new TextEncoder()
let buffered = ""
let requestBeforeWelcome = false
let welcomed = false
const reader = (async () => {
	for await (const chunk of Deno.stdin.readable) {
		buffered += decoder.decode(chunk, { stream: true })
		let newline
		while ((newline = buffered.indexOf("\\n")) >= 0) {
			const line = buffered.slice(0, newline)
			buffered = buffered.slice(newline + 1)
			if (!line) continue
			const message = JSON.parse(line)
			if (message.type === "request" && !welcomed) requestBeforeWelcome = true
			if (message.type === "welcome") {
				welcomed = true
				continue
			}
			if (welcomed && message.type === "request") {
				await Deno.stdout.write(encoder.encode(JSON.stringify({
					type: "result", id: message.id, result: requestBeforeWelcome,
				}) + "\\n"))
				return
			}
		}
	}
})()
await new Promise(resolve => setTimeout(resolve, 30))
await Deno.stdout.write(encoder.encode(${JSON.stringify(hello)} + "\\n"))
await reader
`
	const host = scriptedHost(script)
	try {
		assertEquals(await host.invoke("probe"), false)
	} finally {
		await host.stop()
	}
})

Deno.test("ExternalPluginHost sends cancellation and rejects an aborted invocation", async () => {
	const script = `
const decoder = new TextDecoder()
const encoder = new TextEncoder()
await Deno.stdout.write(encoder.encode(${JSON.stringify(hello)} + "\\n"))
let buffered = ""
for await (const chunk of Deno.stdin.readable) {
	buffered += decoder.decode(chunk, { stream: true })
	for (const line of buffered.split("\\n")) {
		if (!line) continue
		const message = JSON.parse(line)
		if (message.type === "cancel") Deno.exit(0)
	}
	buffered = ""
}
`
	const host = scriptedHost(script)
	const controller = new AbortController()
	try {
		const invocation = host.invoke("wait", undefined, { signal: controller.signal })
		controller.abort(new Error("cancelled by test"))
		await assertRejects(() => invocation, Error, "cancelled by test")
	} finally {
		await host.stop()
	}
})

Deno.test("ExternalPluginHost times out stalled invocations", async () => {
	const host = scriptedHost(
		`
const encoder = new TextEncoder()
await Deno.stdout.write(encoder.encode(${JSON.stringify(hello)} + "\\n"))
setInterval(() => {}, 1_000)
`,
		{ timeoutMs: 30 },
	)
	try {
		await assertRejects(() => host.invoke("wait"), Error, "timed out")
	} finally {
		await host.stop()
	}
})

Deno.test("ExternalPluginHost rejects an oversized individual NDJSON frame", async () => {
	const host = scriptedHost(
		`
const encoder = new TextEncoder()
await Deno.stdout.write(encoder.encode(${JSON.stringify(hello)} + "\\n"))
await new Promise(resolve => setTimeout(resolve, 10))
await Deno.stdout.write(encoder.encode(JSON.stringify({
	type: "result", id: "1", result: "x".repeat(300),
}) + "\\n"))
`,
		{ maxResponseBytes: 200 },
	)
	try {
		await assertRejects(() => host.invoke("large"), Error, "size limit")
	} finally {
		await host.stop()
	}
})

Deno.test("ExternalPluginHost restarts after a malformed inbound frame", async () => {
	const marker = await Deno.makeTempFile({ prefix: "heimdall-external-host-" })
	await Deno.remove(marker)
	const script = `
const marker = ${JSON.stringify(marker)}
const encoder = new TextEncoder()
const decoder = new TextDecoder()
let firstRun = true
try {
\tawait Deno.stat(marker)
\tfirstRun = false
} catch {}
await Deno.writeTextFile(marker, "seen")
await Deno.stdout.write(encoder.encode(${JSON.stringify(hello)} + "\\n"))
if (firstRun) {
\tawait Deno.stdout.write(encoder.encode(JSON.stringify({ type: "result", id: "1" }) + "\\n"))
\tawait new Promise(resolve => setTimeout(resolve, 60_000))
} else {
\tlet buffered = ""
\tfor await (const chunk of Deno.stdin.readable) {
\t\tbuffered += decoder.decode(chunk, { stream: true })
\t\tlet newline
\t\twhile ((newline = buffered.indexOf("\\n")) >= 0) {
\t\t\tconst line = buffered.slice(0, newline)
\t\t\tbuffered = buffered.slice(newline + 1)
\t\t\tif (!line) continue
\t\t\tconst message = JSON.parse(line)
\t\t\tif (message.type === "request") {
\t\t\t\tawait Deno.stdout.write(encoder.encode(JSON.stringify({
\t\t\t\t\ttype: "result", id: message.id, result: "recovered",
\t\t\t\t}) + "\\n"))
\t\t\t\tDeno.exit(0)
\t\t\t}
\t\t}
\t}
}
`
	const host = scriptedHost(script)
	try {
		await assertRejects(
			() => host.invoke("malformed"),
			Error,
			"invalid external plugin message",
		)
		for (let index = 0; index < 100 && host.restartCount === 0; index++) {
			await new Promise((resolve) => setTimeout(resolve, 10))
		}
		assertEquals(host.restartCount, 1)
		assertEquals(await host.invoke("after-restart"), "recovered")
	} finally {
		await host.stop()
		await Deno.remove(marker).catch(() => {})
	}
})

Deno.test("ExternalPluginHost rejects work on crash and automatically restarts", async () => {
	const host = scriptedHost(`
const encoder = new TextEncoder()
await Deno.stdout.write(encoder.encode(${JSON.stringify(hello)} + "\\n"))
for await (const _chunk of Deno.stdin.readable) Deno.exit(7)
`)
	try {
		await assertRejects(() => host.invoke("crash"), Error, "exited")
		for (let index = 0; index < 50 && host.restartCount === 0; index++) {
			await new Promise((resolve) => setTimeout(resolve, 10))
		}
		assertEquals(host.restartCount, 1)
		assertEquals(host.running, true)
	} finally {
		await host.stop()
	}
})

Deno.test("ExternalPluginHost serves allowed credentials through the broker call chain", async () => {
	const allowedManifest: PluginManifest = {
		...manifest,
		permissions: { credentials: ["upstream"] },
	}
	const allowedHello = JSON.stringify({
		type: "hello",
		apiVersions: [PLUGIN_API_VERSION],
		manifest: allowedManifest,
	})
	const script = `
const decoder = new TextDecoder()
const encoder = new TextEncoder()
let buffered = ""
await Deno.stdout.write(encoder.encode(${JSON.stringify(allowedHello)} + "\\n"))
for await (const chunk of Deno.stdin.readable) {
	buffered += decoder.decode(chunk, { stream: true })
	let newline
	while ((newline = buffered.indexOf("\\n")) >= 0) {
		const line = buffered.slice(0, newline)
		buffered = buffered.slice(newline + 1)
		if (!line) continue
		const message = JSON.parse(line)
		if (message.type === "welcome") {
			await Deno.stdout.write(encoder.encode(JSON.stringify({
				type: "broker_request",
				id: "broker-1",
				method: "credential.resolve",
				params: { name: "upstream" },
			}) + "\\n"))
			continue
		}
		if (message.type === "broker_result") {
			await Deno.stdout.write(encoder.encode(JSON.stringify({
				type: "result",
				id: "1",
				result: message.result,
			}) + "\\n"))
		}
	}
}
`
	const host = new ExternalPluginHost({
		manifest: allowedManifest,
		limits,
		command: { command: Deno.execPath(), args: ["eval", script], env: {} },
		credentialBroker: new CredentialBroker({ upstream: "broker-secret" }),
		restartBackoffMs: 0,
	})
	try {
		assertEquals(await host.invoke("credential-test"), "broker-secret")
	} finally {
		await host.stop()
	}
})

Deno.test("ExternalPluginHost broker rejects a non-allowlisted network origin", async () => {
	const networkManifest: PluginManifest = {
		...manifest,
		permissions: { network: ["https://allowed.example"] },
	}
	const networkHello = JSON.stringify({
		type: "hello",
		apiVersions: [PLUGIN_API_VERSION],
		manifest: networkManifest,
	})
	const script = `
const decoder = new TextDecoder()
const encoder = new TextEncoder()
let buffered = ""
await Deno.stdout.write(encoder.encode(${JSON.stringify(networkHello)} + "\\n"))
for await (const chunk of Deno.stdin.readable) {
	buffered += decoder.decode(chunk, { stream: true })
	let newline
	while ((newline = buffered.indexOf("\\n")) >= 0) {
		const line = buffered.slice(0, newline)
		buffered = buffered.slice(newline + 1)
		if (!line) continue
		const message = JSON.parse(line)
		if (message.type === "welcome") {
			await Deno.stdout.write(encoder.encode(JSON.stringify({
				type: "broker_request",
				id: "broker-network-denied",
				method: "network.fetch",
				params: { url: "https://denied.example/resource" },
			}) + "\\n"))
			continue
		}
		if (message.type === "broker_error") {
			await Deno.stdout.write(encoder.encode(JSON.stringify({
				type: "result",
				id: "1",
				result: message.error,
			}) + "\\n"))
		}
	}
}
`
	const host = new ExternalPluginHost({
		manifest: networkManifest,
		limits,
		command: { command: Deno.execPath(), args: ["eval", script], env: {} },
		restartBackoffMs: 0,
	})
	try {
		assertEquals(await host.invoke("network-denied"), {
			code: "permission_denied",
			message: "network origin denied: https://denied.example",
		})
	} finally {
		await host.stop()
	}
})

Deno.test("ExternalPluginHost broker does not automatically follow redirects", async () => {
	const controller = new AbortController()
	let redirectedRequests = 0
	const server = Deno.serve(
		{ hostname: "127.0.0.1", port: 0, signal: controller.signal },
		(request) => {
			const path = new URL(request.url).pathname
			if (path === "/redirected") {
				redirectedRequests++
				return new Response("followed")
			}
			return new Response(null, { status: 302, headers: { location: "/redirected" } })
		},
	)
	const origin = `http://127.0.0.1:${server.addr.port}`
	const networkManifest: PluginManifest = {
		...manifest,
		permissions: { network: [origin] },
	}
	const networkHello = JSON.stringify({
		type: "hello",
		apiVersions: [PLUGIN_API_VERSION],
		manifest: networkManifest,
	})
	const script = `
const decoder = new TextDecoder()
const encoder = new TextEncoder()
let buffered = ""
await Deno.stdout.write(encoder.encode(${JSON.stringify(networkHello)} + "\\n"))
for await (const chunk of Deno.stdin.readable) {
	buffered += decoder.decode(chunk, { stream: true })
	let newline
	while ((newline = buffered.indexOf("\\n")) >= 0) {
		const line = buffered.slice(0, newline)
		buffered = buffered.slice(newline + 1)
		if (!line) continue
		const message = JSON.parse(line)
		if (message.type === "welcome") {
			await Deno.stdout.write(encoder.encode(JSON.stringify({
				type: "broker_request",
				id: "broker-redirect",
				method: "network.fetch",
				params: { url: ${JSON.stringify(origin + "/start")} },
			}) + "\\n"))
			continue
		}
		if (message.type === "broker_result") {
			await Deno.stdout.write(encoder.encode(JSON.stringify({
				type: "result",
				id: "1",
				result: message.result,
			}) + "\\n"))
		}
	}
}
`
	const host = new ExternalPluginHost({
		manifest: networkManifest,
		limits,
		command: { command: Deno.execPath(), args: ["eval", script], env: {} },
		restartBackoffMs: 0,
	})
	try {
		const result = await host.invoke("network-redirect") as {
			status: number
			headers: Record<string, string>
			body: number[]
		}
		assertEquals(result.status, 302)
		assertEquals(result.headers.location, "/redirected")
		assertEquals(result.body, [])
		assertEquals(redirectedRequests, 0)
	} finally {
		await host.stop()
		controller.abort()
		await server.finished
	}
})

Deno.test("ExternalPluginHost broker rejects an oversized network response", async () => {
	const controller = new AbortController()
	const server = Deno.serve(
		{ hostname: "127.0.0.1", port: 0, signal: controller.signal },
		() => new Response("x".repeat(512)),
	)
	const origin = `http://127.0.0.1:${server.addr.port}`
	const networkManifest: PluginManifest = {
		...manifest,
		permissions: { network: [origin] },
	}
	const networkHello = JSON.stringify({
		type: "hello",
		apiVersions: [PLUGIN_API_VERSION],
		manifest: networkManifest,
	})
	const script = `
const decoder = new TextDecoder()
const encoder = new TextEncoder()
let buffered = ""
await Deno.stdout.write(encoder.encode(${JSON.stringify(networkHello)} + "\\n"))
for await (const chunk of Deno.stdin.readable) {
	buffered += decoder.decode(chunk, { stream: true })
	let newline
	while ((newline = buffered.indexOf("\\n")) >= 0) {
		const line = buffered.slice(0, newline)
		buffered = buffered.slice(newline + 1)
		if (!line) continue
		const message = JSON.parse(line)
		if (message.type === "welcome") {
			await Deno.stdout.write(encoder.encode(JSON.stringify({
				type: "broker_request",
				id: "broker-large-response",
				method: "network.fetch",
				params: { url: ${JSON.stringify(origin + "/large")} },
			}) + "\\n"))
			continue
		}
		if (message.type === "broker_error") {
			await Deno.stdout.write(encoder.encode(JSON.stringify({
				type: "result",
				id: "1",
				result: message.error,
			}) + "\\n"))
		}
	}
}
`
	const host = new ExternalPluginHost({
		manifest: networkManifest,
		limits: { ...limits, maxResponseBytes: 400 },
		command: { command: Deno.execPath(), args: ["eval", script], env: {} },
		restartBackoffMs: 0,
	})
	try {
		assertEquals(await host.invoke("network-large-response"), {
			code: "response_too_large",
			message: "brokered network response exceeds size limit",
		})
	} finally {
		await host.stop()
		controller.abort()
		await server.finished
	}
})
