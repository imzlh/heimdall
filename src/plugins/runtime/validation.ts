import { PLUGIN_API_VERSION, type PluginManifest } from "../api/index.ts"
import { isPluginRole } from "../api/roles.ts"
import { ENDPOINT_PROTOCOL } from "../../types/protocol.ts"

const PLUGIN_ID_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/
const CREDENTIAL_PATTERN = /^[A-Z][A-Z0-9_]{0,127}$/

function isSafeRelativePath(value: string): boolean {
	if (!value || value.includes("\\") || value.includes("\0")) return false
	if (value.startsWith("/") || value.startsWith("./")) return false
	const segments = value.split("/")
	return segments.every((segment) => segment.length > 0 && segment !== "." && segment !== "..")
}

export function validatePluginManifest(manifest: PluginManifest): string[] {
	const errors: string[] = []
	if (!manifest.id.trim()) errors.push("plugin id is required")
	else if (!PLUGIN_ID_PATTERN.test(manifest.id)) {
		errors.push("plugin id must be a lowercase filesystem-safe identifier")
	}
	if (!manifest.name.trim()) errors.push("plugin name is required")
	if (manifest.name.length > 128) errors.push("plugin name is too long")
	if (manifest.description !== undefined && manifest.description.length > 2_048) {
		errors.push("plugin description is too long")
	}
	if (
		manifest.version !== undefined &&
		(!manifest.version.trim() || manifest.version.length > 128)
	) {
		errors.push("plugin version is invalid")
	}
	if (manifest.apiVersion !== PLUGIN_API_VERSION) {
		errors.push(`unsupported plugin API version: ${manifest.apiVersion}`)
	}
	if (manifest.roles.length === 0) errors.push("plugin must declare at least one role")
	if (new Set(manifest.roles).size !== manifest.roles.length) {
		errors.push("plugin roles must be unique")
	}
	if (manifest.roles.some((role) => !isPluginRole(role))) errors.push("plugin role is invalid")
	if (manifest.roles.includes("protocol") && !manifest.protocol) {
		errors.push("protocol plugins must declare protocol metadata")
	}
	if (manifest.protocol) {
		if (typeof manifest.protocol.key !== "string" || !manifest.protocol.key.trim()) {
			errors.push("protocol key is required")
		}
		if (typeof manifest.protocol.name !== "string" || !manifest.protocol.name.trim()) {
			errors.push("protocol name is required")
		}
		if (!Array.isArray(manifest.protocol.operations) || !manifest.protocol.operations.length) {
			errors.push("protocol must declare at least one operation")
		} else {
			for (const operation of manifest.protocol.operations) {
				if (!operation || typeof operation !== "object") {
					errors.push("protocol operation is invalid")
					continue
				}
				const candidate = operation as {
					id?: unknown
					protocol?: unknown
					modelListing?: unknown
				}
				const expected = typeof candidate.id === "string"
					? ENDPOINT_PROTOCOL[candidate.id as keyof typeof ENDPOINT_PROTOCOL]
					: undefined
				if (
					!expected || candidate.protocol !== expected ||
					typeof candidate.modelListing !== "boolean"
				) {
					errors.push("protocol operation is invalid")
				}
			}
		}
		if (
			manifest.protocol.compatKey &&
			!["openai", "anthropic"].includes(manifest.protocol.compatKey)
		) {
			errors.push("protocol compatKey is invalid")
		}
		const protocolUi = manifest.protocol.ui
		if (protocolUi !== undefined) {
			if (
				typeof protocolUi !== "object" || protocolUi === null || Array.isArray(protocolUi)
			) {
				errors.push("protocol ui must be an object")
			} else {
				const ui = protocolUi as {
					entry?: unknown
					title?: unknown
					mode?: unknown
					height?: unknown
					width?: unknown
					fields?: unknown
				}
				if (ui.mode !== undefined && ui.mode !== "iframe" && ui.mode !== "form") {
					errors.push("protocol ui mode must be iframe or form")
				}
				const formMode = ui.mode === "form"
				if (formMode && ui.entry !== undefined) {
					errors.push("protocol ui entry must be omitted in form mode")
				} else if (!formMode) {
					if (
						typeof ui.entry !== "string" || !isSafeRelativePath(ui.entry) ||
						!ui.entry.endsWith(".html")
					) {
						errors.push("protocol ui entry must be a relative .html path")
					} else if (!(manifest.permissions?.assets ?? []).includes(ui.entry)) {
						errors.push("protocol ui entry is not declared in asset permissions")
					}
				}
				if (ui.title !== undefined && (typeof ui.title !== "string" || !ui.title.trim())) {
					errors.push("protocol ui title is invalid")
				}
				for (const dimension of ["height", "width"] as const) {
					const value = ui[dimension]
					if (value === undefined) continue
					if (
						typeof value !== "number" || !Number.isInteger(value) || value < 120 ||
						value > 2000
					) {
						errors.push(
							`protocol ui ${dimension} must be an integer between 120 and 2000`,
						)
					}
				}
				if (ui.fields !== undefined) {
					if (
						!Array.isArray(ui.fields) || !ui.fields.length ||
						ui.fields.some((field) => typeof field !== "string" || !field.trim())
					) {
						errors.push("protocol ui fields must list plugin config field keys")
					} else {
						// A form tab can only render fields the plugin actually declares.
						const declared = new Set(
							(manifest.config?.fields ?? []).map((field) => field.key),
						)
						for (const field of ui.fields) {
							if (!declared.has(field)) {
								errors.push(
									`protocol ui field is not declared in plugin config: ${field}`,
								)
							}
						}
					}
				}
			}
		}
	}
	if (manifest.trust !== "in-process" && manifest.trust !== "isolated-process") {
		errors.push("plugin trust mode is invalid")
	}
	if (manifest.trust === "isolated-process" && !manifest.version?.trim()) {
		errors.push("isolated plugins must declare a version")
	}
	for (const origin of manifest.permissions?.network ?? []) {
		try {
			const url = new URL(origin)
			if ((url.protocol !== "http:" && url.protocol !== "https:") || url.origin !== origin) {
				errors.push(`invalid network permission origin: ${origin}`)
			}
		} catch {
			errors.push(`invalid network permission origin: ${origin}`)
		}
	}
	const networkPermissions = manifest.permissions?.network ?? []
	if (new Set(networkPermissions).size !== networkPermissions.length) {
		errors.push("network permissions must be unique")
	}
	const credentialPermissions = manifest.permissions?.credentials ?? []
	for (const credential of credentialPermissions) {
		if (!CREDENTIAL_PATTERN.test(credential)) {
			errors.push(`invalid credential permission: ${credential}`)
		}
	}
	if (new Set(credentialPermissions).size !== credentialPermissions.length) {
		errors.push("credential permissions must be unique")
	}
	const assetPermissions = manifest.permissions?.assets ?? []
	for (const asset of assetPermissions) {
		if (!isSafeRelativePath(asset)) errors.push(`invalid asset permission path: ${asset}`)
	}
	if (new Set(assetPermissions).size !== assetPermissions.length) {
		errors.push("asset permissions must be unique")
	}
	for (const [name, value] of Object.entries(manifest.limits ?? {})) {
		if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
			errors.push(`plugin limit must be a positive finite number: ${name}`)
		}
	}
	if (manifest.hooks !== undefined) {
		const hooks = manifest.hooks
		if (typeof hooks !== "object" || hooks === null || Array.isArray(hooks)) {
			errors.push("plugin hook declaration must be an object")
		} else {
			const known = ["balance", "checkin", "discoverModels", "healthProbe"]
			for (const [name, value] of Object.entries(hooks)) {
				if (!known.includes(name) || typeof value !== "boolean") {
					errors.push(`invalid plugin hook declaration: ${name}`)
				}
			}
		}
	}
	if (manifest.runtime !== undefined) {
		if (manifest.trust !== "isolated-process") {
			errors.push("runtime launch spec requires isolated-process trust")
		} else if (typeof manifest.runtime !== "object" || manifest.runtime === null) {
			errors.push("runtime launch spec must be an object")
		} else {
			const runtime = manifest.runtime
			if (
				runtime.command !== undefined &&
				(typeof runtime.command !== "string" || !runtime.command.trim() ||
					runtime.command.length > 1_024)
			) {
				errors.push("runtime command is invalid")
			}
			if (
				runtime.args !== undefined &&
				(!Array.isArray(runtime.args) || runtime.args.length > 64 ||
					runtime.args.some((argument) =>
						typeof argument !== "string" || !argument ||
						argument.length > 4_096
					))
			) {
				errors.push("runtime args are invalid")
			}
			if (runtime.env !== undefined) {
				const entries = typeof runtime.env === "object" && runtime.env !== null &&
						!Array.isArray(runtime.env)
					? Object.entries(runtime.env)
					: null
				if (
					!entries || entries.length > 32 ||
					entries.some(([key, value]) =>
						!key || key.length > 128 || typeof value !== "string" ||
						value.length > 4_096
					)
				) {
					errors.push("runtime env is invalid")
				}
			}
		}
	}
	return errors
}
