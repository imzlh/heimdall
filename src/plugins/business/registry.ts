import {
	type BusinessCapability,
	type BusinessCapabilityContext,
	BusinessCapabilityRegistry,
} from "../api/index.ts"

/** Process-wide registry for Phase 8 business capabilities. */
const registry = new BusinessCapabilityRegistry()

export function registerBusinessCapability(capability: BusinessCapability): void {
	registry.register(capability)
}

/** Remove a capability, primarily for atomic plugin unload and test isolation. */
export function unregisterBusinessCapability(id: string): boolean {
	return registry.unregister(id)
}

export function getBusinessCapability<TInput = unknown, TOutput = unknown>(
	id: string,
): BusinessCapability<TInput, TOutput> | undefined {
	return registry.get<TInput, TOutput>(id)
}

export function listBusinessCapabilities(
	role?: BusinessCapability["role"],
): BusinessCapability[] {
	return registry.list(role)
}

/**
 * Invoke an optional Phase 8 capability while keeping cancellation and deadline
 * ownership in the core. Active business paths use the fallback until a plugin
 * with the requested id is registered.
 */
export async function invokeBusinessCapability<TInput, TOutput>(
	id: string,
	input: TInput,
	context: BusinessCapabilityContext,
	fallback: (
		input: TInput,
		context: BusinessCapabilityContext,
	) => Promise<TOutput> | TOutput,
): Promise<TOutput> {
	if (context.signal?.aborted) {
		throw context.signal.reason ?? new DOMException("Aborted", "AbortError")
	}
	if (!Number.isFinite(context.deadline) || context.deadline <= Date.now()) {
		throw new DOMException("Business capability deadline exceeded", "TimeoutError")
	}
	const capability = getBusinessCapability<TInput, TOutput>(id)
	return capability ? await capability.invoke(input, context) : await fallback(input, context)
}
