import { assertEquals, assertThrows } from "@std/assert"
import { PLUGIN_API_VERSION, type PluginManifest } from "../api/index.ts"
import { PluginRegistry, validatePluginManifest } from "./index.ts"
import { getProtocolDefinitionByOwner, unregisterProtocol } from "../protocol/index.ts"
import { getBusinessCapability } from "../business/index.ts"
import { businessCapability } from "../business/index.ts"
import { getMiddlewareContribution } from "../middleware/index.ts"

function manifest(partial: Partial<PluginManifest> = {}): PluginManifest {
	return {
		id: "valid-plugin",
		name: "Valid plugin",
		apiVersion: PLUGIN_API_VERSION,
		roles: ["account"],
		config: { fields: [] },
		trust: "in-process",
		...partial,
	}
}

Deno.test("validatePluginManifest accepts the Phase 1 contract", () => {
	assertEquals(validatePluginManifest(manifest()), [])
})

Deno.test("validatePluginManifest rejects invalid identity, roles, and API version", () => {
	const invalid = manifest({
		id: "",
		name: "",
		apiVersion: "2" as typeof PLUGIN_API_VERSION,
		roles: ["account", "account"],
	})
	assertEquals(validatePluginManifest(invalid), [
		"plugin id is required",
		"plugin name is required",
		"unsupported plugin API version: 2",
		"plugin roles must be unique",
	])
})

Deno.test("PluginRegistry rejects duplicate plugin ids", () => {
	const registry = new PluginRegistry<object>()
	const registration = { manifest: manifest(), create: () => ({}) }
	registry.register(registration)
	assertThrows(() => registry.register(registration), TypeError, "duplicate plugin id")
})

Deno.test("validatePluginManifest rejects invalid CPU and memory limits", () => {
	assertEquals(
		validatePluginManifest(manifest({
			limits: { memoryBytes: 0, cpuTimeMs: Number.POSITIVE_INFINITY },
		})),
		[
			"plugin limit must be a positive finite number: memoryBytes",
			"plugin limit must be a positive finite number: cpuTimeMs",
		],
	)
})

Deno.test("protocol role requires manifest metadata", () => {
	assertEquals(
		validatePluginManifest(manifest({ roles: ["protocol"] })),
		["protocol plugins must declare protocol metadata"],
	)
})

Deno.test("PluginRegistry registers and removes a manifest protocol adapter", () => {
	const pluginId = `protocol-test-${crypto.randomUUID().slice(0, 8)}`
	const registry = new PluginRegistry<object>()
	registry.register({
		manifest: manifest({
			id: pluginId,
			roles: ["protocol"],
			protocol: {
				key: `${pluginId}-wire`,
				name: "Manifest Protocol",
				protocol: "openai",
				compatKey: "openai",
				operations: [{ id: "openai.chat", protocol: "openai", modelListing: false }],
			},
		}),
		protocol: {
			id: pluginId,
			protocol: "openai",
			operations: [{ id: "openai.chat", protocol: "openai", modelListing: false }],
			parseEndpoint: () => "openai.chat",
		},
		create: () => ({}),
	})
	try {
		assertEquals(getProtocolDefinitionByOwner(pluginId)?.key, `${pluginId}-wire`)
	} finally {
		registry.remove(pluginId)
		unregisterProtocol(`${pluginId}-wire`)
	}
})

Deno.test("PluginRegistry upgrades verified plugins and rolls back atomically", () => {
	const registry = new PluginRegistry<{ version: string }>()
	registry.register({
		manifest: manifest({ version: "1.0.0" }),
		create: () => ({ version: "1.0.0" }),
	})
	registry.upgrade({
		manifest: manifest({ version: "2.0.0" }),
		create: () => ({ version: "2.0.0" }),
	}, (instance) => assertEquals(instance.version, "2.0.0"))
	assertEquals(registry.get("valid-plugin")?.manifest.version, "2.0.0")
	registry.rollback("valid-plugin")
	assertEquals(registry.get("valid-plugin")?.manifest.version, "1.0.0")
})

