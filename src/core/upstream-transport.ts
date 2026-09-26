import type { Channel, ProtocolTransport, UpstreamAuth } from "../types/channel.ts"
import type { WireProtocol } from "../types/protocol.ts"
import type { StreamFraming } from "../streaming/sse.ts"
import { normalizeModelIds } from "./models/normalize.ts"
import { getSourceContributionForChannel } from "../plugins/source/registry.ts"

const TRANSPORT_KEYS = new Set([
	"style",
	"basePath",
	"apiVersion",
	"deployment",
	"streamFormat",
	"auth",
])
const AUTH_KEYS = new Set(["mode", "headerName", "scheme"])
const AUTH_MODES = new Set(["bearer", "api-key", "x-api-key", "none", "custom"])
const HTTP_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/
const SAFE_VALUE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const MAX_AZURE_DEPLOYMENTS_PER_CHANNEL = 16
const FORBIDDEN_AUTH_HEADERS = new Set([
	"accept",
	"connection",
	"content-length",
	"content-type",
	"host",
	"proxy-authenticate",
	"proxy-authorization",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
])

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function safeBasePath(value: string): boolean {
	if (
		!value.startsWith("/") || value.length > 256 || value.includes("?") || value.includes("#")
	) {
		return false
	}
	const segments = value.split("/").filter(Boolean)
	return segments.every((segment) =>
		segment !== "." && segment !== ".." && /^[A-Za-z0-9._~-]+$/.test(segment)
	)
}

function validDeployment(value: unknown): value is string {
	return typeof value === "string" && SAFE_VALUE.test(value)
}

/** Runtime validation used at the admin boundary before transport config is persisted. */
export function transportConfigError(
	value: unknown,
	protocol: WireProtocol,
	modelMap: unknown,
): string | null {
	if (value === undefined) return null
	if (!isRecord(value)) return `compat.${protocol}.transport must be an object`
	const unknown = Object.keys(value).find((key) => !TRANSPORT_KEYS.has(key))
	if (unknown) return `compat.${protocol}.transport.${unknown} is not supported`

	const style = value.style ?? "standard"
	if (style !== "standard" && style !== "azure") {
		return `compat.${protocol}.transport.style is invalid`
	}
	if (style === "azure" && protocol !== "openai") {
		return "Azure transport is only supported for the OpenAI protocol"
	}
	if (value.basePath !== undefined) {
		if (typeof value.basePath !== "string" || !safeBasePath(value.basePath)) {
			return `compat.${protocol}.transport.basePath must be a safe absolute path`
		}
	}
	if (value.apiVersion !== undefined && !validDeployment(value.apiVersion)) {
		return `compat.${protocol}.transport.apiVersion is invalid`
	}
	if (value.deployment !== undefined && !validDeployment(value.deployment)) {
		return `compat.${protocol}.transport.deployment is invalid`
	}
	if (style !== "azure" && value.deployment !== undefined) {
		return `compat.${protocol}.transport.deployment requires Azure style`
	}
	if (
		value.streamFormat !== undefined &&
		!(value.streamFormat === "sse" || value.streamFormat === "sse-single-line" ||
			value.streamFormat === "ndjson")
	) {
		return `compat.${protocol}.transport.streamFormat is invalid`
	}

	if (value.auth !== undefined) {
		if (!isRecord(value.auth)) return `compat.${protocol}.transport.auth must be an object`
		const unknownAuth = Object.keys(value.auth).find((key) => !AUTH_KEYS.has(key))
		if (unknownAuth) return `compat.${protocol}.transport.auth.${unknownAuth} is not supported`
		if (typeof value.auth.mode !== "string" || !AUTH_MODES.has(value.auth.mode)) {
			return `compat.${protocol}.transport.auth.mode is invalid`
		}
		if (value.auth.headerName !== undefined && typeof value.auth.headerName !== "string") {
			return `compat.${protocol}.transport.auth.headerName must be a string`
		}
		if (value.auth.scheme !== undefined && typeof value.auth.scheme !== "string") {
			return `compat.${protocol}.transport.auth.scheme must be a string`
		}
		if (value.auth.mode === "custom") {
			const name = value.auth.headerName
			if (
				typeof name !== "string" || !HTTP_TOKEN.test(name) ||
				FORBIDDEN_AUTH_HEADERS.has(name.toLowerCase())
			) return `compat.${protocol}.transport.auth.headerName is invalid or unsafe`
			if (
				value.auth.scheme !== undefined &&
				(!value.auth.scheme || !HTTP_TOKEN.test(value.auth.scheme))
			) return `compat.${protocol}.transport.auth.scheme must be an HTTP token`
		} else if (value.auth.headerName !== undefined || value.auth.scheme !== undefined) {
			return `compat.${protocol}.transport.auth headerName/scheme require custom mode`
		}
	}

	if (style === "azure") {
		if (!validDeployment(value.apiVersion)) {
			return `compat.${protocol}.transport.apiVersion is required for Azure style`
		}
		if (modelMap !== undefined) {
			const mappings = isRecord(modelMap) ? Object.values(modelMap) : []
			if (mappings.some((deployment) => !validDeployment(deployment))) {
				return "modelMap values must be safe Azure deployment names"
			}
			if (!validDeployment(value.deployment) && mappings.length === 0) {
				return "Azure transport requires deployment or a non-empty modelMap"
			}
			const deployments = new Set([
				...(validDeployment(value.deployment) ? [value.deployment] : []),
				...(mappings as string[]),
			])
			if (deployments.size > MAX_AZURE_DEPLOYMENTS_PER_CHANNEL) {
				return `Azure transport supports at most ${MAX_AZURE_DEPLOYMENTS_PER_CHANNEL} deployments per channel`
			}
		}
	}
	return null
}

