import { PLUGIN_API_VERSION, type PluginManifest } from "../api/index.ts"

export interface ExternalPluginHello {
	type: "hello"
	apiVersions: string[]
	manifest: PluginManifest
}

export interface ExternalPluginWelcome {
	type: "welcome"
	apiVersion: typeof PLUGIN_API_VERSION
}

export interface ExternalPluginRequest {
	type: "request"
	id: string
	method: string
	params?: unknown
}

export interface ExternalPluginResult {
	type: "result"
	id: string
	result: unknown
}

export interface ExternalPluginFailure {
	type: "error"
	id: string
	error: {
		code: string
		message: string
	}
}

export interface ExternalPluginCancel {
	type: "cancel"
	id: string
}

/** A privileged operation requested by the isolated plugin and executed by the host. */
export interface ExternalPluginBrokerRequest {
	type: "broker_request"
	id: string
	method: "credential.resolve" | "network.fetch"
	params?: unknown
}

export interface ExternalPluginBrokerResult {
	type: "broker_result"
	id: string
	result: unknown
}

export interface ExternalPluginBrokerFailure {
	type: "broker_error"
	id: string
	error: {
		code: string
		message: string
	}
}

export type ExternalPluginInbound =
	| ExternalPluginHello
	| ExternalPluginResult
	| ExternalPluginFailure
	| ExternalPluginBrokerRequest

export type ExternalPluginOutbound =
	| ExternalPluginWelcome
	| ExternalPluginRequest
	| ExternalPluginCancel
	| ExternalPluginBrokerResult
	| ExternalPluginBrokerFailure

/**
 * A child process speaks an untyped NDJSON stream, so the TypeScript unions
 * above are not sufficient at the process boundary.  Keep malformed frames
 * out of the host state machine instead of letting a missing field turn into
 * an unhandled exception or a permanently pending invocation.
 */
export class ExternalPluginProtocolError extends TypeError {
	readonly code = "protocol_error"

	constructor(message: string) {
		super(`invalid external plugin message: ${message}`)
		this.name = "ExternalPluginProtocolError"
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function hasOwn(value: Record<string, unknown>, key: string): boolean {
	return Object.prototype.hasOwnProperty.call(value, key)
}

function requiredId(value: Record<string, unknown>): string {
	if (typeof value.id !== "string" || value.id.length === 0 || value.id.length > 256) {
		throw new ExternalPluginProtocolError("message id must be a non-empty string")
	}
	return value.id
}

function requiredError(value: unknown): { code: string; message: string } {
	if (!isRecord(value)) throw new ExternalPluginProtocolError("error must be an object")
	if (
		typeof value.code !== "string" || value.code.length === 0 || value.code.length > 128 ||
		typeof value.message !== "string" || value.message.length > 2_048
	) {
		throw new ExternalPluginProtocolError("error code and message are invalid")
	}
	return { code: value.code, message: value.message }
}

/** Validate and narrow one decoded inbound NDJSON value. */
export function parseExternalPluginInbound(value: unknown): ExternalPluginInbound {
	if (!isRecord(value) || typeof value.type !== "string") {
		throw new ExternalPluginProtocolError("message type is required")
	}

	switch (value.type) {
		case "hello": {
			if (
				!Array.isArray(value.apiVersions) ||
				value.apiVersions.length === 0 ||
				value.apiVersions.some((version) =>
					typeof version !== "string" || version.length === 0
				)
			) {
				throw new ExternalPluginProtocolError(
					"hello apiVersions must be a non-empty string array",
				)
			}
			if (!isRecord(value.manifest) || typeof value.manifest.id !== "string") {
				throw new ExternalPluginProtocolError("hello manifest is invalid")
			}
			return value as unknown as ExternalPluginHello
		}
		case "result":
			requiredId(value)
			if (!hasOwn(value, "result")) {
				throw new ExternalPluginProtocolError("result payload is required")
			}
			return value as unknown as ExternalPluginResult
		case "error":
			requiredId(value)
			return {
				...value,
				id: value.id,
				error: requiredError(value.error),
			} as ExternalPluginFailure
		case "broker_request": {
			requiredId(value)
			if (value.method !== "credential.resolve" && value.method !== "network.fetch") {
				throw new ExternalPluginProtocolError("broker request method is invalid")
			}
			return value as unknown as ExternalPluginBrokerRequest
		}
		default:
			throw new ExternalPluginProtocolError(
				`unknown message type: ${value.type.slice(0, 64)}`,
			)
	}
}

export function negotiatePluginApiVersion(versions: readonly string[]): typeof PLUGIN_API_VERSION {
	if (!versions.includes(PLUGIN_API_VERSION)) {
		throw new TypeError(`external plugin does not support API version ${PLUGIN_API_VERSION}`)
	}
	return PLUGIN_API_VERSION
}
