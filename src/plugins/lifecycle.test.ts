import {
	assertEquals,
	assertExists,
	assertRejects,
	assertStringIncludes,
	assertThrows,
} from "@std/assert"
import { assertSafePluginPath, PluginLifecycleManager } from "./lifecycle.ts"
import { forgetBundledPackageRoot, registerBundledPackageRoot } from "./package-roots.ts"
import { closeKv, setKvForTesting } from "../store/kv.ts"
import type { PluginRegistration } from "./runtime/index.ts"
import { ExternalPluginFacade } from "./runtime/index.ts"
import type { BalanceInfo, Plugin, PluginContext } from "../types/plugin.ts"
import type { Channel } from "../types/channel.ts"

Deno.test("plugin paths reject traversal, encoded traversal, backslashes, and unsupported types", () => {
	for (const path of ["../secret.ts", "%2e%2e/secret.ts", "dir\\secret.ts", "/secret.ts"]) {
		assertThrows(() => assertSafePluginPath(path, "entry"), TypeError)
	}
	// Every bundled manifest writes its entry as `./mod.ts`. URL resolution and
	// this guard must agree on that, or the package cannot be loaded or have its
	// assets served through the managed path.
	assertSafePluginPath("./mod.ts", "entry")
	assertSafePluginPath("./config.html", "asset")
	assertSafePluginPath("nested/config.html", "asset")
	// Only the leading marker is tolerated; interior dot segments are not.
	for (const path of ["./../secret.ts", "dir/./mod.ts", "dir/../mod.ts", "./"]) {
		assertThrows(() => assertSafePluginPath(path, "entry"), TypeError)
	}
	assertThrows(
		() => assertSafePluginPath("mod.exe", "entry"),
		TypeError,
		"unsupported entry file type",
	)
	assertThrows(
		() => assertSafePluginPath("assets/archive.zip", "asset"),
		TypeError,
		"unsupported asset file type",
	)
})

Deno.test({
	name: "plugin manifest UI entry becomes an authenticated admin extension",
	permissions: { read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const root = await Deno.makeTempDir()
		const packageUrl = new URL(`file:///${root.replaceAll("\\", "/")}/`)
		let captured: PluginRegistration<Plugin> | undefined
		try {
			await Deno.writeTextFile(
				new URL("manifest.json", packageUrl),
				JSON.stringify({
					id: "managed-ui",
					name: "Managed UI",
					version: "1.0.0",
					apiVersion: "1",
					roles: ["ui"],
					config: { fields: [] },
					permissions: { assets: ["panel.js"] },
					ui: { entry: "panel.js", title: "Managed Panel" },
					trust: "in-process",
					entry: "mod.ts",
				}),
			)
			await Deno.writeTextFile(
				new URL("mod.ts", packageUrl),
				`export const registration = { manifest: { id: "managed-ui", name: "Managed UI", version: "1.0.0", apiVersion: "1", roles: ["ui"], config: { fields: [] }, trust: "in-process" }, create: () => ({}) }`,
			)
			await Deno.writeTextFile(
				new URL("panel.js", packageUrl),
				"export const init = () => {}",
			)
			const manager = new PluginLifecycleManager({
				register: (registration) => {
					captured = registration
				},
				unregister: () => Promise.resolve(),
			})
			await manager.install(packageUrl.href)
			const capability = captured?.businessCapabilities?.[0]
			assertExists(capability)
			assertEquals(await capability.invoke(undefined, { deadline: Date.now() + 1_000 }), [{
				id: "managed-ui",
				title: "Managed Panel",
				href: "/api/admin/plugins/managed-ui/assets/panel.js",
			}])
		} finally {
			closeKv()
			await Deno.remove(root, { recursive: true })
		}
	},
})

