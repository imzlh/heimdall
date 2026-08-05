import type { EndpointKind } from "../../types/protocol.ts"
import type { AntRequest, AntResponse, OAIChatRequest, OAIChatResponse } from "./types.ts"
import { anthropicRequestToOpenAI, anthropicResponseToOpenAI } from "./to-openai.ts"
import { openAIRequestToAnthropic, openAIResponseToAnthropic } from "./to-anthropic.ts"
import { responsesResponseToChat } from "./responses.ts"

export * from "./types.ts"
export { anthropicRequestToOpenAI, anthropicResponseToOpenAI } from "./to-openai.ts"
export { openAIRequestToAnthropic, openAIResponseToAnthropic } from "./to-anthropic.ts"
export { getStreamConverter, type StreamConverter } from "./stream.ts"
export * from "./responses.ts"

/**
 * A non-streaming converter pair for one `inbound -> upstream` route. The proxy
 * applies `convertRequest` to the client body before forwarding, and
 * `convertResponse` to the upstream body before returning it to the client.
 * Streaming conversion is handled separately (see streaming/ — added with the
 * SSE layer).
 */
export interface RouteConverter {
	convertRequest(body: unknown): unknown
	convertResponse(body: unknown): unknown
}

/**
 * Resolve the converter for an inbound endpoint served by a (possibly
 * different) upstream endpoint. Returns null for identity routes (no
 * conversion) and for unsupported pairs (caller should not have routed there).
 */
export function getConverter(
	inbound: EndpointKind,
	target: EndpointKind,
): RouteConverter | null {
	if (inbound === target) return null

	if (inbound === "anthropic.messages" && target === "openai.chat") {
		return {
			convertRequest: (b) => anthropicRequestToOpenAI(b as AntRequest),
			convertResponse: (b) => openAIResponseToAnthropic(b as OAIChatResponse),
		}
	}

	if (inbound === "openai.chat" && target === "anthropic.messages") {
		return {
			convertRequest: (b) => openAIRequestToAnthropic(b as OAIChatRequest),
			convertResponse: (b) => anthropicResponseToOpenAI(b as AntResponse),
		}
	}

	if (inbound === "openai.chat" && target === "openai.responses") {
		return {
			convertRequest: (b) => b,
			convertResponse: (b) => responsesResponseToChat(b as Record<string, unknown>),
		}
	}

	return null
}
