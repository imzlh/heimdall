import { dirname, join } from "node:path"
import type { PluginPackageManifest } from "../src/plugins/api/manifest.ts"
import { validatePluginManifest } from "../src/plugins/runtime/validation.ts"

const ENTRY_EXTENSIONS = new Set([".ts", ".mts", ".js", ".mjs"])
const UI_EXTENSIONS = new Set([".js", ".mjs"])

export interface PluginValidationIssue {
	path: string
	errors: string[]
}

export interface PluginValidationReport {
	manifests: number
	issues: PluginValidationIssue[]
}

function childPath(parent: string, name: string): string {
	return join(parent, name)
}

function decodePath(path: string): string | undefined {
	try {
		return decodeURIComponent(path)
	} catch {
		return undefined
	}
}

function extension(path: string): string {
	const name = (decodePath(path) ?? path).split("/").at(-1) ?? ""
	const dot = name.lastIndexOf(".")
	return dot < 0 ? "" : name.slice(dot).toLowerCase()
}

function isSafeRelativePath(path: string): boolean {
	const decoded = decodePath(path)
	if (
		!decoded || decoded.includes("\\") || decoded.includes("\0") || decoded.startsWith("/") ||
		/^[A-Za-z]:/.test(decoded)
	) {
		return false
	}
	const normalized = decoded.startsWith("./") ? decoded.slice(2) : decoded
	return normalized.length > 0 &&
		normalized.split("/").every((segment) =>
			segment.length > 0 && segment !== "." && segment !== ".."
		)
}

async function existsAsFile(path: string): Promise<boolean> {
	try {
		return (await Deno.stat(path)).isFile
	} catch (error) {
		if (error instanceof Deno.errors.NotFound) return false
		throw error
	}
}

async function manifestFiles(root: string): Promise<string[]> {
	const files: string[] = []
	try {
		for await (const entry of Deno.readDir(root)) {
			// Keep the repository's alternate implementation out of the default scan.
			if (entry.name.toLowerCase() === "heimdall-next") continue
			const path = childPath(root, entry.name)
			if (entry.isDirectory) files.push(...await manifestFiles(path))
			else if (entry.isFile && entry.name === "manifest.json") files.push(path)
		}
	} catch (error) {
		if (error instanceof Deno.errors.NotFound) return files
		throw error
	}
	return files.sort((left, right) => left.localeCompare(right))
}

function parseManifest(value: unknown): PluginPackageManifest {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new TypeError("manifest must be a JSON object")
	}
	return value as PluginPackageManifest
}

async function validatePackageManifest(path: string): Promise<string[]> {
	let value: unknown
	try {
		value = JSON.parse(await Deno.readTextFile(path))
	} catch (error) {
		return [`unable to read manifest: ${String(error)}`]
	}

	let manifest: PluginPackageManifest
	try {
		manifest = parseManifest(value)
	} catch (error) {
		return [String(error instanceof Error ? error.message : error)]
	}

	const errors: string[] = []
	try {
		errors.push(...validatePluginManifest(manifest))
	} catch (error) {
		// Keep malformed JSON actionable instead of exposing a validator stack trace.
		errors.push(
			`manifest shape is invalid: ${String(error instanceof Error ? error.message : error)}`,
		)
	}

	if (typeof manifest.entry !== "string" || !manifest.entry.trim()) {
		errors.push("manifest entry is required")
	} else {
		const safeEntry = isSafeRelativePath(manifest.entry)
		if (!safeEntry) {
			errors.push("manifest entry must be a safe relative path")
		}
		if (safeEntry && !ENTRY_EXTENSIONS.has(extension(manifest.entry))) {
			errors.push("manifest entry must use .ts, .mts, .js, or .mjs")
		} else if (
			safeEntry && !await existsAsFile(
				childPath(dirname(path), decodePath(manifest.entry)!),
			)
		) {
			errors.push(`manifest entry file does not exist: ${manifest.entry}`)
		}
	}

	if (manifest.ui !== undefined) {
		const uiEntry = manifest.ui && typeof manifest.ui === "object"
			? manifest.ui.entry
			: undefined
		if (typeof uiEntry !== "string" || !uiEntry.trim()) {
			errors.push("UI entry is required when manifest.ui is declared")
		} else {
			const safeUiEntry = isSafeRelativePath(uiEntry)
			if (!safeUiEntry) errors.push("UI entry must be a safe relative path")
			if (safeUiEntry && !UI_EXTENSIONS.has(extension(uiEntry))) {
				errors.push("UI entry must use .js or .mjs")
			} else if (
				safeUiEntry && !await existsAsFile(
					childPath(dirname(path), decodePath(uiEntry)!),
				)
			) {
				errors.push(`UI entry file does not exist: ${uiEntry}`)
			}
		}
	}

	const assets = manifest.permissions && typeof manifest.permissions === "object" &&
			Array.isArray(manifest.permissions.assets)
		? manifest.permissions.assets
		: []
	for (const asset of assets) {
		if (typeof asset !== "string" || !isSafeRelativePath(asset)) continue
		if (!await existsAsFile(childPath(dirname(path), asset))) {
			errors.push(`declared asset file does not exist: ${asset}`)
		}
	}
	return [...new Set(errors)]
}

async function validatePluginTreeInternal(
	root: string,
	ids: Map<string, string>,
): Promise<PluginValidationReport> {
	try {
		const rootInfo = await Deno.stat(root)
		if (!rootInfo.isDirectory) {
			return {
				manifests: 0,
				issues: [{ path: root, errors: ["plugin root is not a directory"] }],
			}
		}
	} catch (error) {
		if (error instanceof Deno.errors.NotFound) {
			return {
				manifests: 0,
				issues: [{ path: root, errors: ["plugin root does not exist"] }],
			}
		}
		throw error
	}
	const paths = await manifestFiles(root)
	const issues: PluginValidationIssue[] = []
	for (const path of paths) {
		const errors = await validatePackageManifest(path)
		try {
			const value = JSON.parse(await Deno.readTextFile(path)) as { id?: unknown }
			if (typeof value.id === "string" && value.id.trim()) {
				const previous = ids.get(value.id)
				if (previous) errors.push(`duplicate plugin id; already declared by ${previous}`)
				else ids.set(value.id, path)
			}
		} catch {
			// Parsing errors are already reported by validatePackageManifest.
		}
		if (errors.length) issues.push({ path, errors: [...new Set(errors)] })
	}
	return { manifests: paths.length, issues }
}

export async function validatePluginTree(root = "plugins"): Promise<PluginValidationReport> {
	return await validatePluginTreeInternal(root, new Map())
}

export async function validatePluginTrees(roots = ["plugins"]): Promise<PluginValidationReport> {
	const report: PluginValidationReport = { manifests: 0, issues: [] }
	const ids = new Map<string, string>()
	for (const root of roots) {
		const item = await validatePluginTreeInternal(root, ids)
		report.manifests += item.manifests
		report.issues.push(...item.issues)
	}
	return report
}

async function main(): Promise<void> {
	const args = Deno.args.filter((argument) => argument !== "--")
	const roots = args.length ? args : ["plugins"]
	const report = await validatePluginTrees(roots)
	if (report.issues.length) {
		for (const issue of report.issues) {
			console.error(`FAIL ${issue.path}`)
			for (const error of issue.errors) console.error(`  - ${error}`)
		}
		console.error(`Plugin manifest validation failed (${report.issues.length} package(s)).`)
		Deno.exit(1)
	}
	console.log(`Validated ${report.manifests} plugin manifest(s).`)
}

if (import.meta.main) await main()