Deno.test({
	name: "plugin lifecycle persists install state and supports disable and uninstall",
	permissions: { read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const root = await Deno.makeTempDir()
		const packageUrl = new URL(`file:///${root.replaceAll("\\", "/")}/`)
		const registered: string[] = []
		const removed: string[] = []
		try {
			await Deno.writeTextFile(
				new URL("manifest.json", packageUrl),
				JSON.stringify({
					id: "managed-test",
					name: "Managed Test",
					version: "1.0.0",
					apiVersion: "1",
					roles: ["account"],
					config: { fields: [] },
					permissions: { assets: ["ui.js"] },
					trust: "in-process",
					entry: "mod.ts",
				}),
			)
			await Deno.writeTextFile(
				new URL("mod.ts", packageUrl),
				`export const registration = {
	manifest: {
		id: "managed-test",
		name: "Managed Test",
		version: "1.0.0",
		apiVersion: "1",
		roles: ["account"],
		config: { fields: [] },
		trust: "in-process"
	},
	create: () => ({ id: "managed-test", name: "Managed Test", fields: [] })
}`,
			)
			await Deno.writeTextFile(new URL("ui.js", packageUrl), "export const ok = true")

			const manager = new PluginLifecycleManager({
				register: (registration) => registered.push(registration.manifest.id),
				unregister: (id) => {
					removed.push(id)
					return Promise.resolve()
				},
			})
			const installed = await manager.install(packageUrl.href)
			assertEquals(installed.enabled, true)
			assertEquals(registered, ["managed-test"])
			assertEquals((await manager.list()).map((state) => state.id), ["managed-test"])

			const asset = await manager.asset("managed-test", "ui.js")
			assertEquals(asset.status, 200)
			assertStringIncludes(asset.headers.get("content-type") ?? "", "javascript")
			assertEquals(asset.headers.get("x-content-type-options"), "nosniff")

			const disabled = await manager.disable("managed-test")
			assertEquals(disabled.enabled, false)
			assertEquals(removed, ["managed-test"])
			await manager.uninstall("managed-test")
			assertEquals(await manager.list(), [])
		} finally {
			closeKv()
			await Deno.remove(root, { recursive: true })
		}
	},
})

Deno.test({
	name: "plugin lifecycle can disable or uninstall after its entry file disappears",
	permissions: { read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const root = await Deno.makeTempDir()
		const packageUrl = new URL(`file:///${root.replaceAll("\\", "/")}/`)
		let removed = 0
		try {
			const writePackage = async (id: string) => {
				await Deno.writeTextFile(
					new URL("manifest.json", packageUrl),
					JSON.stringify({
						id,
						name: "Broken Entry Test",
						version: "1.0.0",
						apiVersion: "1",
						roles: ["account"],
						config: { fields: [] },
						trust: "in-process",
						entry: "mod.ts",
					}),
				)
				await Deno.writeTextFile(
					new URL("mod.ts", packageUrl),
					`export const registration = { manifest: { id: ${
						JSON.stringify(id)
					}, name: "Broken Entry Test", version: "1.0.0", apiVersion: "1", roles: ["account"], config: { fields: [] }, trust: "in-process" }, create: () => ({}) }`,
				)
			}
			const manager = new PluginLifecycleManager({
				register: () => {},
				unregister: () => {
					removed++
					return Promise.resolve()
				},
			})

			// Disabling must not re-import the package merely to prepare a rollback.
			await writePackage("broken-disable")
			await manager.install(packageUrl.href)
			await Deno.remove(new URL("mod.ts", packageUrl))
			const disabled = await manager.disable("broken-disable")
			assertEquals(disabled.enabled, false)

			// Uninstalling an enabled package has the same guarantee.
			await writePackage("broken-uninstall")
			await manager.install(packageUrl.href)
			await Deno.remove(new URL("mod.ts", packageUrl))
			await manager.uninstall("broken-uninstall")
			assertEquals(await manager.list(), [disabled])
			assertEquals(removed, 2)
		} finally {
			closeKv()
			await Deno.remove(root, { recursive: true })
		}
	},
})

