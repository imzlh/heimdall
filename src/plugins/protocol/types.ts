import type { EndpointKind, WireProtocol } from "../../../src/types/protocol.ts"

/** Normalized operation identity introduced by the Phase 2 compatibility slice. */
export interface OperationDescriptor {
	id: EndpointKind
	protocol: WireProtocol
	modelListing: boolean
}

/** Plugin-shipped channel form page for one protocol, served from its assets. */
export interface ProtocolUiManifest {
	/**
	 * HTML entry path relative to the plugin package, declared in
	 * permissions.assets. Required for iframe mode and forbidden for form mode.
	 */
	entry?: string
	/** Tab label override; defaults to the protocol name. */
	title?: string
	/**
	 * How the dashboard renders this protocol's tab.
	 *
	 * - "iframe" (default): embeds the plugin's HTML page and talks to it over
	 *   the postMessage bridge.
	 * - "form": the dashboard renders its own Base URL row plus the plugin
	 *   config fields named in `fields`, so the tab matches the dashboard's
	 *   native styling without the plugin shipping any HTML.
	 */
	mode?: "iframe" | "form"
	/** iframe mode: initial frame height in px (the dashboard clamps it). */
	height?: number
	/** iframe mode: frame width in px; omitted spans the full form column. */
	width?: number
	/** form mode: plugin config field keys rendered on this tab, in order. */
	fields?: string[]
}

/** JSON-safe protocol metadata carried by a plugin manifest. */
export interface ProtocolManifest {
	key: string
	name: string
	protocol: WireProtocol
	compatKey?: "openai" | "anthropic"
	baseUrlLabel?: string
	baseUrlPlaceholder?: string
	/**
	 * Same-origin HTML page the dashboard embeds (iframe) in place of the preset
	 * Base URL form when the operator edits a channel using this protocol. The
	 * page talks to the dashboard over a postMessage bridge; it must be
	 * self-contained because the asset endpoint is behind admin auth.
	 */
	ui?: ProtocolUiManifest
	operations: readonly OperationDescriptor[]
}

/** Protocol parser contract. It continues to emit the legacy EndpointKind. */
export interface ProtocolPlugin {
	id: string
	protocol: WireProtocol
	operations: readonly OperationDescriptor[]
	parseEndpoint(path: string, headers?: Headers): EndpointKind | null
}
