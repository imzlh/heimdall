import type { PluginBinding } from "../api/index.ts"
import type { PluginInvokeOptions } from "./host.ts"
import { PluginHost } from "./host.ts"
import type { PluginRegistry } from "./registry.ts"

export class PluginRuntime<T> {
	readonly #instances = new Map<string, T>()

	constructor(
		readonly registry: PluginRegistry<T>,
		readonly host = new PluginHost({ maxActive: 64, maxActivePerInstance: 2 }),
	) {}

	instance(binding: PluginBinding, scope: string): T {
		const registration = this.registry.get(binding.pluginId)
		if (!registration) throw new TypeError(`unknown plugin: ${binding.pluginId}`)
		const key = `${binding.pluginId}\0${scope}`
		let instance = this.#instances.get(key)
		if (!instance) {
			instance = registration.create()
			this.#instances.set(key, instance)
		}
		return instance
	}

	async evict(pluginId: string): Promise<void> {
		const registration = this.registry.get(pluginId)
		const pending: Promise<void>[] = []
		const prefix = `${pluginId}\0`
		for (const [key, instance] of this.#instances) {
			if (!key.startsWith(prefix)) continue
			this.#instances.delete(key)
			if (registration?.dispose) {
				pending.push(Promise.resolve(registration.dispose(instance)))
			}
		}
		await Promise.all(pending)
	}

	async dispose(): Promise<void> {
		const pluginIds = new Set<string>()
		for (const key of this.#instances.keys()) {
			pluginIds.add(key.slice(0, key.indexOf("\0")))
		}
		await Promise.all([...pluginIds].map((pluginId) => this.evict(pluginId)))
	}

	invoke<R>(
		binding: PluginBinding,
		scope: string,
		defaultTimeoutMs: number,
		operation: (instance: T, signal: AbortSignal) => Promise<R> | R,
		options?: PluginInvokeOptions,
	): Promise<R> {
		const instance = this.instance(binding, scope)
		return this.host.invoke(
			`${binding.pluginId}\0${scope}`,
			defaultTimeoutMs,
			(signal) => operation(instance, signal),
			options,
		)
	}
}
