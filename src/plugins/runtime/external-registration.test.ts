import { assertEquals, assertRejects } from "@std/assert"
import type { PluginContext } from "../../../src/types/plugin.ts"
import type { Channel } from "../../../src/types/channel.ts"
import type { PluginPackageManifest } from "../api/index.ts"
import { validatePluginManifest } from "./validation.ts"
import { createExternalPluginRegistration, ExternalPluginFacade } from "./external-registration.ts"

const manifest: PluginPackageManifest = {
	id: "facade-test",
	name: "Facade test",
	version: "1.0.0",
	apiVersion: "1",
	roles: ["account"],
	config: { fields: [{ key: "SITE_PASSWORD", label: "Site password", type: "password" }] },
	permissions: { credentials: ["API_KEY"] },
	limits: { timeoutMs: 5_000 },
	trust: "isolated-process",
	hooks: { balance: true, checkin: false },
	entry: "mod.js",
}

function scriptHost(script: string) {
	return { command: Deno.execPath(), args: ["eval", script], env: {} }
}

const hello = JSON.stringify({
	type: "hello",
	apiVersions: ["1"],
	manifest: { id: manifest.id, name: manifest.name },
})

/** Child that answers every request with the credential it brokered plus the request params. */
const echoWorker = `
const decoder = new TextDecoder()
const encoder = new TextEncoder()
let buffered = ""
let pending = null
const write = (message) => Deno.stdout.write(encoder.encode(JSON.stringify(message) + "\\n"))
await Deno.stdout.write(encoder.encode(${JSON.stringify(hello)} + "\\n"))
for await (const chunk of Deno.stdin.readable) {
	buffered += decoder.decode(chunk, { stream: true })
	let newline
	while ((newline = buffered.indexOf("\\n")) >= 0) {
		const line = buffered.slice(0, newline)
		buffered = buffered.slice(newline + 1)
		if (!line) continue
		const message = JSON.parse(line)
		if (message.type === "request") {
			pending = message
			await write({
				type: "broker_request",
				id: "cred",
				method: "credential.resolve",
				params: { name: "API_KEY" },
			})
		} else if (message.type === "broker_result") {
			await write({
				type: "result",
				id: pending.id,
				result: { credential: message.result, params: pending.params },
			})
		}
	}
}
`

function testContext(overrides: Partial<PluginContext> = {}): PluginContext {
	return {
		channel: { id: "ch-1", name: "Channel One" } as Channel,
		apiKey: "sk-first-secret",
		extra: { SITE_PASSWORD: "pw-1", note: "hello" },
		log: () => {},
		kv: { get: () => Promise.resolve(null), set: () => Promise.resolve() },
		...overrides,
	}
}

Deno.test("external registration requires isolated-process trust", () => {
	assertRejects(
		() =>
			Promise.resolve().then(() =>
				createExternalPluginRegistration({ ...manifest, trust: "in-process" }, {
					packageRoot: new URL("file:///tmp/"),
				})
			),
		TypeError,
		"isolated-process trust",
	)
})

Deno.test("external facade exposes only declared hooks with manifest metadata", () => {
	const facade = createExternalPluginRegistration(manifest, {
		packageRoot: new URL("file:///tmp/"),
		command: scriptHost(echoWorker),
	}).create() as ExternalPluginFacade
	assertEquals(typeof facade.queryBalance, "function")
	assertEquals(facade.doCheckin, undefined)
	assertEquals(facade.discoverModels, undefined)
	assertEquals(facade.healthProbe, undefined)
	assertEquals(facade.id, "facade-test")
	assertEquals(facade.fields, manifest.config.fields)
	assertEquals(facade.activeHosts, 0)
	return facade.dispose()
})

