import type {
	BalanceInfo,
	CheckinResult,
	FieldDef,
	Plugin,
	ProbeResult,
} from "../../src/types/plugin.ts"
import type { Channel } from "../../src/types/channel.ts"
import type { PluginRole } from "./api/roles.ts"
import { buildPluginContext } from "./context.ts"
import {
	PLUGIN_ACCOUNT_OPERATION_TIMEOUT_MS,
	PLUGIN_DISCOVERY_TIMEOUT_MS,
	PLUGIN_HEALTH_PROBE_TIMEOUT_MS,
} from "../../src/config/constants.ts"
import { log, redactValues } from "../../src/util/log.ts"
import { normalizeModelIds } from "../../src/core/models/normalize.ts"
import { discoverPlugins } from "./discovery.ts"
import type { PluginRegistration } from "./runtime/index.ts"
import { PluginRegistry, PluginRuntime } from "./runtime/index.ts"
import { getChannelHttpClient } from "../../src/core/outbound-proxy.ts"

const pluginRegistry = new PluginRegistry<Plugin>()
for (const registration of await discoverPlugins()) {
	pluginRegistry.register(registration)
}

const pluginRuntime = new PluginRuntime(pluginRegistry)

/** Register a validated dynamic plugin without disturbing existing registrations. */
export function registerDynamicPlugin(registration: PluginRegistration<Plugin>): void {
	pluginRegistry.register(registration)
}

/**
 * Evict all instances before removing a dynamic registration. Disposal errors
 * are reported to the caller and cannot corrupt another plugin's registration.
 */
export async function unregisterDynamicPlugin(
	id: string,
): Promise<PluginRegistration<Plugin> | undefined> {
	if (!pluginRegistry.get(id)) return undefined
	await pluginRuntime.evict(id)
	return pluginRegistry.remove(id)
}

/** Dispose every live plugin instance during application shutdown. */
export function disposePluginRuntime(): Promise<void> {
	return pluginRuntime.dispose()
}

const MAX_PLUGIN_PROBE_MESSAGE_CHARS = 512

export interface PluginOperationOptions {
	signal?: AbortSignal
	timeoutMs?: number
	/** Reuse the client already resolved by a surrounding channel probe. */
	httpClient?: Deno.HttpClient
}

const MAX_ACTIVE_PLUGIN_HOOKS = 64
const MAX_ACTIVE_PLUGIN_HOOKS_PER_CHANNEL = 2
const activePluginHooks = new Set<Promise<unknown>>()
const activePluginHooksByKey = new Map<string, Set<Promise<unknown>>>()

class PluginHookCapacityError extends Error {
	constructor() {
		super("plugin hook capacity exhausted")
		this.name = "PluginHookCapacityError"
	}
}

/**
 * Track the raw hook Promise, not only its deadline wrapper. A trusted plugin
 * may ignore AbortSignal; retaining at most two such generations per channel
 * and a fixed global total prevents repeated deadlines from leaking work.
 */
function startTrackedPluginHook<T>(
	kind: string,
	plugin: Plugin,
	channel: Channel,
	invoke: () => Promise<T> | T,
): Promise<T> {
	const key = `${kind}\0${plugin.id}\0${channel.id}`
	let keyed = activePluginHooksByKey.get(key)
	if (
		activePluginHooks.size >= MAX_ACTIVE_PLUGIN_HOOKS ||
		(keyed?.size ?? 0) >= MAX_ACTIVE_PLUGIN_HOOKS_PER_CHANNEL
	) {
		throw new PluginHookCapacityError()
	}
	if (!keyed) {
		keyed = new Set()
		activePluginHooksByKey.set(key, keyed)
	}

	const raw = Promise.resolve().then(invoke)
	activePluginHooks.add(raw)
	keyed.add(raw)
	const release = () => {
		activePluginHooks.delete(raw)
		keyed!.delete(raw)
		if (keyed!.size === 0) activePluginHooksByKey.delete(key)
	}
	// Observe both terminal paths without creating a second rejected Promise.
	void raw.then(release, release)
	return raw
}