Deno.test({
	name: "plugin lifecycle serializes concurrent mutations for the same plugin",
	permissions: { read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const root = await Deno.makeTempDir()
		const packageUrl = new URL(`file:///${root.replaceAll("\\", "/")}/`)
		let registered = 0
		let removed = 0
		let markUnregisterStarted!: () => void
		let releaseUnregister!: () => void
		const unregisterStarted = new Promise<void>((resolve) => {
			markUnregisterStarted = resolve
		})
		const unregisterReleased = new Promise<void>((resolve) => {
			releaseUnregister = resolve
		})
		try {
			await Deno.writeTextFile(
				new URL("manifest.json", packageUrl),
				JSON.stringify({
					id: "serialized-toggle",
					name: "Serialized Toggle",
					version: "1.0.0",
					apiVersion: "1",
					roles: ["account"],
					config: { fields: [] },
					trust: "in-process",
					entry: "mod.ts",
				}),
			)
			await Deno.writeTextFile(
				new URL("mod.ts", packageUrl),
				`export default {
	manifest: {
		id: "serialized-toggle",
		name: "Serialized Toggle",
		version: "1.0.0",
		apiVersion: "1",
		roles: ["account"],
		config: { fields: [] },
		trust: "in-process"
	},
	create: () => ({ id: "serialized-toggle", name: "Serialized Toggle", fields: [] })
}`,
			)

			const manager = new PluginLifecycleManager({
				register: () => {
					registered++
				},
				unregister: async () => {
					removed++
					markUnregisterStarted()
					await unregisterReleased
				},
			})
			await manager.install(packageUrl.href)

			const disabling = manager.disable("serialized-toggle")
			await unregisterStarted
			const enabling = manager.enable("serialized-toggle")
			releaseUnregister()
			const [disabled, enabled] = await Promise.all([disabling, enabling])

			assertEquals(disabled.enabled, false)
			assertEquals(enabled.enabled, true)
			assertEquals(registered, 2)
			assertEquals(removed, 1)
			assertEquals((await manager.list())[0].enabled, true)
		} finally {
			closeKv()
			await Deno.remove(root, { recursive: true })
		}
	},
})

Deno.test({
	name: "plugin restore isolates one broken package from healthy packages",
	permissions: { read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const registered: string[] = []
		try {
			const now = new Date().toISOString()
			await kv.set(["plugins", "lifecycle", "broken"], {
				id: "broken",
				packagePath: "file:///definitely-missing-plugin/",
				enabled: true,
				installedAt: now,
				updatedAt: now,
			})
			const manager = new PluginLifecycleManager({
				register: (registration) => registered.push(registration.manifest.id),
				unregister: () => Promise.resolve(),
			})
			const results = await manager.restore()
			assertEquals(results.length, 1)
			assertEquals(results[0].id, "broken")
			assertEquals(results[0].restored, false)
			assertEquals(typeof results[0].error, "string")
			assertEquals(registered, [])
		} finally {
			closeKv()
		}
	},
})

/** Isolated-package entry: a real protocol child that brokers its credential. */
function isolatedEntryScript(id: string): string {
	return `if (!import.meta.main) throw new Error("isolated entry must not be imported")
const encoder = new TextEncoder()
const decoder = new TextDecoder()
const write = (message) => Deno.stdout.write(encoder.encode(JSON.stringify(message) + "\\n"))
const hello = {
	type: "hello",
	apiVersions: ["1"],
	manifest: { id: ${JSON.stringify(id)}, name: "Isolated example" },
}
await Deno.stdout.write(encoder.encode(JSON.stringify(hello) + "\\n"))
let buffered = ""
let pending = null
for await (const chunk of Deno.stdin.readable) {
	buffered += decoder.decode(chunk, { stream: true })
	let newline
	while ((newline = buffered.indexOf("\\n")) >= 0) {
		const line = buffered.slice(0, newline)
		buffered = buffered.slice(newline + 1)
		if (!line) continue
		const message = JSON.parse(line)
		if (message.type === "request" && message.method === "queryBalance") {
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
				result: { remaining: 5, unit: "USD", credential: message.result },
			})
		}
	}
}
`
}

function isolatedManifest(id: string) {
	return {
		id,
		name: "Isolated example",
		version: "1.0.0",
		apiVersion: "1",
		roles: ["account"],
		config: { fields: [] },
		permissions: { credentials: ["API_KEY"] },
		trust: "isolated-process",
		hooks: { balance: true },
		entry: "mod.js",
	}
}

