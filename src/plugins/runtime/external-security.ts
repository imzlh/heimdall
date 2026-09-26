import type { PluginPermissions } from "../api/index.ts"

export class PluginPermissionError extends Error {
	constructor(message: string) {
		super(message)
		this.name = "PluginPermissionError"
	}
}

export class CredentialBroker {
	readonly #credentials: ReadonlyMap<string, string>

	constructor(credentials: Readonly<Record<string, string>>) {
		this.#credentials = new Map(Object.entries(credentials))
	}

	resolve(name: string, permissions: PluginPermissions | undefined): string {
		if (!(permissions?.credentials ?? []).includes(name)) {
			throw new PluginPermissionError(`credential permission denied: ${name}`)
		}
		const value = this.#credentials.get(name)
		if (value === undefined) {
			throw new PluginPermissionError(`credential is unavailable: ${name}`)
		}
		return value
	}
}

export function assertNetworkPermission(
	target: URL,
	permissions: PluginPermissions | undefined,
): void {
	if (target.protocol !== "http:" && target.protocol !== "https:") {
		throw new PluginPermissionError(`network protocol denied: ${target.protocol}`)
	}
	if (!(permissions?.network ?? []).includes(target.origin)) {
		throw new PluginPermissionError(`network origin denied: ${target.origin}`)
	}
}