function linkedAbortController(parent?: AbortSignal): {
	controller: AbortController
	dispose: () => void
} {
	const controller = new AbortController()
	const relay = () =>
		controller.abort(parent?.reason ?? new DOMException("Aborted", "AbortError"))
	if (parent?.aborted) relay()
	else parent?.addEventListener("abort", relay, { once: true })
	return {
		controller,
		dispose: () => parent?.removeEventListener("abort", relay),
	}
}

function rejectOnAbort(signal: AbortSignal): {
	promise: Promise<never>
	dispose: () => void
} {
	let rejectAbort: (() => void) | undefined
	const promise = new Promise<never>((_, reject) => {
		rejectAbort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"))
		if (signal.aborted) rejectAbort()
		else signal.addEventListener("abort", rejectAbort, { once: true })
	})
	return {
		promise,
		dispose: () => {
			if (rejectAbort) signal.removeEventListener("abort", rejectAbort)
		},
	}
}

export interface PluginInfo {
	id: string
	name: string
	description: string
	version?: string
	fields: FieldDef[]
	capabilities: {
		balance: boolean
		checkin: boolean
		discoverModels: boolean
		healthProbe: boolean
	}
	/** Declared manifest roles (account, source, protocol, ui, tool, …). */
	roles?: PluginRole[]
	/** Isolation mode the package runs under. */
	trust?: "in-process" | "isolated-process"
	/** Protocol key this plugin contributes, when it declares one. */
	protocolKey?: string
}

export function getPlugin(id: string | undefined | null): Plugin | undefined {
	if (!id) return undefined
	const registration = pluginRegistry.get(id)
	return registration
		? pluginRuntime.instance({ pluginId: id, config: {} }, "registry")
		: undefined
}

function describe(p: Plugin): PluginInfo {
	return {
		id: p.id,
		name: p.name,
		description: p.description ?? "",
		version: p.version,
		fields: p.fields,
		capabilities: {
			balance: typeof p.queryBalance === "function",
			checkin: typeof p.doCheckin === "function",
			discoverModels: typeof p.discoverModels === "function",
			healthProbe: typeof p.healthProbe === "function",
		},
	}
}

/**
 * All registered plugins, for the admin UI plugin picker and the plugin page.
 *
 * The runtime instance only knows the hooks a plugin implements; roles, trust
 * mode, and any contributed protocol live on the manifest, and an operator
 * deciding whether a package is safe to enable needs to see them.
 */
export function listPlugins(): PluginInfo[] {
	return pluginRegistry.list().map((registration) => {
		const info = describe(
			pluginRuntime.instance(
				{ pluginId: registration.manifest.id, config: {} },
				"registry",
			),
		)
		return {
			...info,
			roles: [...registration.manifest.roles],
			trust: registration.manifest.trust,
			...(registration.manifest.protocol?.key
				? { protocolKey: registration.manifest.protocol.key }
				: {}),
		}
	})
}

export function getPluginInfo(id: string): PluginInfo | undefined {
	const p = getPlugin(id)
	return p ? describe(p) : undefined
}

/**
 * Resolve a channel's plugin and run its balance hook. Returns null when the
 * channel has no plugin or the plugin doesn't support balance queries. Throws
 * only on an actual query failure (so callers can surface the error).
 */
export async function queryChannelBalance(
	channel: Channel,
	options: PluginOperationOptions = {},
): Promise<BalanceInfo | null> {
	const plugin = getPlugin(channel.pluginId)
	if (!plugin?.queryBalance) return null
	return await runPluginAccountHook(
		"balance",
		plugin,
		channel,
		(ctx) => plugin.queryBalance!(ctx),
		options,
	)
}

