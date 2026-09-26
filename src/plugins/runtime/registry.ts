import type { PluginManifest } from "../api/index.ts"
import type { BusinessCapability } from "../api/index.ts"
import { validateCapabilityPresentation } from "../api/index.ts"
import { registerBusinessCapability, unregisterBusinessCapability } from "../business/registry.ts"
import { validatePluginManifest } from "./validation.ts"
import type { ProtocolRegistration } from "../protocol/index.ts"
import {
	getProtocolDefinitionByOwner,
	protocolRegistrationFromManifest,
	protocolUiFromManifest,
	registerProtocol,
	unregisterProtocol,
} from "../protocol/index.ts"
import { registerSourceContribution, unregisterSourceContribution } from "../source/registry.ts"
import type { SourceContribution } from "../source/registry.ts"
import {
	registerMiddlewareContribution,
	unregisterMiddlewareContribution,
} from "../middleware/registry.ts"
import type { MiddlewareContribution } from "../middleware/types.ts"

export interface PluginRegistration<T> {
	manifest: PluginManifest
	create: () => T
	/** Optional protocol adapter declared by a manifest role=protocol plugin. */
	protocol?: ProtocolRegistration
	/**
	 * Data-plane source contribution declared by a manifest role=source plugin.
	 * In-process only: an isolated package cannot execute the channel data path.
	 */
	source?: SourceContribution
	/** Per-channel data-plane middleware. In-process only because it sees bodies. */
	middleware?: MiddlewareContribution
	/** Business capabilities contributed by this package (tools, operations, UI, etc.). */
	businessCapabilities?: readonly BusinessCapability[]
	dispose?: (instance: T) => void | Promise<void>
}

function registrationErrors<T>(registration: PluginRegistration<T>): string[] {
	const errors = validatePluginManifest(registration.manifest)
	const hasRole = registration.manifest.roles.includes("protocol")
	if (hasRole && !registration.protocol) {
		errors.push("protocol role requires a protocol registration")
	}
	if (!hasRole && registration.protocol) {
		errors.push("protocol registration requires the protocol role")
	}
	// One-directional by design: several packages operate *on* a channel's
	// source (health probes, model discovery) and declare the source role
	// without executing its data plane. Only the reverse rule holds — a data
	// plane contribution must come from a package that declares the role.
	const hasSourceRole = registration.manifest.roles.includes("source")
	if (!hasSourceRole && registration.source) {
		errors.push("source registration requires the source role")
	}
	if (registration.source && registration.manifest.trust !== "in-process") {
		errors.push("source registration requires an in-process plugin")
	}
	const hasMiddlewareRole = registration.manifest.roles.includes("middleware")
	if (hasMiddlewareRole && !registration.middleware) {
		errors.push("middleware role requires a middleware contribution")
	}
	if (!hasMiddlewareRole && registration.middleware) {
		errors.push("middleware contribution requires the middleware role")
	}
	if (registration.middleware && registration.manifest.trust !== "in-process") {
		errors.push("middleware contribution requires an in-process plugin")
	}
	const capabilities = registration.businessCapabilities ?? []
	const ids = new Set<string>()
	for (const capability of capabilities) {
		if (
			!capability || typeof capability !== "object" || typeof capability.id !== "string" ||
			typeof capability.invoke !== "function"
		) {
			errors.push("business capability is invalid")
			continue
		}
		if (ids.has(capability.id)) {
			errors.push(`duplicate business capability id: ${capability.id}`)
		}
		ids.add(capability.id)
		if (!registration.manifest.roles.includes(capability.role)) {
			errors.push(
				`business capability role ${capability.role} is not declared by plugin ${registration.manifest.id}`,
			)
		}
		errors.push(...validateCapabilityPresentation(capability))
	}
	return errors
}

/** Register all package-owned contributions with compensating cleanup. */
function registerContributions<T>(registration: PluginRegistration<T>): void {
	let protocolRegistered = false
	let sourceRegistered = false
	let middlewareRegistered = false
	const capabilities: BusinessCapability[] = []
	try {
		if (registration.protocol) {
			const manifestProtocol = registration.manifest.protocol!
			registerProtocol({
				...protocolRegistrationFromManifest(registration.protocol, manifestProtocol),
				ownerPluginId: registration.manifest.id,
				ui: protocolUiFromManifest(
					registration.manifest.id,
					manifestProtocol.ui,
					manifestProtocol.name,
				),
			})
			protocolRegistered = true
		}
		if (registration.source) {
			registerSourceContribution(registration.manifest.id, registration.source)
			sourceRegistered = true
		}
		if (registration.middleware) {
			registerMiddlewareContribution(registration.manifest.id, registration.middleware)
			middlewareRegistered = true
		}
		for (const capability of registration.businessCapabilities ?? []) {
			registerBusinessCapability(capability)
			capabilities.push(capability)
		}
	} catch (error) {
		for (const capability of capabilities) unregisterBusinessCapability(capability.id)
		if (sourceRegistered) unregisterSourceContribution(registration.manifest.id)
		if (middlewareRegistered) unregisterMiddlewareContribution(registration.manifest.id)
		if (protocolRegistered) {
			const protocol = getProtocolDefinitionByOwner(registration.manifest.id)
			if (protocol) unregisterProtocol(protocol.key)
		}
		throw error
	}
}