Deno.test("external facade forwards hooks over RPC and strips secret fields from params", async () => {
	const facade = createExternalPluginRegistration(manifest, {
		packageRoot: new URL("file:///tmp/"),
		command: scriptHost(echoWorker),
	}).create() as ExternalPluginFacade
	try {
		const result = await facade.queryBalance!(testContext({
			baseUrl: "https://api.example.com",
		})) as {
			credential: string
			params: { channel: { id: string; name: string }; baseUrl?: string; extra: unknown }
		}
		// The channel API key and password fields travel only via the broker.
		assertEquals(result.credential, "sk-first-secret")
		assertEquals(result.params, {
			channel: { id: "ch-1", name: "Channel One" },
			baseUrl: "https://api.example.com",
			extra: { note: "hello" },
		})
		assertEquals(facade.activeHosts, 1)
	} finally {
		await facade.dispose()
	}
	assertEquals(facade.activeHosts, 0)
})

Deno.test("external facade refreshes broker credentials between invocations", async () => {
	const facade = createExternalPluginRegistration(manifest, {
		packageRoot: new URL("file:///tmp/"),
		command: scriptHost(echoWorker),
	}).create() as ExternalPluginFacade
	try {
		const first = await facade.queryBalance!(testContext()) as { credential: string }
		assertEquals(first.credential, "sk-first-secret")
		const second = await facade.queryBalance!(testContext({
			apiKey: "sk-second-secret",
		})) as { credential: string }
		assertEquals(second.credential, "sk-second-secret")
		assertEquals(facade.activeHosts, 1)
	} finally {
		await facade.dispose()
	}
})

Deno.test("external facade cannot resolve undeclared credentials", async () => {
	const child = `
const decoder = new TextDecoder()
const encoder = new TextEncoder()
let buffered = ""
let pending = null
const write = (message) => Deno.stdout.write(encoder.encode(JSON.stringify(message) + "\\n"))
await Deno.stdout.write(encoder.encode(${JSON.stringify(hello)} + "\\n"))
for await (const chunk of Deno.stdin.readable) {
	buffered += decoder.decode(chunk, { stream: true })
	let newline
	while ((newline = buffered.indexOf("\\n")) >= 0) {
		const line = buffered.slice(0, newline)
		buffered = buffered.slice(newline + 1)
		if (!line) continue
		const message = JSON.parse(line)
		if (message.type === "request") {
			pending = message
			await write({
				type: "broker_request",
				id: "cred",
				method: "credential.resolve",
				params: { name: "API_KEY" },
			})
		} else if (message.type === "broker_error") {
			await write({ type: "result", id: pending.id, result: message.error })
		}
	}
}
`
	const facade = createExternalPluginRegistration(
		{ ...manifest, permissions: {} },
		{ packageRoot: new URL("file:///tmp/"), command: scriptHost(child) },
	).create() as ExternalPluginFacade
	try {
		const error = await facade.queryBalance!(testContext()) as {
			code: string
			message: string
		}
		assertEquals(error.code, "permission_denied")
		assertEquals(error.message, "credential permission denied: API_KEY")
	} finally {
		await facade.dispose()
	}
})

Deno.test("external manifest validation rejects bad hook and runtime declarations", () => {
	assertEquals(
		validatePluginManifest({
			...manifest,
			hooks: { balance: "yes" } as unknown as { balance?: boolean },
		}),
		["invalid plugin hook declaration: balance"],
	)
	assertEquals(
		validatePluginManifest({ ...manifest, hooks: { nope: true } as never }),
		["invalid plugin hook declaration: nope"],
	)
	assertEquals(
		validatePluginManifest({ ...manifest, runtime: { args: [7] as never } }),
		["runtime args are invalid"],
	)
	assertEquals(
		validatePluginManifest({ ...manifest, runtime: { command: "" } }),
		["runtime command is invalid"],
	)
	assertEquals(
		validatePluginManifest({ ...manifest, trust: "in-process", runtime: { command: "x" } }),
		["runtime launch spec requires isolated-process trust"],
	)
})