/** Resolve a channel's plugin and run its check-in hook. */
export async function runChannelCheckin(
	channel: Channel,
	options: PluginOperationOptions = {},
): Promise<CheckinResult | null> {
	const plugin = getPlugin(channel.pluginId)
	if (!plugin?.doCheckin) return null
	return await runPluginAccountHook(
		"check-in",
		plugin,
		channel,
		(ctx) => plugin.doCheckin!(ctx),
		options,
	)
}

async function runPluginAccountHook<T>(
	kind: "balance" | "check-in",
	plugin: Plugin,
	channel: Channel,
	hook: (ctx: ReturnType<typeof buildPluginContext>) => Promise<T> | T,
	options: PluginOperationOptions,
): Promise<T> {
	const timeoutMs = options.timeoutMs ?? PLUGIN_ACCOUNT_OPERATION_TIMEOUT_MS
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		throw new RangeError("plugin account operation timeout must be positive")
	}
	const { controller, dispose } = linkedAbortController(options.signal)
	if (controller.signal.aborted) {
		const reason = controller.signal.reason ?? new DOMException("Aborted", "AbortError")
		dispose()
		throw reason
	}
	const aborted = rejectOnAbort(controller.signal)
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		timer = setTimeout(() => {
			controller.abort(new Error(`plugin ${kind} timed out after ${timeoutMs}ms`))
		}, timeoutMs)
		const httpClient = options.httpClient ?? await getChannelHttpClient(channel)
		const ctx = buildPluginContext(plugin, channel, {
			signal: controller.signal,
			httpClient,
		})
		const raw = startTrackedPluginHook(kind, plugin, channel, () => hook(ctx))
		return await Promise.race([raw, aborted.promise])
	} finally {
		if (timer) clearTimeout(timer)
		aborted.dispose()
		dispose()
	}
}

/**
 * Plugin-provided model discovery, if any. Errors are swallowed (returns null)
 * since discovery is best-effort and must not break routing.
 */
export async function discoverChannelModels(
	channel: Channel,
	options: PluginOperationOptions = {},
): Promise<string[] | null> {
	const plugin = getPlugin(channel.pluginId)
	if (!plugin?.discoverModels) return null
	const timeoutMs = options.timeoutMs ?? PLUGIN_DISCOVERY_TIMEOUT_MS
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		throw new RangeError("plugin discovery timeout must be positive")
	}
	const { controller, dispose } = linkedAbortController(options.signal)
	const aborted = rejectOnAbort(controller.signal)
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		timer = setTimeout(() => {
			controller.abort(new Error(`plugin discovery timed out after ${timeoutMs}ms`))
		}, timeoutMs)
		const httpClient = options.httpClient ?? await getChannelHttpClient(channel)
		const ctx = buildPluginContext(plugin, channel, {
			signal: controller.signal,
			httpClient,
		})
		const hook = startTrackedPluginHook(
			"discovery",
			plugin,
			channel,
			() => plugin.discoverModels!(ctx),
		)
		const raw = await Promise.race([hook, aborted.promise])
		if (!Array.isArray(raw)) {
			log.warn(`plugin ${plugin.id} returned an invalid model list`, { channel: channel.id })
			return null
		}
		const models = normalizeModelIds(raw)
		return models.length > 0 ? models : null
	} catch (err) {
		log.warn(`plugin ${plugin.id} discoverModels failed`, {
			channel: channel.id,
			error: String(err),
		})
		return null
	} finally {
		if (timer) clearTimeout(timer)
		aborted.dispose()
		dispose()
	}
}

/**
 * Every credential value configured on a channel: the upstream key plus each
 * `password` field the plugin declares. Exported because redaction by exact
 * value has to happen at every boundary a plugin's own text crosses — the admin
 * API, the log, and the check-in email — and a second copy of this collection
 * would be one field definition behind the day a plugin gains a secret.
 *
 * The plugin may be absent (an unknown or removed `pluginId`); the channel key
 * is still masked.
 */