async function writeIsolatedPackage(root: string, id: string): Promise<URL> {
	const packageUrl = new URL(`file:///${root.replaceAll("\\", "/")}/`)
	await Deno.writeTextFile(
		new URL("manifest.json", packageUrl),
		JSON.stringify(isolatedManifest(id)),
	)
	await Deno.writeTextFile(new URL("mod.js", packageUrl), isolatedEntryScript(id))
	return packageUrl
}

function isolatedContext(channelId: string): PluginContext {
	return {
		channel: { id: channelId, name: "Isolated channel" } as Channel,
		apiKey: "sk-live",
		extra: {},
		log: () => {},
		kv: { get: () => Promise.resolve(null), set: () => Promise.resolve() },
	}
}

/** Capture registrations and mirror registry disposal on unregister. */
function capturingLifecycle() {
	const registrations = new Map<string, PluginRegistration<Plugin>>()
	const instances = new Map<string, Plugin>()
	const manager = new PluginLifecycleManager({
		register: (registration) => registrations.set(registration.manifest.id, registration),
		unregister: async (id) => {
			const registration = registrations.get(id)
			const instance = instances.get(id)
			registrations.delete(id)
			instances.delete(id)
			if (registration && instance) await registration.dispose?.(instance)
		},
	})
	return { manager, registrations, instances }
}

Deno.test({
	name: "dynamic lifecycle installs isolated-process plugins through the external adapter",
	// The adapter spawns the entry module as a child process, so this test
	// needs run plus exactly the env names ExternalPluginHost propagates.
	permissions: { read: true, write: true, run: true, env: ["DENO_DIR", "LOCALAPPDATA"] },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const root = await Deno.makeTempDir()
		try {
			const packageUrl = await writeIsolatedPackage(root, "isolated-example")
			const { manager, registrations, instances } = capturingLifecycle()
			const state = await manager.install(packageUrl.href, true)
			assertEquals(state.enabled, true)

			const registration = registrations.get("isolated-example")
			assertExists(registration)
			// The entry module was never imported in-process: the registration is
			// the external facade and the hook answer comes from the child process.
			const instance = registration.create()
			instances.set("isolated-example", instance)
			assertExists(instance.queryBalance)
			const balance = await instance.queryBalance!(isolatedContext("ch-e2e")) as
				& BalanceInfo
				& {
					credential?: string
				}
			assertEquals(balance.remaining, 5)
			assertEquals(balance.unit, "USD")
			// The channel API key arrived through the credential broker, not params.
			assertEquals(balance.credential, "sk-live")

			await manager.disable("isolated-example")
			assertEquals((instance as ExternalPluginFacade).activeHosts, 0)
		} finally {
			closeKv()
			await Deno.remove(root, { recursive: true })
		}
	},
})

Deno.test({
	name: "dynamic lifecycle enables a disabled isolated-process plugin",
	permissions: { read: true, write: true, run: true, env: ["DENO_DIR", "LOCALAPPDATA"] },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const root = await Deno.makeTempDir()
		try {
			const packageUrl = await writeIsolatedPackage(root, "isolated-enable")
			const now = new Date().toISOString()
			await kv.set(["plugins", "lifecycle", "isolated-enable"], {
				id: "isolated-enable",
				packagePath: packageUrl.href,
				enabled: false,
				installedAt: now,
				updatedAt: now,
			})
			const { manager, registrations, instances } = capturingLifecycle()
			const state = await manager.enable("isolated-enable")
			assertEquals(state.enabled, true)

			const registration = registrations.get("isolated-enable")
			assertExists(registration)
			const instance = registration.create()
			instances.set("isolated-enable", instance)
			assertExists(instance.queryBalance)
			const balance = await instance.queryBalance!(isolatedContext("ch-enable"))
			assertEquals(balance.remaining, 5)

			await manager.uninstall("isolated-enable")
			assertEquals((instance as ExternalPluginFacade).activeHosts, 0)
			assertEquals(await manager.list(), [])
		} finally {
			closeKv()
			await Deno.remove(root, { recursive: true })
		}
	},
})

