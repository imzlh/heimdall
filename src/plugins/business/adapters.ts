import type { BusinessCapability, BusinessCapabilityContext } from "../api/index.ts"
import type { PluginRole } from "../api/index.ts"

/** Phase 8 roles that are allowed to participate in active business paths. */
export type BusinessPluginRole = Exclude<
	PluginRole,
	"protocol" | "source" | "middleware" | "discovery" | "health" | "account"
>

/**
 * Adapt an existing business implementation to the stable plugin capability
 * contract without transferring lifecycle, cancellation, retry, billing,
 * health, statistics, or streaming ownership away from the core.
 */
export function businessCapability<TInput, TOutput>(options: {
	id: string
	role: BusinessPluginRole
	/** Operator-facing name shown in the admin console. */
	title?: string
	description?: string
	/** Declares a per-channel console button wired to this capability. */
	channelAction?: import("../api/index.ts").CapabilityChannelAction
	run: (input: TInput, context: BusinessCapabilityContext) => Promise<TOutput> | TOutput
}): BusinessCapability<TInput, TOutput> {
	if (!options.id.trim()) throw new TypeError("business capability id is required")
	return {
		id: options.id,
		role: options.role,
		...(options.title === undefined ? {} : { title: options.title }),
		...(options.description === undefined ? {} : { description: options.description }),
		...(options.channelAction === undefined ? {} : { channelAction: options.channelAction }),
		invoke: async (input, context) => {
			if (context.signal?.aborted) {
				throw context.signal.reason ?? new DOMException("Aborted", "AbortError")
			}
			if (!Number.isFinite(context.deadline) || context.deadline <= Date.now()) {
				throw new DOMException("Business capability deadline exceeded", "TimeoutError")
			}
			return await options.run(input, context)
		},
	}
}
