import type { PluginInvocationLimits } from "../api/index.ts"
import { PluginCapacityTracker } from "./capacity.ts"

export interface PluginInvokeOptions {
	signal?: AbortSignal
	timeoutMs?: number
}

export class PluginHost {
	readonly #capacity: PluginCapacityTracker

	constructor(limits: Pick<PluginInvocationLimits, "maxActive" | "maxActivePerInstance">) {
		this.#capacity = new PluginCapacityTracker(limits.maxActive, limits.maxActivePerInstance)
	}

	async invoke<T>(
		instanceKey: string,
		defaultTimeoutMs: number,
		operation: (signal: AbortSignal) => Promise<T> | T,
		options: PluginInvokeOptions = {},
	): Promise<T> {
		const timeoutMs = options.timeoutMs ?? defaultTimeoutMs
		if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
			throw new RangeError("plugin invocation timeout must be positive")
		}
		const controller = new AbortController()
		const relay = () =>
			controller.abort(options.signal?.reason ?? new DOMException("Aborted", "AbortError"))
		if (options.signal?.aborted) relay()
		else options.signal?.addEventListener("abort", relay, { once: true })
		if (controller.signal.aborted) {
			options.signal?.removeEventListener("abort", relay)
			throw controller.signal.reason
		}
		let rejectAbort!: (reason: unknown) => void
		const onAbort = () => rejectAbort(controller.signal.reason)
		const aborted = new Promise<never>((_, reject) => {
			rejectAbort = reject
			controller.signal.addEventListener("abort", onAbort, { once: true })
		})
		const timer = setTimeout(() => {
			controller.abort(new Error(`plugin invocation timed out after ${timeoutMs}ms`))
		}, timeoutMs)
		try {
			const raw = this.#capacity.track(instanceKey, () => operation(controller.signal))
			return await Promise.race([raw, aborted])
		} finally {
			clearTimeout(timer)
			options.signal?.removeEventListener("abort", relay)
			controller.signal.removeEventListener("abort", onAbort)
		}
	}
}
