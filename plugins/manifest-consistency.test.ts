import { assertEquals } from "@std/assert"
import type { Plugin } from "../src/types/plugin.ts"
import type { PluginRegistration } from "../src/plugins/runtime/index.ts"

type PackageManifest = {
	id: string
	roles: unknown[]
	config: { fields: unknown[] }
	entry: string
}

function isRegistration(value: unknown): value is PluginRegistration<Plugin> {
	if (!value || typeof value !== "object") return false
	const candidate = value as Partial<PluginRegistration<Plugin>>
	return !!candidate.manifest && typeof candidate.manifest === "object" &&
		typeof candidate.create === "function"
}

async function bundledManifestUrls(): Promise<URL[]> {
	const urls: URL[] = []
	for await (const entry of Deno.readDir(new URL("./", import.meta.url))) {
		if (!entry.isDirectory) continue
		const manifest = new URL(`${entry.name}/manifest.json`, import.meta.url)
		try {
			await Deno.stat(manifest)
			urls.push(manifest)
		} catch (error) {
			if (!(error instanceof Deno.errors.NotFound)) throw error
		}
	}
	return urls.sort((left, right) => left.href.localeCompare(right.href))
}

Deno.test("bundled plugin manifests mirror registration roles and config fields", async () => {
	for (const manifestUrl of await bundledManifestUrls()) {
		const manifest = JSON.parse(await Deno.readTextFile(manifestUrl)) as PackageManifest
		const module = await import(new URL(manifest.entry, manifestUrl).href) as Record<
			string,
			unknown
		>
		const registrations = Object.values(module).filter(isRegistration)
		assertEquals(registrations.length, 1, `${manifest.id} must export one registration`)
		const registration = registrations[0]
		assertEquals(registration.manifest.id, manifest.id, `${manifest.id} id drift`)
		assertEquals(registration.manifest.roles, manifest.roles, `${manifest.id} role drift`)
		assertEquals(
			registration.manifest.config.fields,
			manifest.config.fields,
			`${manifest.id} registration field schema drift`,
		)
		assertEquals(
			registration.create().fields,
			manifest.config.fields,
			`${manifest.id} runtime field drift`,
		)
	}
})
