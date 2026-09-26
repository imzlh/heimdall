import { assertEquals, assertNotEquals, assertRejects, assertThrows } from "@std/assert"
import { PLUGIN_API_VERSION } from "../api/index.ts"
import { PluginCapacityError, PluginHost, PluginRegistry, PluginRuntime } from "./index.ts"

function registry() {
	const registry = new PluginRegistry<{ id: number }>()
	let nextId = 0
	registry.register({
		manifest: {
			id: "test-plugin",
			name: "Test plugin",
			apiVersion: PLUGIN_API_VERSION,
			roles: ["health"],
			config: { fields: [] },
			trust: "in-process",
		},
		create: () => ({ id: ++nextId }),
	})
	return registry
}

Deno.test("PluginRuntime isolates instances by scope", () => {
	const runtime = new PluginRuntime(registry())
	const binding = { pluginId: "test-plugin", config: {} }
	const first = runtime.instance(binding, "channel-a")
	assertEquals(runtime.instance(binding, "channel-a"), first)
	assertNotEquals(runtime.instance(binding, "channel-b"), first)
})

Deno.test("PluginRuntime evicts every scoped instance and runs its disposer", async () => {
	type Instance = { id: number }
	const plugins = new PluginRegistry<Instance>()
	const disposed: number[] = []
	let nextId = 0
	plugins.register({
		manifest: {
			id: "dynamic-plugin",
			name: "Dynamic plugin",
			apiVersion: PLUGIN_API_VERSION,
			roles: ["health"],
			config: { fields: [] },
			trust: "in-process",
		},
		create: () => ({ id: ++nextId }),
		dispose: (instance) => {
			disposed.push(instance.id)
		},
	})
	const runtime = new PluginRuntime(plugins)
	const binding = { pluginId: "dynamic-plugin", config: {} }
	const first = runtime.instance(binding, "channel-a")
	const second = runtime.instance(binding, "channel-b")

	await runtime.evict("dynamic-plugin")

	assertEquals(disposed.sort((left, right) => left - right), [first.id, second.id])
	assertNotEquals(runtime.instance(binding, "channel-a"), first)
})

Deno.test("PluginRuntime dispose clears instances for every registered plugin", async () => {
	type Instance = { plugin: string }
	const plugins = new PluginRegistry<Instance>()
	const disposed: string[] = []
	for (const id of ["plugin-a", "plugin-b"]) {
		plugins.register({
			manifest: {
				id,
				name: id,
				apiVersion: PLUGIN_API_VERSION,
				roles: ["health"],
				config: { fields: [] },
				trust: "in-process",
			},
			create: () => ({ plugin: id }),
			dispose: (instance) => {
				disposed.push(instance.plugin)
			},
		})
	}
	const runtime = new PluginRuntime(plugins)
	runtime.instance({ pluginId: "plugin-a", config: {} }, "channel")
	runtime.instance({ pluginId: "plugin-b", config: {} }, "channel")

	await runtime.dispose()

	assertEquals(disposed.sort(), ["plugin-a", "plugin-b"])
})

Deno.test("PluginRegistry upgrades verified plugins and rolls back", () => {
	const plugins = registry()
	const upgraded = {
		manifest: {
			...plugins.get("test-plugin")!.manifest,
			version: "2.0.0",
		},
		create: () => ({ id: 2 }),
	}
	plugins.upgrade(upgraded, (instance) => assertEquals(instance.id, 2))
	assertEquals(plugins.get("test-plugin")?.manifest.version, "2.0.0")
	plugins.rollback("test-plugin")
	assertEquals(plugins.get("test-plugin")?.manifest.version, undefined)
})

Deno.test("PluginRegistry preserves the installed plugin when upgrade verification fails", () => {
	const plugins = registry()
	const current = plugins.get("test-plugin")
	assertThrows(
		() =>
			plugins.upgrade({
				manifest: { ...current!.manifest, version: "2.0.0" },
				create: () => ({ id: 2 }),
			}, () => {
				throw new Error("candidate failed readiness")
			}),
		Error,
		"candidate failed readiness",
	)
	assertEquals(plugins.get("test-plugin"), current)
})

Deno.test("PluginHost propagates timeout cancellation", async () => {
	const host = new PluginHost({ maxActive: 4, maxActivePerInstance: 2 })
	let signal: AbortSignal | undefined
	await assertRejects(
		() =>
			host.invoke("test", 10, (current) => {
				signal = current
				return new Promise(() => {})
			}),
		Error,
		"timed out",
	)
	assertEquals(signal?.aborted, true)
})

Deno.test("PluginHost propagates caller cancellation", async () => {
	const host = new PluginHost({ maxActive: 4, maxActivePerInstance: 2 })
	const controller = new AbortController()
	const reason = new DOMException("caller left", "AbortError")
	const invocation = host.invoke("test", 1_000, () => new Promise(() => {}), {
		signal: controller.signal,
	})
	controller.abort(reason)
	await assertRejects(() => invocation, DOMException, "caller left")
})

Deno.test("PluginHost retains capacity for cancellation-ignoring work", async () => {
	const host = new PluginHost({ maxActive: 2, maxActivePerInstance: 1 })
	let release!: () => void
	const stalled = new Promise<void>((resolve) => release = resolve)
	const first = host.invoke("test", 10, () => stalled)
	await assertRejects(() => first, Error, "timed out")
	await assertRejects(
		() => host.invoke("test", 100, () => Promise.resolve()),
		PluginCapacityError,
	)
	release()
	await stalled
})

Deno.test("PluginHost rejects invalid capacity limits", () => {
	assertThrows(
		() => new PluginHost({ maxActive: 0, maxActivePerInstance: 1 }),
		RangeError,
		"maxActive must be a positive integer",
	)
	assertThrows(
		() => new PluginHost({ maxActive: 1.5, maxActivePerInstance: 1 }),
		RangeError,
		"maxActive must be a positive integer",
	)
	assertThrows(
		() => new PluginHost({ maxActive: 1, maxActivePerInstance: Number.NaN }),
		RangeError,
		"maxActivePerInstance must be a positive integer",
	)
})