/** Validate all transport settings after a partial API input has been merged with stored state. */
export function channelTransportConfigError(channel: Channel): string | null {
	for (const protocol of ["openai", "anthropic"] as const) {
		const error = transportConfigError(
			channel.compat[protocol]?.transport,
			protocol,
			channel.modelMap ?? {},
		)
		if (error) return error
	}
	return null
}

/** Whether any servable protocol on this channel needs the channel credential. */
export function channelRequiresApiKey(channel: Channel): boolean {
	// A source plugin that carries its own credentials (declared via its
	// manifest fields) can serve a channel with an empty `apiKey`.
	if (getSourceContributionForChannel(channel)?.requiresChannelCredential === false) return false
	for (const protocol of ["openai", "anthropic"] as const) {
		const compat = channel.compat[protocol]
		if (!compat || compat.level === "none" || !compat.baseUrl?.trim()) continue
		if (authConfig(channel, protocol).mode !== "none") return true
	}
	return false
}

function transport(channel: Channel, protocol: WireProtocol): ProtocolTransport | undefined {
	return channel.compat[protocol]?.transport
}

function authConfig(channel: Channel, protocol: WireProtocol): UpstreamAuth {
	const configured = transport(channel, protocol)?.auth
	if (configured) return configured
	if (transport(channel, protocol)?.style === "azure") return { mode: "api-key" }
	return { mode: protocol === "openai" ? "bearer" : "x-api-key" }
}

/** Apply exactly one configured credential contract to a fresh/cloneable header set. */
export function applyUpstreamAuth(
	headers: HeadersInit,
	channel: Channel,
	protocol: WireProtocol,
): Headers {
	const result = new Headers(headers)
	for (const name of ["authorization", "api-key", "x-api-key"]) result.delete(name)
	const auth = authConfig(channel, protocol)
	switch (auth.mode) {
		case "bearer":
			result.set("authorization", `Bearer ${channel.apiKey}`)
			break
		case "api-key":
			result.set("api-key", channel.apiKey)
			break
		case "x-api-key":
			result.set("x-api-key", channel.apiKey)
			break
		case "custom":
			if (!auth.headerName) throw new Error("custom upstream auth requires headerName")
			result.set(
				auth.headerName,
				auth.scheme ? `${auth.scheme} ${channel.apiKey}` : channel.apiKey,
			)
			break
		case "none":
			break
	}
	return result
}