Deno.test({
	name: "dynamic lifecycle restores an enabled isolated-process plugin after restart",
	permissions: { read: true, write: true, run: true, env: ["DENO_DIR", "LOCALAPPDATA"] },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const root = await Deno.makeTempDir()
		try {
			const packageUrl = await writeIsolatedPackage(root, "isolated-restore")
			const now = new Date().toISOString()
			await kv.set(["plugins", "lifecycle", "isolated-restore"], {
				id: "isolated-restore",
				packagePath: packageUrl.href,
				enabled: true,
				installedAt: now,
				updatedAt: now,
			})
			const { manager, registrations, instances } = capturingLifecycle()
			const [result] = await manager.restore()
			assertEquals(result.id, "isolated-restore")
			assertEquals(result.restored, true)

			const registration = registrations.get("isolated-restore")
			assertExists(registration)
			const instance = registration.create()
			instances.set("isolated-restore", instance)
			assertExists(instance.queryBalance)
			const balance = await instance.queryBalance!(isolatedContext("ch-restore"))
			assertEquals(balance.remaining, 5)
			await registration.dispose?.(instance)
		} finally {
			closeKv()
			await Deno.remove(root, { recursive: true })
		}
	},
})

Deno.test({
	name: "dynamic lifecycle rejects an invalid external launch spec before spawning",
	permissions: { read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const root = await Deno.makeTempDir()
		try {
			const packageUrl = await writeIsolatedPackage(root, "isolated-invalid")
			const manifest = isolatedManifest("isolated-invalid") as Record<string, unknown>
			manifest.runtime = { args: [7] }
			await Deno.writeTextFile(
				new URL("manifest.json", packageUrl),
				JSON.stringify(manifest),
			)
			const { manager, registrations } = capturingLifecycle()
			await assertRejects(
				() => manager.install(packageUrl.href, true),
				TypeError,
				"runtime args are invalid",
			)
			assertEquals(registrations.size, 0)
			assertEquals(await manager.list(), [])
		} finally {
			closeKv()
			await Deno.remove(root, { recursive: true })
		}
	},
})

Deno.test({
	name: "plugin assets are served for a bundled package that has no lifecycle record",
	permissions: { read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const root = await Deno.makeTempDir()
		const packageUrl = new URL(`file:///${root.replaceAll("\\", "/")}/`)
		try {
			await Deno.writeTextFile(
				new URL("manifest.json", packageUrl),
				JSON.stringify({
					id: "bundled-proto",
					name: "Bundled Protocol",
					version: "1.0.0",
					apiVersion: "1",
					roles: ["protocol"],
					config: { fields: [] },
					permissions: { assets: ["config.html"] },
					protocol: {
						key: "bundled-proto",
						name: "Bundled Protocol",
						protocol: "openai",
						compatKey: "openai",
						ui: { entry: "config.html" },
						operations: [{
							id: "openai.chat",
							protocol: "openai",
							modelListing: false,
						}],
					},
					trust: "in-process",
					entry: "mod.ts",
				}),
			)
			await Deno.writeTextFile(new URL("config.html", packageUrl), "<p>hi</p>")
			await Deno.writeTextFile(new URL("secret.html", packageUrl), "<p>nope</p>")

			const manager = new PluginLifecycleManager({
				register: () => {},
				unregister: () => Promise.resolve(),
			})
			// No install(): this mirrors a package discovered from disk at boot,
			// which never gets a KV lifecycle entry.
			registerBundledPackageRoot("bundled-proto", packageUrl)

			const served = await manager.asset("bundled-proto", "config.html")
			assertEquals(served.status, 200)
			assertEquals(await served.text(), "<p>hi</p>")
			assertEquals(served.headers.get("content-type"), "text/html; charset=utf-8")
			assertEquals(served.headers.get("x-content-type-options"), "nosniff")

			// The asset allowlist still governs a bundled package.
			assertEquals((await manager.asset("bundled-proto", "secret.html")).status, 403)
			// Traversal is rejected before any filesystem access.
			assertThrows(
				() => assertSafePluginPath("../outside.html", "asset"),
				TypeError,
				"traversal",
			)
			// An id that is neither installed nor bundled stays unknown.
			await assertRejects(
				() => manager.asset("ghost", "config.html"),
				TypeError,
				"plugin is not installed",
			)
		} finally {
			forgetBundledPackageRoot("bundled-proto")
			closeKv()
			await Deno.remove(root, { recursive: true })
		}
	},
})
