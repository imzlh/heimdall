import type { ChannelCapabilities } from "../../types/capability.ts"
import type { Channel } from "../../types/channel.ts"
import type { SourceRouteResolver } from "./capability.ts"
import type { SourceExecutor } from "./types.ts"

/**
 * The seam between the kernel and source plugins.
 *
 * The kernel never names a source plugin. A package that declares the
 * `source` role registers one of these through its `PluginRegistration`, and
 * every kernel decision point (routing, execution, probing, save-time
 * validation, credential policy) asks this registry what the channel's bound
 * plugin contributes. Deleting the package removes the contribution; the
 * kernel falls back to its built-in HTTP source or declines the channel, and
 * never loses the ability to boot.
 */
export interface SourceContribution {
	/** Route resolver consulted during channel selection. */
	resolver: SourceRouteResolver
	/**
	 * Data-plane executor for routes this plugin resolves. Omitted when the
	 * plugin only reshapes routing and the kernel's HTTP attempt path can
	 * execute the resolved route unchanged.
	 */
	executor?: SourceExecutor
	/**
	 * Replace the kernel's HTTP capability probe for channels bound to this
	 * source. Returns the full snapshot, or null to fall through to the
	 * ordinary HTTP probe.
	 */
	probeCapabilities?(channel: Channel): ChannelCapabilities | null
	/**
	 * Save-time validation for channels bound to this source. Returns the
	 * complete error list (empty = valid), or null to defer to the kernel's
	 * generic protocol rules.
	 */
	validateChannel?(
		channel: Channel,
		capabilities?: ChannelCapabilities,
	): string[] | null
	/**
	 * false when the channel's `apiKey` plays no part in this source (the
	 * plugin carries its own credentials), so admin validation must not
	 * demand one.
	 */
	requiresChannelCredential?: boolean
}

const contributions = new Map<string, SourceContribution>()

/** Called by the plugin registry when a package with a source role loads. */
export function registerSourceContribution(
	pluginId: string,
	contribution: SourceContribution,
): void {
	contributions.set(pluginId, contribution)
}

/** Called on uninstall, disable, upgrade, and shutdown. */
export function unregisterSourceContribution(pluginId: string): void {
	contributions.delete(pluginId)
}

/** The source contribution a plugin id provides, or undefined when it does not. */
export function getSourceContribution(
	pluginId: string | undefined | null,
): SourceContribution | undefined {
	if (!pluginId) return undefined
	return contributions.get(pluginId)
}

/**
 * Which plugin a channel routes through: an explicit source binding wins,
 * otherwise the channel's account plugin id (the shape channels had before
 * bindings existed, and still the shape the import flows write).
 */
export function channelSourcePluginId(channel: Channel): string | undefined {
	return channel.bindings?.source?.pluginId ?? channel.pluginId ?? undefined
}

/** The channel's source contribution, resolved through its bindings. */
export function getSourceContributionForChannel(channel: Channel): SourceContribution | undefined {
	return getSourceContribution(channelSourcePluginId(channel))
}

/**
 * True when the channel explicitly binds a source plugin that is not loaded.
 * Such a channel must not be silently re-routed through the kernel's HTTP
 * source — the operator asked for a plugin data plane that is absent — so the
 * router declines it until the package is reinstalled.
 */
export function hasMissingSourceBinding(channel: Channel): boolean {
	const binding = channel.bindings?.source
	if (!binding?.pluginId) return false
	return !contributions.has(binding.pluginId)
}
