import { assertEquals, assertRejects } from "@std/assert"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { discoverPlugins } from "./discovery.ts"

function directoryUrl(path: string): URL {
	return new URL("./", pathToFileURL(join(path, "placeholder")))
}

async function writePlugin(
	path: string,
	exportName: string,
	id: string,
	name = id,
): Promise<void> {
	const packageDir = path.replace(/\.ts$/, "")
	await Deno.mkdir(packageDir, { recursive: true })
	await Deno.writeTextFile(
		join(packageDir, "mod.ts"),
		`export const ${exportName} = {\n` +
			`  manifest: { id: ${JSON.stringify(id)}, name: ${
				JSON.stringify(name)
			}, apiVersion: "1", roles: ["account"], config: { fields: [] }, trust: "in-process" },\n` +
			`  create: () => ({ id: ${JSON.stringify(id)}, name: ${
				JSON.stringify(id)
			}, fields: [] }),\n` +
			`}\n`,
	)
	await Deno.writeTextFile(
		join(packageDir, "manifest.json"),
		JSON.stringify(
			{
				id,
				name,
				apiVersion: "1",
				roles: ["account"],
				config: { fields: [] },
				trust: "in-process",
				entry: "./mod.ts",
			},
			null,
			2,
		),
	)
}

Deno.test("plugin discovery is deterministic across directories, files, and exports", async () => {
	const root = await Deno.makeTempDir()
	try {
		const alpha = join(root, "alpha")
		const beta = join(root, "beta")
		await Deno.mkdir(alpha)
		await Deno.mkdir(beta)
		await writePlugin(join(beta, "z.ts"), "zPlugin", "z-plugin")
		await writePlugin(join(alpha, "b.ts"), "bPlugin", "b-plugin")
		await writePlugin(join(alpha, "a-first.ts"), "first", "first-plugin", "first")
		await writePlugin(join(alpha, "a-second.ts"), "second", "second-plugin", "second")

		const registrations = await discoverPlugins({
			directories: [directoryUrl(beta), directoryUrl(alpha)],
		})
		assertEquals(
			registrations.map((registration) => registration.manifest.id),
			["first-plugin", "second-plugin", "b-plugin", "z-plugin"],
		)
	} finally {
		await Deno.remove(root, { recursive: true })
	}
})

Deno.test("plugin discovery rejects duplicate plugin ids", async () => {
	const root = await Deno.makeTempDir()
	try {
		await writePlugin(join(root, "a.ts"), "first", "duplicate")
		await writePlugin(join(root, "b.ts"), "second", "duplicate")
		await assertRejects(
			() => discoverPlugins({ directories: [directoryUrl(root)] }),
			TypeError,
			"duplicate discovered plugin id: duplicate",
		)
	} finally {
		await Deno.remove(root, { recursive: true })
	}
})

Deno.test("plugin discovery ignores loose legacy plugin exports without manifest.json", async () => {
	const root = await Deno.makeTempDir()
	try {
		await Deno.writeTextFile(
			join(root, "legacy.ts"),
			`export const legacy = { id: "legacy", name: "legacy", fields: [] }\n`,
		)
		const registrations = await discoverPlugins({ directories: [directoryUrl(root)] })
		assertEquals(registrations, [])
	} finally {
		await Deno.remove(root, { recursive: true })
	}
})

Deno.test("plugin discovery rejects an entry that escapes its package", async () => {
	const root = await Deno.makeTempDir()
	try {
		const packageDir = join(root, "package")
		await Deno.mkdir(packageDir)
		await Deno.writeTextFile(
			join(root, "outside.ts"),
			`throw new Error("outside module must not be imported")\n`,
		)
		await Deno.writeTextFile(
			join(packageDir, "manifest.json"),
			JSON.stringify({
				id: "escape-plugin",
				name: "Escape plugin",
				apiVersion: "1",
				roles: ["account"],
				config: { fields: [] },
				trust: "in-process",
				entry: "../outside.ts",
			}),
		)
		const errors: string[] = []
		const registrations = await discoverPlugins({
			directories: [directoryUrl(root)],
			onImportError(_url, error) {
				errors.push(String(error))
			},
		})
		assertEquals(registrations, [])
		assertEquals(errors.length, 1)
		assertEquals(errors[0].includes("traversal"), true)
	} finally {
		await Deno.remove(root, { recursive: true })
	}
})

