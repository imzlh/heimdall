/**
 * Dynamic plugin lifecycle management.
 *
 * Installation, activation, persistence, restoration, asset serving, and
 * per-plugin error isolation are implemented here so API handlers remain thin.
 */

import type { Plugin } from "../types/plugin.ts"
import type { PluginLifecycleState, PluginPackageManifest } from "./api/index.ts"
import type { PluginRegistration } from "./runtime/index.ts"
import { createExternalPluginRegistration, validatePluginManifest } from "./runtime/index.ts"
import { getKv, KV_KEYS } from "../store/kv.ts"
import { businessCapability } from "./business/index.ts"
import { getBundledPackageRoot } from "./package-roots.ts"

const MODULE_EXTENSIONS = new Set([".ts", ".mts", ".js", ".mjs"])
const UI_MODULE_EXTENSIONS = new Set([".js", ".mjs"])
const ASSET_CONTENT_TYPES = new Map([
	[".css", "text/css; charset=utf-8"],
	[".gif", "image/gif"],
	[".html", "text/html; charset=utf-8"],
	[".ico", "image/x-icon"],
	[".jpeg", "image/jpeg"],
	[".jpg", "image/jpeg"],
	[".js", "text/javascript; charset=utf-8"],
	[".json", "application/json; charset=utf-8"],
	[".png", "image/png"],
	[".svg", "image/svg+xml"],
	[".txt", "text/plain; charset=utf-8"],
	[".webp", "image/webp"],
])

function extension(path: string): string {
	const name = path.split("/").at(-1) ?? ""
	const dot = name.lastIndexOf(".")
	return dot < 0 ? "" : name.slice(dot).toLowerCase()
}

export function assertSafePluginPath(path: string, purpose: "entry" | "asset"): void {
	let decoded: string
	try {
		decoded = decodeURIComponent(path)
	} catch {
		throw new TypeError(`invalid ${purpose} path encoding`)
	}
	if (!decoded || decoded.includes("\\") || decoded.includes("\0") || decoded.startsWith("/")) {
		throw new TypeError(`invalid ${purpose} path`)
	}
	// `./mod.ts` is the conventional way to write a relative entry and is what
	// every bundled manifest uses. URL resolution treats it as `mod.ts`, so
	// rejecting it here (as traversal) made those packages unloadable through
	// the managed path even though discovery accepted them. Only the leading
	// marker is dropped; a `.` or `..` anywhere else is still refused.
	const normalized = decoded.startsWith("./") ? decoded.slice(2) : decoded
	if (
		!normalized || normalized.split("/").some((part) => !part || part === "." || part === "..")
	) {
		throw new TypeError(`${purpose} path traversal is not allowed`)
	}
	const allowed = purpose === "entry" ? MODULE_EXTENSIONS : ASSET_CONTENT_TYPES
	if (!allowed.has(extension(normalized))) throw new TypeError(`unsupported ${purpose} file type`)
}

function asPackageManifest(value: unknown): PluginPackageManifest {
	if (!value || typeof value !== "object") throw new TypeError("manifest must be an object")
	const manifest = value as PluginPackageManifest
	if (typeof manifest.entry !== "string") throw new TypeError("manifest entry is required")
	const errors = validatePluginManifest(manifest)
	if (errors.length) throw new TypeError(errors.join("; "))
	assertSafePluginPath(manifest.entry, "entry")
	if (manifest.ui) {
		if (!manifest.roles.includes("ui")) {
			throw new TypeError("UI contribution requires the ui role")
		}
		if (typeof manifest.ui.entry !== "string") throw new TypeError("UI entry is invalid")
		assertSafePluginPath(manifest.ui.entry, "asset")
		if (!UI_MODULE_EXTENSIONS.has(extension(manifest.ui.entry))) {
			throw new TypeError("UI entry must be a JavaScript module")
		}
		if (!(manifest.permissions?.assets ?? []).includes(manifest.ui.entry)) {
			throw new TypeError("UI entry is not declared in asset permissions")
		}
	}
	return manifest
}

/** Add the manifest-declared browser module to the same UI capability stream as
 * in-process contributions. The module is fetched through the authenticated
 * admin asset endpoint by the dashboard's extension host. */