Deno.test("PluginRegistry disposes the temporary upgrade instance", () => {
	const registry = new PluginRegistry<{ version: string }>()
	const disposed: string[] = []
	registry.register({
		manifest: manifest({ version: "1.0.0" }),
		create: () => ({ version: "1.0.0" }),
	})
	registry.upgrade({
		manifest: manifest({ version: "2.0.0" }),
		create: () => ({ version: "2.0.0" }),
		dispose: (instance) => {
			disposed.push(instance.version)
		},
	}, (instance) => assertEquals(instance.version, "2.0.0"))
	assertEquals(disposed, ["2.0.0"])
})

Deno.test("PluginRegistry disposes a failed upgrade verification instance", () => {
	const registry = new PluginRegistry<{ version: string }>()
	const disposed: string[] = []
	registry.register({
		manifest: manifest({ version: "1.0.0" }),
		create: () => ({ version: "1.0.0" }),
	})
	assertThrows(
		() =>
			registry.upgrade({
				manifest: manifest({ version: "2.0.0" }),
				create: () => ({ version: "2.0.0" }),
				dispose: (instance) => {
					disposed.push(instance.version)
				},
			}, () => {
				throw new Error("verification failed")
			}),
		Error,
		"verification failed",
	)
	assertEquals(disposed, ["2.0.0"])
})

Deno.test("PluginRegistry leaves the installed version unchanged when upgrade verification fails", () => {
	const registry = new PluginRegistry<object>()
	registry.register({ manifest: manifest({ version: "1.0.0" }), create: () => ({}) })
	assertThrows(
		() =>
			registry.upgrade(
				{ manifest: manifest({ version: "2.0.0" }), create: () => ({}) },
				() => {
					throw new Error("verification failed")
				},
			),
		Error,
		"verification failed",
	)
	assertEquals(registry.get("valid-plugin")?.manifest.version, "1.0.0")
})

Deno.test("PluginRegistry registers and removes package business capabilities", () => {
	const pluginId = `ui-test-${crypto.randomUUID().slice(0, 8)}`
	const capabilityId = `ui.${pluginId}`
	const registry = new PluginRegistry<object>()
	registry.register({
		manifest: manifest({ id: pluginId, roles: ["ui"] }),
		businessCapabilities: [businessCapability({ id: capabilityId, role: "ui", run: () => [] })],
		create: () => ({}),
	})
	assertEquals(getBusinessCapability(capabilityId)?.id, capabilityId)
	registry.remove(pluginId)
	assertEquals(getBusinessCapability(capabilityId), undefined)
})

Deno.test("PluginRegistry registers and removes a middleware contribution", () => {
	const pluginId = `middleware-test-${crypto.randomUUID().slice(0, 8)}`
	const contribution = {
		create: () => ({ id: `${pluginId}-hook` }),
	}
	const registry = new PluginRegistry<object>()
	registry.register({
		manifest: manifest({ id: pluginId, roles: ["middleware"] }),
		middleware: contribution,
		create: () => ({}),
	})
	try {
		assertEquals(getMiddlewareContribution(pluginId), contribution)
	} finally {
		registry.remove(pluginId)
	}
	assertEquals(getMiddlewareContribution(pluginId), undefined)
})

Deno.test("PluginRegistry requires a matching trusted middleware contribution", () => {
	const registry = new PluginRegistry<object>()
	assertThrows(
		() =>
			registry.register({
				manifest: manifest({ id: "middleware-missing", roles: ["middleware"] }),
				create: () => ({}),
			}),
		TypeError,
		"middleware role requires a middleware contribution",
	)
	assertThrows(
		() =>
			registry.register({
				manifest: manifest({ id: "middleware-role-missing", roles: ["account"] }),
				middleware: { create: () => ({ id: "orphan-hook" }) },
				create: () => ({}),
			}),
		TypeError,
		"middleware contribution requires the middleware role",
	)
	assertThrows(
		() =>
			registry.register({
				manifest: manifest({
					id: "middleware-isolated",
					roles: ["middleware"],
					trust: "isolated-process",
					version: "1.0.0",
				}),
				middleware: { create: () => ({ id: "isolated-hook" }) },
				create: () => ({}),
			}),
		TypeError,
		"middleware contribution requires an in-process plugin",
	)
})

