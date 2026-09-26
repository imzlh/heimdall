import { runAttempt } from "../../../src/proxy/attempt.ts"
import {
	effectiveEndpoints,
	effectiveModels,
	explainRoute,
	isServable,
} from "../../../src/core/compat.ts"
import type { EndpointKind, WireProtocol } from "../../../src/types/protocol.ts"
import type { SourceCapabilitySnapshot, SourceRouteResolver } from "./capability.ts"
import type { SourceExecutor } from "./types.ts"

const ENDPOINT_OPERATIONS: ReadonlyArray<[
	keyof import("../../../src/types/capability.ts").EndpointSupport,
	EndpointKind,
]> = [
	["chat", "openai.chat"],
	["completions", "openai.completions"],
	["responses", "openai.responses"],
	["embeddings", "openai.embeddings"],
	["images", "openai.images"],
	["messages", "anthropic.messages"],
]

/**
 * Capability adapter for the kernel's built-in HTTP sources. Only consulted
 * for channels no source plugin claimed (see routing.ts), so it needs no
 * knowledge of any plugin.
 */
export const legacyHttpSourceResolver: SourceRouteResolver = {
	id: "legacy-http-compatible",
	describe(channel, capabilities) {
		const snapshots: SourceCapabilitySnapshot[] = []
		for (const protocol of ["openai", "anthropic"] as const satisfies readonly WireProtocol[]) {
			const compat = channel.compat[protocol]
			if (!isServable(compat)) continue
			const endpoints = effectiveEndpoints(protocol, compat, capabilities?.[protocol])
			const operations = ENDPOINT_OPERATIONS
				.filter(([key, operation]) =>
					endpoints[key] && operation.startsWith(`${protocol}.`)
				)
				.map(([, operation]) => ({ operation, streaming: true, retryable: true }))
			snapshots.push({
				source: channel.bindings?.source ?? {
					pluginId: `http-${protocol}-compatible`,
					role: "source",
					config: {},
				},
				operations,
				models: effectiveModels(channel, protocol, capabilities),
			})
		}
		return snapshots
	},
	resolve(channel, operation, model, capabilities, preferredProtocol) {
		const route = explainRoute(
			channel,
			operation,
			model,
			capabilities,
			preferredProtocol,
		).route
		return route
			? {
				...route,
				source: channel.bindings?.source ?? {
					pluginId: `http-${route.upstreamProtocol}-compatible`,
					role: "source",
					config: {},
				},
				operation,
			}
			: null
	},
}

/**
 * Compatibility executor around the existing HTTP attempt implementation.
 * Retry, billing, health, stats, cancellation, cleanup, and failover ownership
 * remain unchanged while source selection is introduced incrementally.
 */
export const legacyHttpSourceExecutor: SourceExecutor = {
	id: "legacy-http-compatible",
	execute({ inbound, route, signal, middleware }) {
		return runAttempt(inbound, route, { signal, middleware })
	},
}
