import type { WireProtocol } from "../../../src/types/protocol.ts"
import { anthropicProtocol } from "./anthropic.ts"
import { openAIProtocol } from "./openai.ts"
import type { OperationDescriptor, ProtocolPlugin, ProtocolUiManifest } from "./types.ts"
import type { ProtocolManifest } from "./types.ts"

/** Resolved protocol config-UI contribution shown by the channel form. */
export interface ProtocolUiDefinition {
	/** URL of the plugin-shipped HTML page. Absent for form mode. */
	href?: string
	/** Tab label override for the config page. */
	title?: string
	/** "iframe" (default) embeds the plugin page; "form" renders native fields. */
	mode?: "iframe" | "form"
	/** iframe mode: initial frame height in px. */
	height?: number
	/** iframe mode: frame width in px; omitted spans the full form column. */
	width?: number
	/** form mode: plugin config field keys rendered on this tab, in order. */
	fields?: string[]
}

/** Public metadata used by the admin UI when editing channel compatibility. */
export interface ProtocolDefinition {
	/** Stable key used in Channel.compat and the UI form. */
	key: string
	/** Adapter identity, useful for diagnostics and manifest ownership. */
	id: string
	/** Human-readable label. */
	name: string
	/** Wire shape understood by the core converter/router. */
	protocol: WireProtocol
	baseUrlLabel?: string
	baseUrlPlaceholder?: string
	/** Plugin-shipped iframe config page; built-ins never carry one. */
	ui?: ProtocolUiDefinition
	operations: readonly OperationDescriptor[]
	plugin: ProtocolPlugin
	/** Channel.compat key used by this protocol. Defaults to key. */
	compatKey?: string
	/** Owning plugin id for manifest-contributed protocol aliases. */
	ownerPluginId?: string
}

export type ProtocolRegistration =
	| ProtocolDefinition
	| (ProtocolPlugin & {
		key?: string
		name?: string
		baseUrlLabel?: string
		baseUrlPlaceholder?: string
		compatKey?: string
		ownerPluginId?: string
		ui?: ProtocolUiDefinition
	})

/** Apply JSON manifest metadata to the executable adapter exported by a plugin. */
export function protocolRegistrationFromManifest(
	registration: ProtocolRegistration,
	manifest: ProtocolManifest,
): ProtocolRegistration {
	const merged = {
		...registration,
		key: manifest.key,
		name: manifest.name,
		protocol: manifest.protocol,
		compatKey: manifest.compatKey,
		baseUrlLabel: manifest.baseUrlLabel,
		baseUrlPlaceholder: manifest.baseUrlPlaceholder,
		operations: manifest.operations,
	}
	if ("plugin" in registration) {
		return { ...registration, ...merged, plugin: registration.plugin }
	}
	return merged
}

/**
 * Turn a manifest `protocol.ui` declaration into the dashboard-embeddable
 * definition. The href always points at the admin asset endpoint of the owning
 * plugin; callers without an owning plugin id (built-ins) have no UI to
 * resolve. Form-mode declarations carry no page and produce no href.
 */
export function protocolUiFromManifest(
	ownerPluginId: string,
	ui: ProtocolUiManifest | undefined,
	protocolName: string,
): ProtocolUiDefinition | undefined {
	if (!ui) return undefined
	const mode = ui.mode ?? "iframe"
	if (mode === "form") {
		return { title: ui.title ?? protocolName, mode, fields: ui.fields }
	}
	const entryPath = ui.entry!.split("/").map((segment) => encodeURIComponent(segment)).join("/")
	return {
		title: ui.title ?? protocolName,
		mode,
		href: `/api/admin/plugins/${encodeURIComponent(ownerPluginId)}/assets/${entryPath}`,
		...(ui.height !== undefined ? { height: ui.height } : {}),
		...(ui.width !== undefined ? { width: ui.width } : {}),
	}
}

function definition(
	key: string,
	name: string,
	protocol: WireProtocol,
	plugin: ProtocolPlugin,
	baseUrlPlaceholder: string,
): ProtocolDefinition {
	return {
		key,
		id: plugin.id,
		name,
		protocol,
		baseUrlLabel: "Base URL",
		baseUrlPlaceholder,
		operations: plugin.operations,
		plugin,
	}
}

/** Registry for protocol adapters and their form metadata. */
export class ProtocolRegistry {
	#definitions = new Map<string, ProtocolDefinition>()

	register(registration: ProtocolRegistration): void {
		const plugin = "plugin" in registration ? registration.plugin : registration
		const definition = "plugin" in registration ? registration : {
			key: registration.key ?? registration.id,
			id: registration.id,
			name: registration.name ?? registration.id,
			protocol: registration.protocol,
			baseUrlLabel: registration.baseUrlLabel,
			baseUrlPlaceholder: registration.baseUrlPlaceholder,
			ui: registration.ui,
			operations: registration.operations,
			plugin,
			compatKey: registration.compatKey,
			ownerPluginId: registration.ownerPluginId,
		}
		const key = String(definition.key ?? "").trim()
		if (!key) throw new TypeError("protocol key is required")
		const compatKey = definition.compatKey ?? key
		if (compatKey !== "openai" && compatKey !== "anthropic") {
			throw new TypeError(`protocol compatKey must be openai or anthropic: ${compatKey}`)
		}
		if (this.#definitions.has(key)) throw new TypeError(`duplicate protocol key: ${key}`)
		this.#definitions.set(key, {
			...definition,
			key,
			compatKey,
		})
	}

	remove(key: string): void {
		this.#definitions.delete(key)
	}

	get(key: string): ProtocolDefinition | undefined {
		return this.#definitions.get(key)
	}

	list(): ProtocolDefinition[] {
		return [...this.#definitions.values()].sort((a, b) => a.key.localeCompare(b.key))
	}

	parseEndpoint(path: string, headers?: Headers) {
		// Anthropic's models endpoint is disambiguated by a header. Keep the
		// built-in precedence while allowing later protocol adapters to participate.
		for (
			const definition of this.list().sort((a, b) => {
				const ap = a.protocol === "anthropic" ? 0 : 1
				const bp = b.protocol === "anthropic" ? 0 : 1
				const ab = a.id.startsWith("builtin-protocol-") ? 0 : 1
				const bb = b.id.startsWith("builtin-protocol-") ? 0 : 1
				return ap - bp || ab - bb || a.key.localeCompare(b.key)
			})
		) {
			const endpoint = definition.plugin.parseEndpoint(path, headers)
			if (endpoint) return endpoint
		}
		return null
	}
}

export const protocolRegistry = new ProtocolRegistry()
protocolRegistry.register(
	definition("openai", "OpenAI", "openai", openAIProtocol, "https://api.openai.com"),
)
protocolRegistry.register(
	definition(
		"anthropic",
		"Anthropic",
		"anthropic",
		anthropicProtocol,
		"https://api.anthropic.com",
	),
)

export function registerProtocol(registration: ProtocolRegistration): void {
	protocolRegistry.register(registration)
}

export function unregisterProtocol(key: string): void {
	if (key === "openai" || key === "anthropic") {
		throw new Error("cannot unregister built-in protocol")
	}
	protocolRegistry.remove(key)
}

export function getProtocolDefinition(key: string): ProtocolDefinition | undefined {
	return protocolRegistry.get(key)
}

export function getProtocolDefinitionByOwner(
	ownerPluginId: string,
): ProtocolDefinition | undefined {
	return protocolRegistry.list().find((definition) => definition.ownerPluginId === ownerPluginId)
}

export function listProtocolDefinitions(): ProtocolDefinition[] {
	return protocolRegistry.list()
}
