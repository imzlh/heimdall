import type { Channel } from "../../types/channel.ts"
import type { ChannelCapabilities } from "../../types/capability.ts"
import { validateChannel } from "../compat.ts"
import { getSourceContributionForChannel } from "../../plugins/source/registry.ts"
import { probeChannel, type ProbeChannelOptions } from "./capability.ts"
import { log } from "../../util/log.ts"
import { getKv, KV_KEYS } from "../../store/kv.ts"
import { invalidateModelCatalog } from "../models/discovery.ts"

/**
 * Thrown when a channel fails save-time validation. The admin API maps this to
 * an HTTP 400 with the human-readable reasons, so the user sees exactly why
 * their channel was 打回 (rejected).
 */
export class ChannelValidationError extends Error {
	readonly errors: string[]
	constructor(errors: string[]) {
		super(errors.join("; "))
		this.name = "ChannelValidationError"
		this.errors = errors
	}
}

export class ChannelWriteConflictError extends Error {
	constructor(channelId: string) {
		super(`channel ${channelId} changed while the update was being validated`)
		this.name = "ChannelWriteConflictError"
	}
}

export interface SaveResult {
	channel: Channel
	capabilities: ChannelCapabilities
}

export interface SaveChannelOptions extends ProbeChannelOptions {
	/** KV version read before probing; null means the channel must not exist. */
	expectedVersionstamp: string | null
}

/**
 * Probe-on-save: detect capabilities, enforce the reject rules, and only then
 * persist BOTH the channel record and its capability snapshot. Nothing is
 * written when validation fails, so an invalid channel never enters the store.
 *
 * The caller is responsible for assigning `channel.id` / timestamps before
 * calling (see api/admin/channels.ts).
 */
export async function saveChannelWithProbe(
	channel: Channel,
	options: SaveChannelOptions,
): Promise<SaveResult> {
	const capabilities = await probeChannel(channel, options)
	// A bound source plugin validates its own channels first; null defers to the
	// kernel's generic protocol rules.
	const pluginErrors = getSourceContributionForChannel(channel)?.validateChannel?.(
		channel,
		capabilities,
	)
	const result = pluginErrors
		? { ok: pluginErrors.length === 0, errors: pluginErrors }
		: validateChannel(channel, capabilities)
	if (!result.ok) {
		log.warn("channel rejected at save", { channelId: channel.id, errors: result.errors })
		throw new ChannelValidationError(result.errors)
	}
	const saved = await getKv().atomic()
		.check({
			key: KV_KEYS.channel(channel.id),
			versionstamp: options.expectedVersionstamp,
		})
		.set(KV_KEYS.capability(channel.id), capabilities)
		.set(KV_KEYS.channel(channel.id), channel)
		.delete(KV_KEYS.health(channel.id))
		.delete(KV_KEYS.protocolHealth(channel.id, "openai"))
		.delete(KV_KEYS.protocolHealth(channel.id, "anthropic"))
		.commit()
	if (!saved.ok) throw new ChannelWriteConflictError(channel.id)
	invalidateModelCatalog()
	log.info("channel saved", { channelId: channel.id })
	return { channel, capabilities }
}