Deno.test("plugin discovery applies manifest semantic validation before import", async () => {
	const root = await Deno.makeTempDir()
	try {
		const packageDir = join(root, "invalid")
		await Deno.mkdir(packageDir)
		await Deno.writeTextFile(join(packageDir, "mod.ts"), `throw new Error("must not import")\n`)
		await Deno.writeTextFile(
			join(packageDir, "manifest.json"),
			JSON.stringify({
				id: "Not-Safe",
				name: "Invalid plugin",
				apiVersion: "1",
				roles: ["account"],
				config: { fields: [] },
				trust: "in-process",
				entry: "./mod.ts",
			}),
		)
		const errors: string[] = []
		const registrations = await discoverPlugins({
			directories: [directoryUrl(root)],
			onImportError(_url, error) {
				errors.push(String(error))
			},
		})
		assertEquals(registrations, [])
		assertEquals(errors.length, 1)
		assertEquals(errors[0].includes("filesystem-safe"), true)
	} finally {
		await Deno.remove(root, { recursive: true })
	}
})

Deno.test("a module import failure does not suppress healthy discovered plugins", async () => {
	const root = await Deno.makeTempDir()
	try {
		const brokenDir = join(root, "a-broken")
		await Deno.mkdir(brokenDir)
		await Deno.writeTextFile(join(brokenDir, "mod.ts"), `throw new Error("broken module")\n`)
		await Deno.writeTextFile(
			join(brokenDir, "manifest.json"),
			JSON.stringify({
				id: "broken-plugin",
				name: "broken-plugin",
				apiVersion: "1",
				roles: ["account"],
				config: { fields: [] },
				trust: "in-process",
				entry: "./mod.ts",
			}),
		)
		await writePlugin(join(root, "b-healthy.ts"), "healthy", "healthy-plugin")
		const errors: Array<{ url: string; detail: string }> = []

		const registrations = await discoverPlugins({
			directories: [directoryUrl(root)],
			onImportError(moduleUrl, error) {
				errors.push({ url: moduleUrl.href, detail: String(error) })
			},
		})

		assertEquals(registrations.map((registration) => registration.manifest.id), [
			"healthy-plugin",
		])
		assertEquals(errors.length, 1)
		assertEquals(errors[0].url.endsWith("/a-broken/mod.ts"), true)
		assertEquals(errors[0].detail.includes("broken module"), true)
	} finally {
		await Deno.remove(root, { recursive: true })
	}
})

Deno.test("plugin discovery recursively scans plugin subdirectories", async () => {
	const root = await Deno.makeTempDir()
	try {
		const nested = join(root, "vendor", "account")
		await Deno.mkdir(nested, { recursive: true })
		await writePlugin(join(nested, "nested.ts"), "nested", "nested-plugin")

		const registrations = await discoverPlugins({ directories: [directoryUrl(root)] })

		assertEquals(registrations.map((registration) => registration.manifest.id), [
			"nested-plugin",
		])
	} finally {
		await Deno.remove(root, { recursive: true })
	}
})

Deno.test("plugin discovery cache keys load a changed module generation", async () => {
	const root = await Deno.makeTempDir()
	try {
		const path = join(root, "dynamic.ts")
		await writePlugin(path, "dynamicPlugin", "dynamic-plugin", "first")
		const first = await discoverPlugins({
			directories: [directoryUrl(root)],
			cacheKey: "generation-1",
		})

		await writePlugin(path, "dynamicPlugin", "dynamic-plugin", "second")
		const second = await discoverPlugins({
			directories: [directoryUrl(root)],
			cacheKey: "generation-2",
		})

		assertEquals(first[0].manifest.name, "first")
		assertEquals(second[0].manifest.name, "second")
	} finally {
		await Deno.remove(root, { recursive: true })
	}
})
