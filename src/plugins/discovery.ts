import type { Plugin } from "../../src/types/plugin.ts"
import type { PluginPackageManifest } from "./api/manifest.ts"
import { createExternalPluginRegistration } from "./runtime/index.ts"
import type { PluginRegistration } from "./runtime/index.ts"
import { validatePluginManifest } from "./runtime/validation.ts"
import { registerBundledPackageRoot } from "./package-roots.ts"

const MODULE_EXTENSIONS = new Set([".ts", ".mts", ".js", ".mjs"])

export interface PluginDiscoveryOptions {
	directories?: URL[]
	onImportError?: (moduleUrl: URL, error: unknown) => void
	/** Unique value used to bypass the ESM cache during a runtime reload. */
	cacheKey?: string
}

function isPluginRegistration(value: unknown): value is PluginRegistration<Plugin> {
	if (!value || typeof value !== "object") return false
	const candidate = value as Partial<PluginRegistration<Plugin>>
	return !!candidate.manifest &&
		typeof candidate.manifest === "object" &&
		typeof candidate.create === "function"
}

function isPackageManifest(value: unknown): value is PluginPackageManifest {
	if (!value || typeof value !== "object") return false
	const manifest = value as Partial<PluginPackageManifest>
	return typeof manifest.id === "string" && manifest.id.length > 0 &&
		typeof manifest.name === "string" && manifest.name.length > 0 &&
		manifest.apiVersion === "1" &&
		Array.isArray(manifest.roles) &&
		!!manifest.config && typeof manifest.config === "object" &&
		(manifest.trust === "in-process" || manifest.trust === "isolated-process") &&
		typeof manifest.entry === "string" && manifest.entry.length > 0
}

/**
 * Entry paths are resolved from untrusted package metadata. Keep the check
 * here, before import(), so discovery cannot turn `../outside.ts` into a host
 * module import. Lifecycle loading has a parallel check because it accepts
 * persisted packages independently of discovery.
 */
function assertSafeEntryPath(entry: string): void {
	let decoded: string
	try {
		decoded = decodeURIComponent(entry)
	} catch {
		throw new TypeError("plugin entry path has invalid encoding")
	}
	if (
		!decoded || decoded.includes("\\") || decoded.includes("\0") || decoded.startsWith("/") ||
		/^[A-Za-z]:/.test(decoded)
	) {
		throw new TypeError("plugin entry must be a relative path")
	}
	const normalized = decoded.startsWith("./") ? decoded.slice(2) : decoded
	if (
		!normalized ||
		normalized.split("/").some((segment) => !segment || segment === "." || segment === "..")
	) {
		throw new TypeError("plugin entry path traversal is not allowed")
	}
	const dot = normalized.lastIndexOf(".")
	const extension = dot < 0 ? "" : normalized.slice(dot).toLowerCase()
	if (!MODULE_EXTENSIONS.has(extension)) {
		throw new TypeError("unsupported plugin entry file type")
	}
}

function resolvePackageEntry(manifestUrl: URL, entry: string): { root: URL; entry: URL } {
	assertSafeEntryPath(entry)
	const root = new URL("./", manifestUrl)
	const target = new URL(entry, root)
	if (
		target.protocol !== "file:" || !target.href.startsWith(root.href) || target.search ||
		target.hash
	) {
		throw new TypeError("plugin entry must stay inside its package")
	}
	return { root, entry: target }
}

async function discoverManifestFiles(directory: URL): Promise<URL[]> {
	const manifests: URL[] = []
	try {
		for await (const entry of Deno.readDir(directory)) {
			const entryUrl = new URL(entry.name + (entry.isDirectory ? "/" : ""), directory)
			if (entry.isDirectory) {
				manifests.push(...await discoverManifestFiles(entryUrl))
			} else if (entry.isFile && entry.name === "manifest.json") {
				manifests.push(entryUrl)
			}
		}
	} catch (error) {
		if (!(error instanceof Deno.errors.NotFound)) throw error
	}
	return manifests.sort((left, right) => left.href.localeCompare(right.href))
}

