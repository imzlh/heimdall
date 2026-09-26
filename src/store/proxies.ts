import type { OutboundProxy } from "../types/proxy.ts"
import { getKv, KV_KEYS } from "./kv.ts"

export async function listProxies(): Promise<OutboundProxy[]> {
	const proxies: OutboundProxy[] = []
	for await (const entry of getKv().list<OutboundProxy>({ prefix: KV_KEYS.proxyPrefix() })) {
		proxies.push(entry.value)
	}
	return proxies.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
}

export async function getProxy(id: string): Promise<OutboundProxy | null> {
	return (await getKv().get<OutboundProxy>(KV_KEYS.proxy(id))).value
}

export async function getProxyEntry(id: string) {
	return await getKv().get<OutboundProxy>(KV_KEYS.proxy(id))
}

export async function createProxy(proxy: OutboundProxy): Promise<boolean> {
	const result = await getKv().atomic()
		.check({ key: KV_KEYS.proxy(proxy.id), versionstamp: null })
		.set(KV_KEYS.proxy(proxy.id), proxy)
		.commit()
	return result.ok
}

export async function updateProxyIfCurrent(
	proxy: OutboundProxy,
	versionstamp: string,
): Promise<boolean> {
	const result = await getKv().atomic()
		.check({ key: KV_KEYS.proxy(proxy.id), versionstamp })
		.set(KV_KEYS.proxy(proxy.id), proxy)
		.commit()
	return result.ok
}

export async function deleteProxyIfCurrent(id: string, versionstamp: string): Promise<boolean> {
	const result = await getKv().atomic()
		.check({ key: KV_KEYS.proxy(id), versionstamp })
		.delete(KV_KEYS.proxy(id))
		.commit()
	return result.ok
}