function unregisterContributions<T>(registration: PluginRegistration<T>): void {
	for (const capability of registration.businessCapabilities ?? []) {
		unregisterBusinessCapability(capability.id)
	}
	unregisterSourceContribution(registration.manifest.id)
	unregisterMiddlewareContribution(registration.manifest.id)
	const protocol = getProtocolDefinitionByOwner(registration.manifest.id)
	if (protocol) unregisterProtocol(protocol.key)
}

/**
 * Dispose the short-lived instance created for upgrade verification.
 *
 * Upgrade is intentionally synchronous for compatibility with the registry's
 * existing callers, while plugin disposers may be asynchronous (for example,
 * an isolated facade stopping a child process).  Invoke the disposer in both
 * success and failure paths; asynchronous cleanup is observed so a rejected
 * disposer cannot become an unhandled promise rejection.
 */
function disposeVerificationInstance<T>(registration: PluginRegistration<T>, instance: T): void {
	if (!registration.dispose) return
	const result = registration.dispose(instance)
	if (result && typeof (result as PromiseLike<void>).then === "function") {
		void Promise.resolve(result).catch(() => {})
	}
}

export class PluginRegistry<T> {
	readonly #registrations = new Map<string, PluginRegistration<T>>()
	readonly #previous = new Map<string, PluginRegistration<T>>()

	register(registration: PluginRegistration<T>): void {
		const errors = registrationErrors(registration)
		if (errors.length > 0) throw new TypeError(errors.join("; "))
		if (this.#registrations.has(registration.manifest.id)) {
			throw new TypeError(`duplicate plugin id: ${registration.manifest.id}`)
		}
		registerContributions(registration)
		this.#registrations.set(registration.manifest.id, registration)
	}

	remove(id: string): PluginRegistration<T> | undefined {
		const registration = this.#registrations.get(id)
		if (!registration) return undefined
		this.#registrations.delete(id)
		this.#previous.delete(id)
		unregisterContributions(registration)
		return registration
	}

	upgrade(registration: PluginRegistration<T>, verify: (instance: T) => void = () => {}): void {
		const errors = registrationErrors(registration)
		if (errors.length > 0) throw new TypeError(errors.join("; "))
		const current = this.#registrations.get(registration.manifest.id)
		if (!current) throw new TypeError(`plugin is not registered: ${registration.manifest.id}`)
		if (!registration.manifest.version?.trim()) {
			throw new TypeError("plugin upgrade must declare a version")
		}
		if (registration.manifest.version === current.manifest.version) {
			throw new TypeError(
				`plugin version is already installed: ${registration.manifest.version}`,
			)
		}
		const candidate = registration.create()
		let verified = false
		let verificationError: unknown
		try {
			verify(candidate)
			verified = true
		} catch (error) {
			verificationError = error
		}
		try {
			disposeVerificationInstance(registration, candidate)
		} catch (error) {
			// Preserve a failed readiness check as the primary error. If readiness
			// passed, a synchronous disposer failure still aborts the upgrade.
			if (verified) throw error
		}
		if (!verified) throw verificationError
		const old = current
		unregisterContributions(old)
		try {
			registerContributions(registration)
		} catch (error) {
			registerContributions(old)
			throw error
		}
		this.#previous.set(registration.manifest.id, current)
		this.#registrations.set(registration.manifest.id, registration)
	}

	rollback(id: string): void {
		const previous = this.#previous.get(id)
		if (!previous) throw new TypeError(`plugin has no rollback version: ${id}`)
		const current = this.#registrations.get(id)
		if (!current) throw new TypeError(`plugin is not registered: ${id}`)
		unregisterContributions(current)
		try {
			registerContributions(previous)
		} catch (error) {
			// Keep the active version and its contributions intact if restoring the
			// previous package encounters a conflicting capability or protocol.
			registerContributions(current)
			throw error
		}
		this.#registrations.set(id, previous)
		this.#previous.set(id, current)
	}

	get(id: string): PluginRegistration<T> | undefined {
		return this.#registrations.get(id)
	}

	list(): PluginRegistration<T>[] {
		return [...this.#registrations.values()]
	}
}