Deno.test("protocol ui accepts a declared .html asset and rejects the rest", () => {
	assertEquals(
		validatePluginManifest(manifest({
			roles: ["protocol"],
			protocol: {
				key: "wired",
				name: "Wired",
				protocol: "openai",
				operations: [{ id: "openai.chat", protocol: "openai", modelListing: false }],
				ui: { entry: "setup.html", title: "Setup" },
			},
			permissions: { assets: ["setup.html"] },
		})),
		[],
	)
	assertEquals(
		validatePluginManifest(manifest({
			roles: ["protocol"],
			protocol: {
				key: "wired",
				name: "Wired",
				protocol: "openai",
				operations: [{ id: "openai.chat", protocol: "openai", modelListing: false }],
				ui: { entry: "../escape.html" },
			},
			permissions: { assets: ["../escape.html"] },
		})),
		[
			"protocol ui entry must be a relative .html path",
			"invalid asset permission path: ../escape.html",
		],
	)
	assertEquals(
		validatePluginManifest(manifest({
			roles: ["protocol"],
			protocol: {
				key: "wired",
				name: "Wired",
				protocol: "openai",
				operations: [{ id: "openai.chat", protocol: "openai", modelListing: false }],
				ui: { entry: "setup.js" },
			},
			permissions: { assets: ["setup.js"] },
		})),
		["protocol ui entry must be a relative .html path"],
	)
	assertEquals(
		validatePluginManifest(manifest({
			roles: ["protocol"],
			protocol: {
				key: "wired",
				name: "Wired",
				protocol: "openai",
				operations: [{ id: "openai.chat", protocol: "openai", modelListing: false }],
				ui: { entry: "setup.html" },
			},
		})),
		["protocol ui entry is not declared in asset permissions"],
	)
	assertEquals(
		validatePluginManifest(manifest({
			roles: ["protocol"],
			protocol: {
				key: "wired",
				name: "Wired",
				protocol: "openai",
				operations: [{ id: "openai.chat", protocol: "openai", modelListing: false }],
				ui: { entry: "setup.html", title: "  " },
			},
			permissions: { assets: ["setup.html"] },
		})),
		["protocol ui title is invalid"],
	)
})

Deno.test("PluginRegistry resolves a manifest protocol ui href from the owning plugin", () => {
	const pluginId = `protocol-ui-${crypto.randomUUID().slice(0, 8)}`
	const key = `${pluginId}-wire`
	const registry = new PluginRegistry<object>()
	registry.register({
		manifest: manifest({
			id: pluginId,
			roles: ["protocol"],
			protocol: {
				key,
				name: "Manifest Protocol",
				protocol: "openai",
				compatKey: "openai",
				operations: [{ id: "openai.chat", protocol: "openai", modelListing: false }],
				ui: { entry: "config page.html" },
			},
			permissions: { assets: ["config page.html"] },
		}),
		protocol: {
			id: pluginId,
			protocol: "openai",
			operations: [{ id: "openai.chat", protocol: "openai", modelListing: false }],
			parseEndpoint: () => "openai.chat",
		},
		create: () => ({}),
	})
	try {
		const definition = getProtocolDefinitionByOwner(pluginId)
		assertEquals(definition?.ui, {
			href: `/api/admin/plugins/${encodeURIComponent(pluginId)}/assets/config%20page.html`,
			title: "Manifest Protocol",
			mode: "iframe",
		})
	} finally {
		registry.remove(pluginId)
		unregisterProtocol(key)
	}
})

