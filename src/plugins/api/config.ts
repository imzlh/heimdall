import type { FieldDef } from "../../../src/types/plugin.ts"

/** Phase 1 schema keeps the existing admin FieldDef renderer authoritative. */
export interface PluginConfigSchema {
	fields: FieldDef[]
	additionalProperties?: boolean
}

export interface PluginInvocationLimits {
	timeoutMs: number
	maxActive: number
	maxActivePerInstance: number
	maxRequestBytes: number
	maxResponseBytes: number
	maxRestarts: number
	/** Maximum private working-set bytes for an isolated plugin process. */
	memoryBytes?: number
	/** Maximum cumulative processor time in milliseconds for an isolated process. */
	cpuTimeMs?: number
}

export interface PluginPermissions {
	network?: string[]
	credentials?: string[]
	storage?: boolean
	/** Relative static-resource paths exposed by the plugin asset API. */
	assets?: string[]
}
