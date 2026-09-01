import type { BalanceInfo, CheckinResult, FieldDef, Plugin, ProbeResult } from "../types/plugin.ts"
import type { Channel } from "../types/channel.ts"
import { buildPluginContext } from "./context.ts"
import {
	PLUGIN_ACCOUNT_OPERATION_TIMEOUT_MS,
	PLUGIN_DISCOVERY_TIMEOUT_MS,
	PLUGIN_HEALTH_PROBE_TIMEOUT_MS,
} from "../config/constants.ts"
import { openaiBalance } from "./builtin/openai-balance.ts"
import { newapiBalance } from "./builtin/newapi-balance.ts"
import { genericCheckin } from "./builtin/generic-checkin.ts"
import { customModelDiscovery } from "./builtin/custom-model-discovery.ts"
import { customHealthProbe } from "./builtin/custom-health-probe.ts"
import { log, redactValues } from "../util/log.ts"
import { normalizeModelIds } from "../core/models/normalize.ts"

/**
 * Static plugin registry. Plugins are plain singletons (stateless except for
 * scoped KV), so there's no async import/instantiation dance — just a map keyed
 * by id. Add new built-ins here; channels reference them via `channel.pluginId`.
 */
const REGISTRY: Record<string, Plugin> = {
	[openaiBalance.id]: openaiBalance,
	[newapiBalance.id]: newapiBalance,
	[genericCheckin.id]: genericCheckin,
	[customModelDiscovery.id]: customModelDiscovery,
	[customHealthProbe.id]: customHealthProbe,
}

const MAX_PLUGIN_PROBE_MESSAGE_CHARS = 512

export interface PluginOperationOptions {
	signal?: AbortSignal
	timeoutMs?: number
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
	const relay = () => controller.abort(parent?.reason ?? new DOMException("Aborted", "AbortError"))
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
}

export function getPlugin(id: string | undefined | null): Plugin | undefined {
	if (!id) return undefined
	return REGISTRY[id]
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

/** All registered plugins, for the admin UI plugin picker. */
export function listPlugins(): PluginInfo[] {
	return Object.values(REGISTRY).map(describe)
}

export function getPluginInfo(id: string): PluginInfo | undefined {
	const p = REGISTRY[id]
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
		const ctx = buildPluginContext(plugin, channel, { signal: controller.signal })
		const raw = startTrackedPluginHook(kind, plugin, channel, () => hook(ctx))
		return await Promise.race([raw, aborted.promise])
	} finally {
		if (timer) clearTimeout(timer)
		aborted.dispose()
		dispose()
	}
}

/** Result of optional plugin model discovery, including a safe operator-facing failure reason. */
export interface ModelDiscoveryResult {
	models: string[] | null
	error?: string
}

/**
 * Plugin-provided model discovery, if any. Failures remain best-effort for
 * routing, but carry a credential-redacted reason so save-time validation can
 * explain why a configured custom catalogue could not be used.
 */
export async function discoverChannelModels(
	channel: Channel,
	options: PluginOperationOptions = {},
): Promise<ModelDiscoveryResult> {
	const plugin = getPlugin(channel.pluginId)
	if (!plugin?.discoverModels) return { models: null }
	const timeoutMs = options.timeoutMs ?? PLUGIN_DISCOVERY_TIMEOUT_MS
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		throw new RangeError("plugin discovery timeout must be positive")
	}
	const { controller, dispose } = linkedAbortController(options.signal)
	const ctx = buildPluginContext(plugin, channel, { signal: controller.signal })
	const aborted = rejectOnAbort(controller.signal)
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		timer = setTimeout(() => {
			controller.abort(new Error(`plugin discovery timed out after ${timeoutMs}ms`))
		}, timeoutMs)
		const hook = startTrackedPluginHook(
			"discovery",
			plugin,
			channel,
			() => plugin.discoverModels!(ctx),
		)
		const raw = await Promise.race([hook, aborted.promise])
		if (!Array.isArray(raw)) {
			const error = `plugin ${plugin.id} returned an invalid model list`
			log.warn(error, { channel: channel.id })
			return { models: null, error }
		}
		const models = normalizeModelIds(raw)
		return { models: models.length > 0 ? models : null }
	} catch (err) {
		const error = redactValues(String(err), collectChannelSecrets(plugin, channel))
		log.warn(`plugin ${plugin.id} discoverModels failed`, {
			channel: channel.id,
			error,
		})
		return { models: null, error }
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
		!raw || typeof raw !== "object" || typeof (raw as { healthy?: unknown }).healthy !== "boolean"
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
): Promise<ProbeResult | null> {
	if (!plugin.healthProbe) return null
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		throw new RangeError("plugin health probe timeout must be positive")
	}

	const { controller, dispose } = linkedAbortController(signal)
	const ctx = buildPluginContext(plugin, channel, { signal: controller.signal })
	const aborted = rejectOnAbort(controller.signal)
	const started = performance.now()
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		timer = setTimeout(() => {
			controller.abort(new Error(`plugin health probe timed out after ${timeoutMs}ms`))
		}, timeoutMs)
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
			log.warn(`plugin ${plugin.id} returned an invalid health result`, { channel: channel.id })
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
	)
}
