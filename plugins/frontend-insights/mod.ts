import type { Plugin } from "../../src/plugins/base.ts"
import { PLUGIN_API_VERSION } from "../../src/plugins/api/index.ts"
import { businessCapability } from "../../src/plugins/business/index.ts"
import type { PluginRegistration } from "../../src/plugins/runtime/index.ts"

const frontendInsights: Plugin = {
	id: "frontend-insights",
	name: "Frontend Insights",
	description: "在管理控制台中提供可扩展的前端运行概览面板",
	version: "1.0.0",
	fields: [],
}

/**
 * A UI plugin contributes a browser module through the same business-capability
 * registry used by tools and operations. The module receives the live dashboard
 * object from the host and owns its own DOM lifecycle, so unloading the plugin
 * does not require a dashboard release.
 */
const adminExtension = businessCapability({
	id: "ui.frontend-insights",
	role: "ui",
	run: () => [{
		id: "frontend-insights",
		title: "Frontend Insights",
		href: "/plugin/frontend-insights/frontend-insights.js",
		order: 100,
	}],
})

export const frontendInsightsRegistration: PluginRegistration<Plugin> = {
	manifest: {
		id: frontendInsights.id,
		name: frontendInsights.name,
		description: frontendInsights.description,
		version: frontendInsights.version,
		apiVersion: PLUGIN_API_VERSION,
		roles: ["ui"],
		config: { fields: frontendInsights.fields },
		trust: "in-process",
	},
	businessCapabilities: [adminExtension],
	create: () => ({ ...frontendInsights, fields: [...frontendInsights.fields] }),
}
