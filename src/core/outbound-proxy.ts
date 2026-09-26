import { getProxy } from "../store/proxies.ts"
import type { Channel } from "../types/channel.ts"
import type { OutboundProxy } from "../types/proxy.ts"

const SUPPORTED_PROXY_PROTOCOLS = new Set(["http:", "https:", "socks5:", "socks5h:"])

/** A bound channel must never silently fall back to a direct connection. */
export class ChannelProxyConfigurationError extends Error {
	constructor(readonly proxyId: string, message: string) {
		super(message)
		this.name = "ChannelProxyConfigurationError"
	}
}

export interface NormalizedProxyUrl {
	url: string
	username?: string
	password?: string
}

function decodeUserInfo(value: string): string {
	try {
		return decodeURIComponent(value)
	} catch {
		throw new Error("proxy URL contains invalid percent-encoded credentials")
	}
}

/**
 * Validate a Deno-native HTTP/SOCKS proxy URL and remove embedded credentials.
 * Credentials are returned separately so admin responses can never leak them
 * through the display URL.
 */
export function normalizeProxyUrl(raw: string): NormalizedProxyUrl {
	const value = raw.trim()
	if (!value) throw new Error("proxy URL must not be empty")
	let url: URL
	try {
		url = new URL(value)
	} catch {
		throw new Error("proxy URL must be absolute and include a supported scheme")
	}
	if (!SUPPORTED_PROXY_PROTOCOLS.has(url.protocol)) {
		throw new Error("proxy URL must use http, https, socks5, or socks5h")
	}
	if (!url.hostname) throw new Error("proxy URL must include a hostname")
	if (url.search || url.hash) throw new Error("proxy URL must not contain a query or fragment")
	if (url.pathname !== "/" && url.pathname !== "") {
		throw new Error("proxy URL must not contain a path")
	}

	const username = url.username ? decodeUserInfo(url.username) : undefined
	const password = url.password ? decodeUserInfo(url.password) : undefined
	url.username = ""
	url.password = ""
	url.pathname = ""
	return {
		url: url.href.replace(/\/$/, ""),
		...(username !== undefined ? { username } : {}),
		...(password !== undefined ? { password } : {}),
	}
}

function clientSignature(proxy: OutboundProxy): string {
	return JSON.stringify([proxy.id, proxy.url, proxy.username ?? "", proxy.password ?? ""])
}

const clients = new Map<string, { proxyId: string; client: Deno.HttpClient }>()
// Eviction must not close a client that an in-flight request has already
// borrowed. Keep retired clients alive until graceful shutdown; proxy edits are
// rare, while closing here can abort a paid or streaming upstream request.
const retiredClients = new Set<Deno.HttpClient>()
const proxyCache = new Map<string, OutboundProxy>()

function clientForProxy(proxy: OutboundProxy): Deno.HttpClient {
	const signature = clientSignature(proxy)
	const cached = clients.get(signature)
	if (cached) return cached.client
	const username = proxy.username ?? ""
	const password = proxy.password ?? ""
	const client = Deno.createHttpClient({
		proxy: {
			url: proxy.url,
			...(username || password ? { basicAuth: { username, password } } : {}),
		},
	})
	clients.set(signature, { proxyId: proxy.id, client })
	return client
}

/** Resolve the enabled proxy record for a channel, failing closed when bound. */
export async function getChannelProxy(channel: Channel): Promise<OutboundProxy | undefined> {
	const proxyId = channel.proxyId?.trim()
	if (!proxyId) return undefined
	const proxy = proxyCache.get(proxyId) ?? await getProxy(proxyId)
	if (!proxy) {
		throw new ChannelProxyConfigurationError(
			proxyId,
			`channel is bound to missing outbound proxy ${proxyId}`,
		)
	}
	proxyCache.set(proxyId, proxy)
	if (!proxy.enabled) {
		throw new ChannelProxyConfigurationError(
			proxyId,
			`channel is bound to disabled outbound proxy ${proxyId}`,
		)
	}
	return proxy
}

/** Return the cached native client for this channel, or undefined for direct traffic. */
export async function getChannelHttpClient(
	channel: Channel,
): Promise<Deno.HttpClient | undefined> {
	const proxy = await getChannelProxy(channel)
	return proxy ? clientForProxy(proxy) : undefined
}

/**
 * Stop handing out cached clients after a proxy is edited or deleted.
 *
 * The old client remains open until shutdown because callers receive the native
 * client directly and may still be using it for an in-flight request.
 */
export function evictOutboundProxyClients(proxyId: string): void {
	proxyCache.delete(proxyId)
	for (const [signature, cached] of clients) {
		if (cached.proxyId !== proxyId) continue
		retiredClients.add(cached.client)
		clients.delete(signature)
	}
}

export const invalidateOutboundProxyClient = evictOutboundProxyClients

/** Close every native client during graceful shutdown (and between tests). */
export function closeOutboundHttpClients(): void {
	const allClients = new Set([
		...Array.from(clients.values(), ({ client }) => client),
		...retiredClients,
	])
	for (const client of allClients) {
		try {
			client.close()
		} catch {
			// Idempotent shutdown: another cleanup path may already have closed it.
		}
	}
	clients.clear()
	retiredClients.clear()
	proxyCache.clear()
}
