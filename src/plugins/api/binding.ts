export interface PluginBinding {
	id?: string
	pluginId: string
	config: Record<string, unknown>
	enabled?: boolean
	order?: number
	role?: import("./roles.ts").PluginRole
	version?: string
}
