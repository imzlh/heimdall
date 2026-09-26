import type { EndpointKind } from "../../../src/types/protocol.ts"
import type { ProtocolPlugin } from "./types.ts"

const ROUTES: ReadonlyArray<[RegExp, EndpointKind]> = [
	[/chat\/completions\/?(\?|$)/, "openai.chat"],
	[/completions\/?(\?|$)/, "openai.completions"],
	[/responses\/?(\?|$)/, "openai.responses"],
	[/embeddings\/?(\?|$)/, "openai.embeddings"],
	[/images\/edits\/?(\?|$)/, "openai.images"],
	[/images\/generations\/?(\?|$)/, "openai.images"],
]

export const openAIProtocol: ProtocolPlugin = {
	id: "builtin-protocol-openai",
	protocol: "openai",
	operations: [
		{ id: "openai.chat", protocol: "openai", modelListing: false },
		{ id: "openai.completions", protocol: "openai", modelListing: false },
		{ id: "openai.responses", protocol: "openai", modelListing: false },
		{ id: "openai.embeddings", protocol: "openai", modelListing: false },
		{ id: "openai.images", protocol: "openai", modelListing: false },
		{ id: "openai.models", protocol: "openai", modelListing: true },
	],
	parseEndpoint(path) {
		for (const [pattern, endpoint] of ROUTES) {
			if (pattern.test(path)) return endpoint
		}
		return /models(\/.*)?(\?|$)/.test(path) ? "openai.models" : null
	},
}
