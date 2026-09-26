import { assertEquals } from "@std/assert"
import { dirname, join } from "node:path"
import { validatePluginTree, validatePluginTrees } from "./validate-plugins.ts"

async function write(path: string, value: string): Promise<void> {
	await Deno.mkdir(dirname(path), { recursive: true })
	await Deno.writeTextFile(path, value)
}

Deno.test("validatePluginTree accepts a complete package and skips heimdall-next", async () => {
	const root = await Deno.makeTempDir({ prefix: "heimdall-plugin-" })
	try {
		await write(
			join(root, "good", "manifest.json"),
			JSON.stringify({
				id: "good",
				name: "Good",
				apiVersion: "1",
				roles: ["ui"],
				config: { fields: [] },
				permissions: { assets: ["panel.js", "notes.txt"] },
				trust: "in-process",
				entry: "./mod.ts",
				ui: { entry: "panel.js" },
			}),
		)
		await write(join(root, "good", "mod.ts"), "export const registration = {};\n")
		await write(join(root, "good", "panel.js"), "export function init() {}\n")
		await write(join(root, "good", "notes.txt"), "ok\n")
		await write(join(root, "heimdall-next", "bad", "manifest.json"), "not json")

		assertEquals(await validatePluginTree(root), { manifests: 1, issues: [] })
	} finally {
		await Deno.remove(root, { recursive: true })
	}
})

Deno.test("validatePluginTree reports missing package files and duplicate IDs", async () => {
	const root = await Deno.makeTempDir({ prefix: "heimdall-plugin-" })
	try {
		const manifest = JSON.stringify({
			id: "duplicate",
			name: "Duplicate",
			apiVersion: "1",
			roles: ["account"],
			config: { fields: [] },
			permissions: { assets: ["missing.js"] },
			trust: "in-process",
			entry: "./mod.ts",
		})
		await write(join(root, "one", "manifest.json"), manifest)
		await write(join(root, "two", "manifest.json"), manifest)

		const report = await validatePluginTree(root)
		assertEquals(report.manifests, 2)
		assertEquals(report.issues.length, 2)
		assertEquals(report.issues[0].errors, [
			"manifest entry file does not exist: ./mod.ts",
			"declared asset file does not exist: missing.js",
		])
		assertEquals(report.issues[1].errors, [
			"manifest entry file does not exist: ./mod.ts",
			"declared asset file does not exist: missing.js",
			`duplicate plugin id; already declared by ${join(root, "one", "manifest.json")}`,
		])
	} finally {
		await Deno.remove(root, { recursive: true })
	}
})

Deno.test("validatePluginTree reports a missing root instead of silently succeeding", async () => {
	const root = `missing-${crypto.randomUUID()}`
	const report = await validatePluginTree(root)
	assertEquals(report, {
		manifests: 0,
		issues: [{
			path: root,
			errors: ["plugin root does not exist"],
		}],
	})
})

Deno.test("validatePluginTrees detects duplicate IDs across external roots", async () => {
	const first = await Deno.makeTempDir({ prefix: "heimdall-plugin-first-" })
	const second = await Deno.makeTempDir({ prefix: "heimdall-plugin-second-" })
	try {
		const manifest = JSON.stringify({
			id: "shared",
			name: "Shared",
			apiVersion: "1",
			roles: ["account"],
			config: { fields: [] },
			trust: "in-process",
			entry: "mod.ts",
		})
		await write(join(first, "manifest.json"), manifest)
		await write(join(first, "mod.ts"), "export const registration = {};\n")
		await write(join(second, "manifest.json"), manifest)
		await write(join(second, "mod.ts"), "export const registration = {};\n")

		const report = await validatePluginTrees([first, second])
		assertEquals(report.manifests, 2)
		assertEquals(report.issues, [{
			path: join(second, "manifest.json"),
			errors: [`duplicate plugin id; already declared by ${join(first, "manifest.json")}`],
		}])
	} finally {
		await Deno.remove(first, { recursive: true })
		await Deno.remove(second, { recursive: true })
	}
})
