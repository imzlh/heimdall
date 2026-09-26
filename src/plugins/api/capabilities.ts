import type { PluginRole } from "./roles.ts"
import { PluginHost } from "../runtime/host.ts"

/** Context retained by the core for every business-capability invocation. */
export interface BusinessCapabilityContext {
	signal?: AbortSignal
	deadline: number
}

/** Browser module contributed to the authenticated admin console. */
export interface AdminUiExtension {
	id: string
	href: string
	title?: string
	order?: number
}

/**
 * Per-channel button the admin console renders for this capability. Activating
 * it invokes the capability with that channel's id; the capability owns the
 * business behavior and its result presentation.
 */
export interface CapabilityChannelAction {
	/** Button label; also used as the confirmation headline. */
	/** Optional at the type level so untrusted manifest data can be validated at runtime. */
	title?: string
	/** Lucide icon name rendered inside the button. Defaults to "zap". */
	icon?: string
	/** Renders the button with the destructive accent. */
	danger?: boolean
	/**
	 * When set, the console asks for confirmation with this text before
	 * dispatching. Channel actions may be irreversible on the provider side.
	 */
	confirm?: string
}

/** Generic role-bound capability used to migrate Phase 8 business paths incrementally. */
export interface BusinessCapability<TInput = unknown, TOutput = unknown> {
	id: string
	role: Exclude<
		PluginRole,
		"protocol" | "source" | "middleware" | "discovery" | "health" | "account"
	>
	/** Operator-facing name shown in the console instead of the raw id. */
	title?: string
	description?: string
	/** Declares a per-channel console button wired to this capability. */
	channelAction?: CapabilityChannelAction
	invoke(input: TInput, context: BusinessCapabilityContext): Promise<TOutput>
}

/** Bounded presentation metadata checks shared by every registration path. */
export function validateCapabilityPresentation(capability: BusinessCapability): string[] {
	const errors: string[] = []
	const text = (label: string, value: unknown, max: number): string | undefined => {
		if (value === undefined) return undefined
		if (typeof value !== "string" || !value.trim()) {
			errors.push(`${label} must be a non-empty string`)
			return undefined
		}
		const trimmed = value.trim()
		if (trimmed.length > max) {
			errors.push(`${label} exceeds ${max} characters`)
			return undefined
		}
		return trimmed
	}
	text("capability title", capability.title, 128)
	text("capability description", capability.description, 256)
	const action = capability.channelAction
	if (action !== undefined) {
		if (!action || typeof action !== "object" || Array.isArray(action)) {
			errors.push("capability channel action must be an object")
		} else {
			if (action.title === undefined) errors.push("channel action title is required")
			else text("channel action title", action.title, 64)
			if (
				action.icon !== undefined &&
				(typeof action.icon !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(action.icon))
			) {
				errors.push("channel action icon is invalid")
			}
			if (action.danger !== undefined && typeof action.danger !== "boolean") {
				errors.push("channel action danger flag must be a boolean")
			}
			text("channel action confirm text", action.confirm, 200)
		}
	}
	return errors
}

/** Registry keeps selection outside active business paths while preserving core-owned semantics. */
const MAX_ACTIVE_BUSINESS_CAPABILITIES = 64
const MAX_ACTIVE_BUSINESS_CAPABILITY_PER_ID = 2

export class BusinessCapabilityRegistry {
	readonly #capabilities = new Map<string, BusinessCapability>()
	/**
	 * Business capabilities are called from several core surfaces, including a
	 * few legacy paths that invoke the capability object directly. Keep the hard
	 * deadline and capacity boundary at registration so none of those callers can
	 * accidentally turn the context deadline into an advisory hint.
	 */
	readonly #host = new PluginHost({
		maxActive: MAX_ACTIVE_BUSINESS_CAPABILITIES,
		maxActivePerInstance: MAX_ACTIVE_BUSINESS_CAPABILITY_PER_ID,
	})

	#bounded(capability: BusinessCapability): BusinessCapability {
		const invoke = capability.invoke
		// Operator-interactive roles are only ever reached through an
		// admin-authenticated request the operator triggered by hand (a login
		// dialog, a console button). They are not the automated, self-driving
		// data-plane load the concurrency cap exists to bound, and capping them
		// means a single slow call — e.g. a token refresh stalling on a dead
		// upstream — can lock the operator out of the very screen they use to fix
		// it. They keep the hard deadline and abort wiring; they skip the cap.
		const uncapped = capability.role === "authentication" || capability.role === "ui"
		return {
			...capability,
			invoke: async (input, context) => {
				if (context.signal?.aborted) {
					throw context.signal.reason ?? new DOMException("Aborted", "AbortError")
				}
				const timeoutMs = context.deadline - Date.now()
				if (!Number.isFinite(context.deadline) || timeoutMs <= 0) {
					throw new DOMException("Business capability deadline exceeded", "TimeoutError")
				}
				if (uncapped) {
					return await invoke.call(capability, input, context)
				}
				return await this.#host.invoke(
					`business-capability\0${capability.id}`,
					timeoutMs,
					(signal) => invoke.call(capability, input, { ...context, signal }),
					{ signal: context.signal, timeoutMs },
				)
			},
		}
	}

	register(capability: BusinessCapability): void {
		if (this.#capabilities.has(capability.id)) {
			throw new TypeError(`duplicate business capability id: ${capability.id}`)
		}
		const presentationErrors = validateCapabilityPresentation(capability)
		if (presentationErrors.length > 0) {
			throw new TypeError(presentationErrors.join("; "))
		}
		this.#capabilities.set(capability.id, this.#bounded(capability))
	}

	get<TInput = unknown, TOutput = unknown>(
		id: string,
	): BusinessCapability<TInput, TOutput> | undefined {
		return this.#capabilities.get(id) as BusinessCapability<TInput, TOutput> | undefined
	}

	unregister(id: string): boolean {
		return this.#capabilities.delete(id)
	}

	list(role?: BusinessCapability["role"]): BusinessCapability[] {
		const capabilities = [...this.#capabilities.values()]
		return role ? capabilities.filter((capability) => capability.role === role) : capabilities
	}
}
