export class PluginCapacityError extends Error {
	constructor() {
		super("plugin hook capacity exhausted")
		this.name = "PluginCapacityError"
	}
}

export class PluginCapacityTracker {
	readonly #active = new Set<Promise<unknown>>()
	readonly #byInstance = new Map<string, Set<Promise<unknown>>>()

	constructor(readonly maxActive = 64, readonly maxActivePerInstance = 2) {
		for (
			const [name, value] of [["maxActive", maxActive], [
				"maxActivePerInstance",
				maxActivePerInstance,
			]] as const
		) {
			if (!Number.isSafeInteger(value) || value <= 0) {
				throw new RangeError(`${name} must be a positive integer`)
			}
		}
	}

	track<T>(instanceKey: string, invoke: () => Promise<T> | T): Promise<T> {
		let instance = this.#byInstance.get(instanceKey)
		if (
			this.#active.size >= this.maxActive ||
			(instance?.size ?? 0) >= this.maxActivePerInstance
		) {
			throw new PluginCapacityError()
		}
		if (!instance) {
			instance = new Set()
			this.#byInstance.set(instanceKey, instance)
		}
		const raw = Promise.resolve().then(invoke)
		this.#active.add(raw)
		instance.add(raw)
		const release = () => {
			this.#active.delete(raw)
			instance!.delete(raw)
			if (instance!.size === 0) this.#byInstance.delete(instanceKey)
		}
		void raw.then(release, release)
		return raw
	}
}
