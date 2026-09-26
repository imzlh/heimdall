import type { Channel, ResolvedRoute } from "../../types/channel.ts"
import { legacyHttpSourceExecutor, legacyHttpSourceResolver } from "./legacy-http.ts"
import {
	channelSourcePluginId,
	getSourceContribution,
	getSourceContributionForChannel,
	hasMissingSourceBinding,
} from "./registry.ts"
import type { SourceExecutor } from "./types.ts"

/**
 * Route resolution for a channel, plugin-first.
 *
 * A loaded source plugin's resolver wins; a channel whose explicitly bound
 * source plugin is missing is declined (never mis-routed through HTTP);
 * everything else — plain HTTP channels, and channels bound only to an
 * account plugin — uses the kernel's built-in HTTP resolver.
 */
export function sourceRouteResolverForChannel(channel: Channel) {
	const contribution = getSourceContributionForChannel(channel)
	if (contribution) return contribution.resolver
	if (hasMissingSourceBinding(channel)) return undefined
	return legacyHttpSourceResolver
}

/**
 * Executor selection for a resolved route: the channel's source plugin first
 * (it owns the wire protocol), then the route's source binding, then the
 * kernel's HTTP attempt path.
 */
export function resolveSourceExecutor(route: ResolvedRoute): SourceExecutor {
	const pluginId = channelSourcePluginId(route.channel) ?? route.source?.pluginId
	return getSourceContribution(pluginId)?.executor ?? legacyHttpSourceExecutor
}

/**
 * The kernel's default source executor. It dispatches purely on the route's
 * source binding — no plugin names appear here, so a deleted plugin degrades
 * to the built-in HTTP path instead of breaking dispatch.
 */
export const defaultSourceExecutor: SourceExecutor = {
	id: "kernel-source-dispatch",
	execute(input) {
		return resolveSourceExecutor(input.route).execute(input)
	},
}