function withManifestUi(
	registration: PluginRegistration<Plugin>,
	manifest: PluginPackageManifest,
): PluginRegistration<Plugin> {
	if (!manifest.ui) return registration
	const entryPath = manifest.ui.entry.split("/").map((segment) => encodeURIComponent(segment))
		.join(
			"/",
		)
	const href = `/api/admin/plugins/${encodeURIComponent(manifest.id)}/assets/${entryPath}`
	const capability = businessCapability({
		id: `ui.manifest.${manifest.id}`,
		role: "ui",
		run: () => [{ id: manifest.id, title: manifest.ui?.title ?? manifest.name, href }],
	})
	return {
		...registration,
		businessCapabilities: [...(registration.businessCapabilities ?? []), capability],
	}
}

function packageUrl(packagePath: string): URL {
	const url = new URL(packagePath)
	if (url.protocol !== "file:") throw new TypeError("plugin package must be a local file URL")
	if (!url.pathname.endsWith("/")) url.pathname += "/"
	return url
}

async function readManifest(packagePath: string): Promise<PluginPackageManifest> {
	const text = await Deno.readTextFile(new URL("manifest.json", packageUrl(packagePath)))
	return asPackageManifest(JSON.parse(text))
}

function containedUrl(relativePath: string, root: URL): URL {
	const target = new URL(relativePath, root)
	if (target.protocol !== "file:" || !target.href.startsWith(root.href)) {
		throw new TypeError("plugin path escapes its package")
	}
	return target
}

async function loadRegistration(
	state: PluginLifecycleState,
): Promise<{ manifest: PluginPackageManifest; registration: PluginRegistration<Plugin> }> {
	const root = packageUrl(state.packagePath)
	const manifest = await readManifest(state.packagePath)
	if (manifest.id !== state.id) throw new TypeError("persisted plugin id does not match manifest")
	if (manifest.trust === "isolated-process") {
		// The entry module runs in a child process; it is never imported here.
		return {
			manifest,
			registration: withManifestUi(
				createExternalPluginRegistration(manifest, {
					packageRoot: root,
					entryUrl: containedUrl(manifest.entry, root),
				}),
				manifest,
			),
		}
	}
	const entry = containedUrl(manifest.entry, root)
	entry.searchParams.set("plugin_lifecycle", crypto.randomUUID())
	const module = await import(entry.href) as Record<string, unknown>
	const registrations = Object.values(module).filter((
		candidate,
	): candidate is PluginRegistration<Plugin> =>
		!!candidate && typeof candidate === "object" &&
		typeof (candidate as PluginRegistration<Plugin>).create === "function" &&
		!!(candidate as PluginRegistration<Plugin>).manifest
	)
	if (registrations.length !== 1) {
		throw new TypeError("plugin entry must export exactly one registration")
	}
	const registration = registrations[0]
	if (registration.manifest.id !== manifest.id) {
		throw new TypeError("manifest id does not match plugin registration")
	}
	return { manifest, registration: withManifestUi({ ...registration, manifest }, manifest) }
}

export interface PluginLifecycleHooks {
	register(registration: PluginRegistration<Plugin>): void
	/**
	 * Remove a live registration and return it when possible. Keeping the
	 * in-memory registration lets lifecycle mutations compensate a persistence
	 * failure without importing the package entry again (which may have become
	 * unavailable or corrupt since it was enabled).
	 *
	 * `void` remains accepted for lightweight embedders and older test seams; in
	 * that case the manager falls back to loading the package only on rollback.
	 */
	unregister(id: string): Promise<PluginRegistration<Plugin> | void>
}

export interface PluginRestoreResult {
	id: string
	restored: boolean
	error?: string
}

export class PluginLifecycleManager {
	readonly #operations = new Map<string, Promise<void>>()

	constructor(private readonly hooks: PluginLifecycleHooks) {}