async function readPackageManifest(manifestUrl: URL): Promise<PluginPackageManifest> {
	let value: unknown
	try {
		value = JSON.parse(await Deno.readTextFile(manifestUrl))
	} catch (error) {
		throw new TypeError(`invalid plugin manifest ${manifestUrl.href}: ${String(error)}`)
	}
	if (!isPackageManifest(value)) {
		throw new TypeError(`invalid plugin manifest ${manifestUrl.href}`)
	}
	let errors: string[]
	try {
		errors = validatePluginManifest(value)
	} catch (error) {
		throw new TypeError(`invalid plugin manifest ${manifestUrl.href}: ${String(error)}`)
	}
	if (errors.length > 0) {
		throw new TypeError(`invalid plugin manifest ${manifestUrl.href}: ${errors.join("; ")}`)
	}
	assertSafeEntryPath(value.entry)
	return value
}

export async function discoverPlugins(
	options: PluginDiscoveryOptions = {},
): Promise<PluginRegistration<Plugin>[]> {
	// Plugins live outside src/ and are visible only through manifest.json.
	// Loose TypeScript files and legacy exports are deliberately never scanned.
	const directories = [...(options.directories ?? [new URL("../../plugins/", import.meta.url)])]
		.sort((left, right) => left.href.localeCompare(right.href))
	const registrations: PluginRegistration<Plugin>[] = []
	const discoveredIds = new Set<string>()

	for (const directory of directories) {
		for (const manifestUrl of await discoverManifestFiles(directory)) {
			let packageManifest: PluginPackageManifest
			try {
				packageManifest = await readPackageManifest(manifestUrl)
			} catch (error) {
				options.onImportError?.(manifestUrl, error)
				continue
			}

			let packageRoot: URL
			let moduleUrl: URL
			try {
				const resolved = resolvePackageEntry(
					manifestUrl,
					packageManifest.entry,
				)
				packageRoot = resolved.root
				moduleUrl = resolved.entry
			} catch (error) {
				options.onImportError?.(manifestUrl, error)
				continue
			}

			if (packageManifest.trust === "isolated-process") {
				// Isolated entries run in a child process and are never imported
				// into the host, including for statically shipped packages.
				if (discoveredIds.has(packageManifest.id)) {
					throw new TypeError(`duplicate discovered plugin id: ${packageManifest.id}`)
				}
				discoveredIds.add(packageManifest.id)
				registerBundledPackageRoot(packageManifest.id, packageRoot)
				registrations.push(
					createExternalPluginRegistration(packageManifest, {
						packageRoot,
						entryUrl: moduleUrl,
					}),
				)
				continue
			}

			let module: Record<string, unknown>
			try {
				const importUrl = new URL(moduleUrl)
				if (options.cacheKey) importUrl.searchParams.set("plugin_reload", options.cacheKey)
				module = await import(importUrl.href) as Record<string, unknown>
			} catch (error) {
				options.onImportError?.(moduleUrl, error)
				continue
			}
			const moduleRegistrations = Object.values(module).filter(isPluginRegistration)
			if (moduleRegistrations.length !== 1) {
				options.onImportError?.(
					moduleUrl,
					new TypeError("plugin entry must export exactly one registration"),
				)
				continue
			}

			const registration = moduleRegistrations[0]
			if (registration.manifest.id !== packageManifest.id) {
				options.onImportError?.(
					moduleUrl,
					new TypeError("manifest id does not match plugin registration"),
				)
				continue
			}

			if (discoveredIds.has(packageManifest.id)) {
				throw new TypeError(`duplicate discovered plugin id: ${packageManifest.id}`)
			}
			discoveredIds.add(packageManifest.id)
			// In-process packages are imported rather than launched, but their
			// files still back the admin asset endpoint.
			registerBundledPackageRoot(packageManifest.id, packageRoot)
			registrations.push({ ...registration, manifest: packageManifest })
		}
	}

	return registrations
}