function deploymentFor(channel: Channel, protocol: WireProtocol, requestedModel?: string): string {
	if (protocol !== "openai") throw new Error("Azure transport only supports OpenAI protocol")
	const configured = transport(channel, protocol)?.deployment
	const mappings = channel.modelMap ?? {}
	if (requestedModel) {
		const mapped = mappings[requestedModel]
		if (mapped) return mapped
		if (Object.values(mappings).includes(requestedModel)) return requestedModel
	}
	if (configured) return configured
	const firstMapped = Object.values(mappings)[0]
	if (firstMapped) return firstMapped
	throw new Error("Azure transport has no deployment for this request")
}

function appendPath(base: URL, ...parts: string[]): void {
	const prefix = base.pathname.replace(/\/+$/, "")
	const suffix = parts.map((part) => part.replace(/^\/+|\/+$/g, "")).filter(Boolean).join("/")
	base.pathname = `${prefix}/${suffix}`.replace(/\/{2,}/g, "/")
}

export interface UpstreamTargetOptions {
	baseUrl: string
	endpointPath: string
	search?: string
	requestedModel?: string
	headers?: HeadersInit
}

/** Build URL and auth together so save-time probes and live attempts cannot drift. */
export function buildUpstreamTarget(
	channel: Channel,
	protocol: WireProtocol,
	options: UpstreamTargetOptions,
): { url: string; headers: Headers } {
	const config = transport(channel, protocol)
	const style = config?.style ?? "standard"
	const url = new URL(options.baseUrl)
	url.hash = ""
	const basePath = config?.basePath ?? (style === "azure" ? "/openai/deployments" : "/v1")
	if (style === "azure") {
		const deployment = deploymentFor(channel, protocol, options.requestedModel)
		appendPath(url, basePath, encodeURIComponent(deployment), options.endpointPath)
	} else {
		appendPath(url, basePath, options.endpointPath)
	}
	for (const [name, value] of new URLSearchParams(options.search ?? "")) {
		url.searchParams.append(name, value)
	}
	if (config?.apiVersion) {
		// Query keys are case-insensitive for Azure's API version contract. Remove
		// every spelling before pinning the operator value, so a client cannot send
		// both `api-version` and `API-VERSION` with conflicting values.
		const entries = [...url.searchParams.entries()]
		url.search = ""
		let pinned = false
		for (const [name, value] of entries) {
			if (name.toLowerCase() === "api-version") {
				if (!pinned) {
					url.searchParams.set("api-version", config.apiVersion)
					pinned = true
				}
			} else {
				url.searchParams.append(name, value)
			}
		}
		if (!pinned) url.searchParams.set("api-version", config.apiVersion)
	}
	return { url: url.href, headers: applyUpstreamAuth(options.headers ?? {}, channel, protocol) }
}

/** Azure has no data-plane model catalog; configured deployments are its enumerable fallback. */
export function transportConfiguredModels(
	channel: Channel,
	protocol: WireProtocol,
): string[] | undefined {
	if (transport(channel, protocol)?.style !== "azure") return undefined
	const values = [
		transport(channel, protocol)?.deployment,
		...Object.values(channel.modelMap ?? {}),
	]
	const models = normalizeModelIds(values)
	return models.length > 0 ? models : undefined
}

/** Explicit stream framing for a channel; undefined keeps content-type auto-detection. */
export function configuredStreamFraming(
	channel: Channel,
	protocol: WireProtocol,
): StreamFraming | undefined {
	return transport(channel, protocol)?.streamFormat
}
