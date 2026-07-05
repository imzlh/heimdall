import type { Channel } from "../../types/channel.ts"
import type { ChannelCapabilities } from "../../types/capability.ts"
import { validateChannel } from "../compat.ts"
import { probeChannel } from "./capability.ts"
import { setCapabilities } from "../../store/capabilities.ts"
import { upsertChannel } from "../../store/channels.ts"
import { log } from "../../util/log.ts"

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

export interface SaveResult {
	channel: Channel
	capabilities: ChannelCapabilities
}

/**
 * Probe-on-save: detect capabilities, enforce the reject rules, and only then
 * persist BOTH the channel record and its capability snapshot. Nothing is
 * written when validation fails, so an invalid channel never enters the store.
 *
 * The caller is responsible for assigning `channel.id` / timestamps before
 * calling (see api/admin/channels.ts).
 */
export async function saveChannelWithProbe(channel: Channel): Promise<SaveResult> {
	const capabilities = await probeChannel(channel)
	const result = validateChannel(channel, capabilities)
	if (!result.ok) {
		log.warn("channel rejected at save", { channelId: channel.id, errors: result.errors })
		throw new ChannelValidationError(result.errors)
	}
	// Persist capabilities first so a routing read can never see a channel
	// without its capability snapshot.
	await setCapabilities(channel.id, capabilities)
	await upsertChannel(channel)
	log.info("channel saved", { channelId: channel.id })
	return { channel, capabilities }
}