Deno.test("protocol ui iframe declarations carry size hints into the registry", () => {
	const pluginId = `protocol-ui-size-${crypto.randomUUID().slice(0, 8)}`
	const key = `${pluginId}-wire`
	const registry = new PluginRegistry<object>()
	registry.register({
		manifest: manifest({
			id: pluginId,
			roles: ["protocol"],
			config: { fields: [] },
			protocol: {
				key,
				name: "Sized Protocol",
				protocol: "openai",
				compatKey: "openai",
				operations: [{ id: "openai.chat", protocol: "openai", modelListing: false }],
				ui: { entry: "page.html", mode: "iframe", height: 480, width: 640 },
			},
			permissions: { assets: ["page.html"] },
		}),
		protocol: {
			id: pluginId,
			protocol: "openai",
			operations: [{ id: "openai.chat", protocol: "openai", modelListing: false }],
			parseEndpoint: () => "openai.chat",
		},
		create: () => ({}),
	})
	try {
		const definition = getProtocolDefinitionByOwner(pluginId)
		assertEquals(definition?.ui, {
			href: `/api/admin/plugins/${encodeURIComponent(pluginId)}/assets/page.html`,
			title: "Sized Protocol",
			mode: "iframe",
			height: 480,
			width: 640,
		})
	} finally {
		registry.remove(pluginId)
		unregisterProtocol(key)
	}
})

Deno.test("protocol ui form mode renders dashboard fields without shipping HTML", () => {
	const pluginId = `protocol-ui-form-${crypto.randomUUID().slice(0, 8)}`
	const key = `${pluginId}-wire`
	const registry = new PluginRegistry<object>()
	registry.register({
		manifest: manifest({
			id: pluginId,
			roles: ["protocol"],
			config: {
				fields: [
					{ key: "endpoint", label: "Endpoint", type: "text" as const },
					{ key: "scenario", label: "Scenario", type: "text" as const },
				],
			},
			protocol: {
				key,
				name: "Form Protocol",
				protocol: "openai",
				compatKey: "openai",
				operations: [{ id: "openai.chat", protocol: "openai", modelListing: false }],
				ui: { mode: "form", fields: ["endpoint"] },
			},
		}),
		protocol: {
			id: pluginId,
			protocol: "openai",
			operations: [{ id: "openai.chat", protocol: "openai", modelListing: false }],
			parseEndpoint: () => "openai.chat",
		},
		create: () => ({}),
	})
	try {
		const definition = getProtocolDefinitionByOwner(pluginId)
		assertEquals(definition?.ui, {
			title: "Form Protocol",
			mode: "form",
			fields: ["endpoint"],
		})
	} finally {
		registry.remove(pluginId)
		unregisterProtocol(key)
	}
})

Deno.test("protocol ui form mode forbids an entry and unknown fields are rejected", () => {
	const base = {
		key: "wired",
		name: "Wired",
		protocol: "openai" as const,
		operations: [{
			id: "openai.chat" as const,
			protocol: "openai" as const,
			modelListing: false,
		}],
	}
	assertEquals(
		validatePluginManifest(manifest({
			roles: ["protocol"],
			config: { fields: [] },
			protocol: { ...base, ui: { mode: "form", entry: "page.html" } },
			permissions: { assets: ["page.html"] },
		})),
		["protocol ui entry must be omitted in form mode"],
	)
	assertEquals(
		validatePluginManifest(manifest({
			roles: ["protocol"],
			config: { fields: [] },
			protocol: { ...base, ui: { mode: "form", fields: ["ghost"] } },
		})),
		["protocol ui field is not declared in plugin config: ghost"],
	)
	assertEquals(
		validatePluginManifest(manifest({
			roles: ["protocol"],
			config: { fields: [] },
			protocol: { ...base, ui: { entry: "page.html", height: 30, width: 99999 } },
			permissions: { assets: ["page.html"] },
		})),
		[
			"protocol ui height must be an integer between 120 and 2000",
			"protocol ui width must be an integer between 120 and 2000",
		],
	)
})