	/** Serialize lifecycle mutations for one plugin without blocking unrelated plugins. */
	async #serialize<T>(id: string, operation: () => Promise<T>): Promise<T> {
		const previous = this.#operations.get(id) ?? Promise.resolve()
		let release!: () => void
		const current = new Promise<void>((resolve) => {
			release = resolve
		})
		const queued = previous.catch(() => {}).then(() => current)
		this.#operations.set(id, queued)
		await previous.catch(() => {})
		try {
			return await operation()
		} finally {
			release()
			if (this.#operations.get(id) === queued) this.#operations.delete(id)
		}
	}

	async list(): Promise<PluginLifecycleState[]> {
		const states: PluginLifecycleState[] = []
		for await (
			const entry of getKv().list<PluginLifecycleState>({
				prefix: KV_KEYS.pluginLifecyclePrefix(),
			})
		) states.push(entry.value)
		return states.sort((left, right) => left.id.localeCompare(right.id))
	}

	async install(packagePath: string, enabled = true): Promise<PluginLifecycleState> {
		const root = packageUrl(packagePath)
		const manifest = await readManifest(root.href)
		return await this.#serialize(manifest.id, async () => {
			const existing = await getKv().get<PluginLifecycleState>(
				KV_KEYS.pluginLifecycle(manifest.id),
			)
			if (existing.value) throw new TypeError(`plugin is already installed: ${manifest.id}`)
			const now = new Date().toISOString()
			const state: PluginLifecycleState = {
				id: manifest.id,
				packagePath: root.href,
				enabled,
				installedAt: now,
				updatedAt: now,
			}
			if (enabled) {
				const loaded = await loadRegistration(state)
				this.hooks.register(loaded.registration)
			}
			try {
				await getKv().set(KV_KEYS.pluginLifecycle(state.id), state)
			} catch (error) {
				if (enabled) await this.hooks.unregister(state.id).catch(() => {})
				throw error
			}
			return state
		})
	}

	async enable(id: string): Promise<PluginLifecycleState> {
		return await this.#serialize(id, async () => {
			const state = await this.require(id)
			if (state.enabled) return state
			const loaded = await loadRegistration(state)
			this.hooks.register(loaded.registration)
			const next = {
				...state,
				enabled: true,
				updatedAt: new Date().toISOString(),
				lastError: undefined,
			}
			try {
				await getKv().set(KV_KEYS.pluginLifecycle(id), next)
			} catch (error) {
				await this.hooks.unregister(id).catch(() => {})
				throw error
			}
			return next
		})
	}

	async disable(id: string): Promise<PluginLifecycleState> {
		return await this.#serialize(id, async () => {
			const state = await this.require(id)
			if (!state.enabled) return state
			const removed = await this.hooks.unregister(id)
			const next = {
				...state,
				enabled: false,
				updatedAt: new Date().toISOString(),
				lastError: undefined,
			}
			try {
				await getKv().set(KV_KEYS.pluginLifecycle(id), next)
			} catch (error) {
				await this.#restoreAfterMutationFailure(state, removed)
				throw error
			}
			return next
		})
	}

	async uninstall(id: string): Promise<void> {
		await this.#serialize(id, async () => {
			const state = await this.require(id)
			const removed = state.enabled ? await this.hooks.unregister(id) : undefined
			try {
				await getKv().delete(KV_KEYS.pluginLifecycle(id))
			} catch (error) {
				if (state.enabled) await this.#restoreAfterMutationFailure(state, removed)
				throw error
			}
		})
	}

	/**
	 * Restore the active registration after a failed lifecycle write. New hooks
	 * return the exact object removed from the live registry, so this path is
	 * independent of package files. The import fallback keeps custom embedders
	 * that still implement the historical `unregister(): Promise<void>` shape
	 * compensatable as well.
	 */
	async #restoreAfterMutationFailure(
		state: PluginLifecycleState,
		removed: PluginRegistration<Plugin> | void,
	): Promise<void> {
		if (removed) {
			this.hooks.register(removed)
			return
		}
		const loaded = await loadRegistration(state)
		this.hooks.register(loaded.registration)
	}

	async restore(): Promise<PluginRestoreResult[]> {
		const results: PluginRestoreResult[] = []
		for (const state of await this.list()) {
			if (!state.enabled) {
				results.push({ id: state.id, restored: false })
				continue
			}
			try {
				const loaded = await loadRegistration(state)
				this.hooks.register(loaded.registration)
				results.push({ id: state.id, restored: true })
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error)
				await getKv().set(KV_KEYS.pluginLifecycle(state.id), {
					...state,
					lastError: message.slice(0, 512),
					updatedAt: new Date().toISOString(),
				}).catch(() => {})
				results.push({ id: state.id, restored: false, error: message })
			}
		}
		return results
	}

	/**
	 * Serve a file a plugin package declared in `permissions.assets`.
	 *
	 * Managed packages are located through their KV lifecycle record. A plugin
	 * discovered from disk at boot has no such record, so its bundled package
	 * root is used instead — otherwise a bundled protocol could advertise a
	 * config page the dashboard can never fetch. Both paths then run the same
	 * checks: the request path must be safe, the manifest must list it as an
	 * asset, and the resolved file must stay inside the package and be a real
	 * file rather than a symlink pointing out of it.
	 */
	async asset(id: string, path: string): Promise<Response> {
		assertSafePluginPath(path, "asset")
		const entry = await getKv().get<PluginLifecycleState>(KV_KEYS.pluginLifecycle(id))
		let packagePath: string
		if (entry.value) {
			if (!entry.value.enabled) return new Response("Not Found", { status: 404 })
			packagePath = entry.value.packagePath
		} else {
			const bundled = getBundledPackageRoot(id)
			if (!bundled) throw new TypeError(`plugin is not installed: ${id}`)
			packagePath = bundled
		}
		const manifest = await readManifest(packagePath)
		if (!(manifest.permissions?.assets ?? []).includes(path)) {
			return new Response("Forbidden", { status: 403 })
		}
		const file = containedUrl(path, packageUrl(packagePath))
		try {
			const info = await Deno.lstat(file)
			if (!info.isFile || info.isSymlink) return new Response("Not Found", { status: 404 })
			const body = await Deno.readFile(file)
			return new Response(body, {
				headers: {
					"cache-control": "no-store",
					"content-type": ASSET_CONTENT_TYPES.get(extension(path))!,
					"x-content-type-options": "nosniff",
				},
			})
		} catch (error) {
			if (error instanceof Deno.errors.NotFound) {
				return new Response("Not Found", { status: 404 })
			}
			throw error
		}
	}

	/**
	 * Serve a file from a plugin package's `static/` directory — the
	 * plugin-authored public area, exposed unauthenticated at `/plugin/<id>/…`
	 * exactly like the dashboard's own `/ui` assets. Placing a file under
	 * `static/` is the plugin declaring it fit for direct access, so no
	 * manifest allowlist applies. Everything else in the package (entry
	 * module, manifest, anything outside `static/`) stays unreachable here,
	 * and the same safety checks as `asset()` still guard the path itself.
	 */
	async staticAsset(id: string, path: string): Promise<Response> {
		const notFound = new Response("Not Found", { status: 404 })
		if (!id || !path) return notFound
		assertSafePluginPath(path, "asset")
		const entry = await getKv().get<PluginLifecycleState>(KV_KEYS.pluginLifecycle(id))
		let packagePath: string | undefined
		if (entry.value) {
			if (!entry.value.enabled) return notFound
			packagePath = entry.value.packagePath
		} else {
			packagePath = getBundledPackageRoot(id)
		}
		if (!packagePath) return notFound
		const file = containedUrl(`static/${path}`, packageUrl(packagePath))
		try {
			const info = await Deno.lstat(file)
			if (!info.isFile || info.isSymlink) return notFound
			const type = ASSET_CONTENT_TYPES.get(extension(path))
			if (!type) return notFound
			const body = await Deno.readFile(file)
			return new Response(body, {
				headers: {
					"cache-control": "no-cache",
					"content-type": type,
					"x-content-type-options": "nosniff",
				},
			})
		} catch (error) {
			if (error instanceof Deno.errors.NotFound) return notFound
			throw error
		}
	}

	private async require(id: string): Promise<PluginLifecycleState> {
		const entry = await getKv().get<PluginLifecycleState>(KV_KEYS.pluginLifecycle(id))
		if (!entry.value) throw new TypeError(`plugin is not installed: ${id}`)
		return entry.value
	}
}
