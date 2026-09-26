import type { PluginBinding } from "../api/index.ts"
import type { EndpointKind } from "../../../src/types/protocol.ts"
import type { WireProtocol } from "../../../src/types/protocol.ts"
import type { Channel, ResolvedRoute } from "../../../src/types/channel.ts"
import type { ChannelCapabilities } from "../../../src/types/capability.ts"

export interface SourceOperationCapability {
	operation: EndpointKind
	streaming?: boolean
	retryable?: boolean
}

export interface SourceCapabilitySnapshot {
	source: PluginBinding
	operations: readonly SourceOperationCapability[]
	models?: readonly string[]
}

export interface SourceRouteResolver {
	id: string
	describe(channel: Channel, capabilities?: ChannelCapabilities): SourceCapabilitySnapshot[]
	resolve(
		channel: Channel,
		operation: EndpointKind,
		model: string,
		capabilities?: ChannelCapabilities,
		preferredProtocol?: WireProtocol,
	): ResolvedRoute | null
}
