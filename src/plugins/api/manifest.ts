import type { PluginConfigSchema, PluginInvocationLimits, PluginPermissions } from "./config.ts"
import type { PluginRole } from "./roles.ts"
import type { ProtocolManifest } from "../protocol/types.ts"

export const PLUGIN_API_VERSION = "1" as const

export interface PluginManifest {
	id: string
	name: string
	description?: string
	version?: string
	apiVersion: typeof PLUGIN_API_VERSION
	roles: PluginRole[]
	/** Required when roles includes protocol; parser implementation lives in the entry module. */
	protocol?: ProtocolManifest
	config: PluginConfigSchema
	limits?: Partial<PluginInvocationLimits>
	permissions?: PluginPermissions
	trust: "in-process" | "isolated-process"
	/**
	 * Legacy hook surface exposed by the plugin. Only declared hooks are
	 * callable; the admin UI reports capabilities from this declaration.
	 */
	hooks?: PluginHookDeclaration
	/**
	 * Launch spec for isolated-process plugins. When omitted, the entry module
	 * is run by the host's own Deno CLI with no extra permissions — every
	 * privileged operation must go through the brokered protocol.
	 */
	runtime?: PluginRuntimeSpec
}

/** Which legacy hooks an external plugin implements. */
export interface PluginHookDeclaration {
	balance?: boolean
	checkin?: boolean
	discoverModels?: boolean
	healthProbe?: boolean
}

/** External launch spec; `command` without `args` runs the bare executable. */
export interface PluginRuntimeSpec {
	/** Executable to launch. Defaults to the host's own Deno CLI. */
	command?: string
	/** Arguments passed to `command`. Defaults to running the package entry. */
	args?: string[]
	/** Extra environment for the plugin process (never inherited secrets). */
	env?: Record<string, string>
}

/**
 * On-disk plugin package descriptor loaded from `plugins/<plugin>/manifest.json`.
 * A plugin is discoverable only when this file exists and points to its module.
 */
export interface PluginPackageManifest extends PluginManifest {
	/** Module path relative to the directory containing `manifest.json`. */
	entry: string
	/** Optional Fresh management-UI contribution shipped by the plugin. */
	ui?: {
		entry: string
		title?: string
	}
}

/** Durable lifecycle metadata stored in Deno KV for a managed plugin package. */
export interface PluginLifecycleState {
	id: string
	packagePath: string
	enabled: boolean
	installedAt: string
	updatedAt: string
	lastError?: string
}
