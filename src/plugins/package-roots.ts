/**
 * Package roots for plugins discovered from disk at boot.
 *
 * Managed plugins record their package path in KV when installed, so the admin
 * asset endpoint can find their files. Bundled packages under `plugins/` are
 * registered straight into the plugin registry by `discoverPlugins()` and never
 * get a KV lifecycle entry — without this side table their declared assets
 * (notably a protocol's config page) would be unreachable even though the
 * manifest advertises them.
 *
 * Keyed by plugin id and only ever appended to: discovery runs with different
 * directories (the boot scan, a test fixture) must not evict each other's
 * entries. Serving still re-reads the manifest and enforces the asset
 * allowlist, so an entry here grants no access on its own.
 */
const bundledPackageRoots = new Map<string, string>()

/** Record where a discovered package lives. `root` must be a directory URL. */
export function registerBundledPackageRoot(id: string, root: URL): void {
	bundledPackageRoots.set(id, root.href)
}

/** Package root href for a bundled plugin, or undefined when it is not bundled. */
export function getBundledPackageRoot(id: string): string | undefined {
	return bundledPackageRoots.get(id)
}

/** Drop a bundled registration; used when a package is replaced or unloaded. */
export function forgetBundledPackageRoot(id: string): void {
	bundledPackageRoots.delete(id)
}
