import type { ProtocolPlugin } from "./types.ts"

export const anthropicProtocol: ProtocolPlugin = {
	id: "builtin-protocol-anthropic",
	protocol: "anthropic",
	operations: [
		{ id: "anthropic.messages", protocol: "anthropic", modelListing: false },
		{ id: "anthropic.models", protocol: "anthropic", modelListing: true },
	],
	parseEndpoint(path, headers) {
		if (/messages\/?(\?|$)/.test(path)) return "anthropic.messages"
		if (/models(\/.*)?(\?|$)/.test(path) && headers?.has("anthropic-version")) {
			return "anthropic.models"
		}
		return null
	},
}
