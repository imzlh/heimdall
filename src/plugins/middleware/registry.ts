import type { Channel } from "../../../src/types/channel.ts"
import type { PluginBinding } from "../api/binding.ts"
import type {
	AttemptMiddleware,
	MiddlewareContribution,
	MiddlewareFactoryContext,
} from "./types.ts"

const MAX_MIDDLEWARE_PER_CHANNEL = 32

/** Error raised when a channel's declared middleware cannot be materialized. */
export class MiddlewareBindingError extends Error {
	constructor(readonly pluginId: string, message: string, options?: ErrorOptions) {
		super(`middleware ${pluginId}: ${message}`, options)
		this.name = "MiddlewareBindingError"
	}
}

const contributions = new Map<string, MiddlewareContribution>()

function validateContribution(contribution: MiddlewareContribution): void {
	if (
		!contribution || typeof contribution !== "object" ||
		typeof contribution.create !== "function"
	) {
		throw new TypeError("middleware contribution must provide a create function")
	}
}

/** Register the data-plane contribution owned by an in-process plugin. */
export function registerMiddlewareContribution(
	pluginId: string,
	contribution: MiddlewareContribution,
): void {
	if (!pluginId.trim()) throw new TypeError("middleware plugin id is required")
	validateContribution(contribution)
	if (contributions.has(pluginId)) {
		throw new TypeError(`duplicate middleware plugin id: ${pluginId}`)
	}
	contributions.set(pluginId, contribution)
}

/** Remove a contribution during plugin disable, upgrade, or uninstall. */
export function unregisterMiddlewareContribution(pluginId: string): void {
	contributions.delete(pluginId)
}

export function getMiddlewareContribution(pluginId: string): MiddlewareContribution | undefined {
	return contributions.get(pluginId)
}

export interface ChannelMiddlewareResolution {
	middleware: AttemptMiddleware[]
	/** Explicit bindings whose package is not currently loaded. */
	missing: string[]
}

function bindingOrder(binding: PluginBinding, index: number): [number, number] {
	const order = binding.order === undefined ? 0 : binding.order
	return [Number.isFinite(order) ? order : 0, index]
}

function asMiddlewareList(
	pluginId: string,
	value: AttemptMiddleware | readonly AttemptMiddleware[],
): AttemptMiddleware[] {
	const list = Array.isArray(value) ? [...value] : [value]
	for (const middleware of list) {
		if (
			!middleware || typeof middleware !== "object" || typeof middleware.id !== "string" ||
			!middleware.id.trim()
		) {
			throw new MiddlewareBindingError(pluginId, "factory returned an invalid middleware")
		}
		for (
			const key of [
				"beforeAttempt",
				"transformRequest",
				"signRequest",
				"afterHeaders",
				"transformBody",
				"afterResult",
				"onError",
			] as const
		) {
			if (middleware[key] !== undefined && typeof middleware[key] !== "function") {
				throw new MiddlewareBindingError(pluginId, `${key} hook is not callable`)
			}
		}
	}
	return list
}

/**
 * Materialize the middleware selected by a channel. The result is intentionally
 * request-scoped: plugin state cannot leak between concurrent requests, and a
 * binding's config is always the config used to build its hooks.
 */
export function resolveChannelMiddleware(
	channel: Channel,
	options: { signal?: AbortSignal } = {},
): ChannelMiddlewareResolution {
	const bindings = (channel.bindings?.middleware ?? [])
		.map((binding, index) => ({ binding, index }))
		.filter(({ binding }) => binding.enabled !== false)
		.sort((left, right) => {
			const [lo, li] = bindingOrder(left.binding, left.index)
			const [ro, ri] = bindingOrder(right.binding, right.index)
			return lo - ro || li - ri
		})
	const missing: string[] = []
	const middleware: AttemptMiddleware[] = []
	const ids = new Set<string>()
	for (const { binding } of bindings) {
		const pluginId = typeof binding.pluginId === "string" ? binding.pluginId.trim() : ""
		if (!pluginId) throw new MiddlewareBindingError("<unknown>", "binding has no plugin id")
		if (binding.role !== undefined && binding.role !== "middleware") {
			throw new MiddlewareBindingError(pluginId, "binding role is not middleware")
		}
		const contribution = contributions.get(pluginId)
		if (!contribution) {
			missing.push(pluginId)
			continue
		}
		let created: AttemptMiddleware | readonly AttemptMiddleware[]
		try {
			const context: MiddlewareFactoryContext = { channel, binding, signal: options.signal }
			created = contribution.create(context)
		} catch (cause) {
			if (cause instanceof MiddlewareBindingError) throw cause
			throw new MiddlewareBindingError(pluginId, "factory failed", { cause })
		}
		for (const hook of asMiddlewareList(pluginId, created)) {
			if (ids.has(hook.id)) {
				throw new MiddlewareBindingError(pluginId, `duplicate middleware id: ${hook.id}`)
			}
			ids.add(hook.id)
			middleware.push(hook)
			if (middleware.length > MAX_MIDDLEWARE_PER_CHANNEL) {
				throw new MiddlewareBindingError(pluginId, "channel middleware limit exceeded")
			}
		}
	}
	return { middleware, missing }
}

export function middlewareContributionCount(): number {
	return contributions.size
}