export function collectChannelSecrets(plugin: Plugin | undefined, channel: Channel): string[] {
	return [
		channel.apiKey,
		...(plugin?.fields ?? [])
			.filter((field) => field.type === "password")
			.map((field) => channel.pluginExtra?.[field.key]),
	].filter((secret): secret is string => typeof secret === "string" && secret.length > 0)
}

function sanitizePluginText(
	value: unknown,
	plugin: Plugin,
	channel: Channel,
): string | undefined {
	if (typeof value !== "string") return undefined
	const text = redactValues(value.trim(), collectChannelSecrets(plugin, channel))
	return text.slice(0, MAX_PLUGIN_PROBE_MESSAGE_CHARS) || undefined
}

function normalizeProbeResult(
	raw: unknown,
	elapsedMs: number,
	timeoutMs: number,
	plugin: Plugin,
	channel: Channel,
): ProbeResult | null {
	if (
		!raw || typeof raw !== "object" ||
		typeof (raw as { healthy?: unknown }).healthy !== "boolean"
	) {
		return null
	}
	const candidate = raw as { healthy: boolean; latencyMs?: unknown; message?: unknown }
	const reportedLatency = candidate.latencyMs
	const latencyMs = typeof reportedLatency === "number" && Number.isFinite(reportedLatency) &&
			reportedLatency >= 0 && reportedLatency <= timeoutMs
		? reportedLatency
		: Math.max(0, Math.round(elapsedMs))
	const message = sanitizePluginText(candidate.message, plugin, channel)
	return { healthy: candidate.healthy, latencyMs, message }
}

/**
 * Execute a trusted plugin's health hook behind a hard deadline. The signal is
 * cooperative, while Promise.race bounds the caller even if a buggy plugin
 * ignores cancellation. A hook failure returns null so the ordinary protocol
 * probe remains authoritative instead of taking a working channel offline.
 */
export async function runPluginHealthProbe(
	plugin: Plugin,
	channel: Channel,
	timeoutMs = PLUGIN_HEALTH_PROBE_TIMEOUT_MS,
	signal?: AbortSignal,
	httpClient?: Deno.HttpClient,
): Promise<ProbeResult | null> {
	if (!plugin.healthProbe) return null
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		throw new RangeError("plugin health probe timeout must be positive")
	}

	const { controller, dispose } = linkedAbortController(signal)
	const aborted = rejectOnAbort(controller.signal)
	const started = performance.now()
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		timer = setTimeout(() => {
			controller.abort(new Error(`plugin health probe timed out after ${timeoutMs}ms`))
		}, timeoutMs)
		const resolvedClient = httpClient ?? await getChannelHttpClient(channel)
		const ctx = buildPluginContext(plugin, channel, {
			signal: controller.signal,
			httpClient: resolvedClient,
		})
		const hook = startTrackedPluginHook(
			"health",
			plugin,
			channel,
			() => plugin.healthProbe!(ctx),
		)
		const result = normalizeProbeResult(
			await Promise.race([hook, aborted.promise]),
			performance.now() - started,
			timeoutMs,
			plugin,
			channel,
		)
		if (!result) {
			log.warn(`plugin ${plugin.id} returned an invalid health result`, {
				channel: channel.id,
			})
		}
		return result
	} catch (err) {
		log.warn(`plugin ${plugin.id} healthProbe failed`, {
			channel: channel.id,
			error: sanitizePluginText(String(err), plugin, channel) ?? "plugin health probe failed",
		})
		return null
	} finally {
		if (timer) clearTimeout(timer)
		aborted.dispose()
		dispose()
	}
}

/** Resolve the configured channel plugin and run its optional health hook. */
export function probeChannelHealth(
	channel: Channel,
	options: PluginOperationOptions = {},
): Promise<ProbeResult | null> {
	const plugin = getPlugin(channel.pluginId)
	if (!plugin?.healthProbe) return Promise.resolve(null)
	return runPluginHealthProbe(
		plugin,
		channel,
		options.timeoutMs ?? PLUGIN_HEALTH_PROBE_TIMEOUT_MS,
		options.signal,
		options.httpClient,
	)
}
