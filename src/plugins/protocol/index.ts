import type { EndpointKind } from "../../../src/types/protocol.ts"
import { protocolRegistry } from "./registry.ts"

export { anthropicProtocol } from "./anthropic.ts"
export { openAIProtocol } from "./openai.ts"
export type {
	OperationDescriptor,
	ProtocolManifest,
	ProtocolPlugin,
	ProtocolUiManifest,
} from "./types.ts"
export {
	getProtocolDefinition,
	getProtocolDefinitionByOwner,
	listProtocolDefinitions,
	protocolRegistrationFromManifest,
	protocolRegistry,
	protocolUiFromManifest,
	registerProtocol,
	unregisterProtocol,
} from "./registry.ts"
export type {
	ProtocolDefinition,
	ProtocolRegistration,
	ProtocolRegistry,
	ProtocolUiDefinition,
} from "./registry.ts"

/**
 * Compatibility parser preserving the legacy precedence and catalog behavior.
 * Explicit OpenAI operation paths are resolved before the protocol-ambiguous
 * model catalog, while Anthropic clients retain their header discriminator.
 */
export function parseProtocolEndpoint(path: string, headers?: Headers): EndpointKind | null {
	return protocolRegistry.parseEndpoint(path, headers)
}
