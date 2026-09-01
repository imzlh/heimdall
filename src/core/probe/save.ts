import type { Channel } from "../../types/channel.ts"
import type { ChannelCapabilities, ProbeFailureCode } from "../../types/capability.ts"
import type { WireProtocol } from "../../types/protocol.ts"
import { validateChannel, type ValidationReason, type ValidationReasonCode } from "../compat.ts"
import { probeChannel, type ProbeChannelOptions } from "./capability.ts"
import { log } from "../../util/log.ts"
import { getKv, KV_KEYS } from "../../store/kv.ts"
import { invalidateModelCatalog } from "../models/discovery.ts"

/**
 * One rejection as the admin API re-publishes it: the structured part of
 * `ValidationReason`, plus the probe's own classification when the rejection was
 * a reachability failure.
 *
 * Only tokens travel here. The prose stays in `errors`, and no capability field
 * other than the code is copied — an upstream body may quote the credential it
 * just rejected, and this shape is serialized straight into an HTTP response.
 */
export interface ChannelValidationDetail {
	protocol?: WireProtocol
	code: ValidationReasonCode
	message: string
	probeCode?: ProbeFailureCode
}

/**
 * Thrown when a channel fails save-time validation. The admin API maps this to
 * an HTTP 400 with the human-readable reasons, so the user sees exactly why
 * their channel was 打回 (rejected).
 */
export class ChannelValidationError extends Error {
	readonly errors: string[]
	readonly overrideAllowed: boolean
	readonly details: ChannelValidationDetail[]

	constructor(
		errors: string[],
		overrideAllowed = false,
		details: ChannelValidationDetail[] = [],
	) {
		super(errors.join("; "))
		this.name = "ChannelValidationError"
		this.errors = errors
		this.overrideAllowed = overrideAllowed
		this.details = details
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
	/**
	 * Explicit administrator acknowledgement for a narrowly classified probe
	 * failure. This never skips probing or ordinary validation.
	 */
	probeFailureOverride?: boolean
}

/**
 * Why the custom catalogue could not be used, in words safe to return.
 *
 * The registry already redacted its own reason by exact secret value; this only
 * ever picks between that string and a fixed fallback. Re-deriving anything from
 * upstream text here would hand a panel token to the admin API.
 */
function discoveryFailure(discovery: NonNullable<ChannelCapabilities["modelDiscovery"]>): string {
	const reason = discovery.error?.trim() || "未返回可用的模型 ID"
	return `自定义模型目录不可用（插件 ${discovery.pluginId}）：${reason}`
}

/**
 * Attach the evidence behind one rejection.
 *
 * `validateChannel` states which rule broke; the probe snapshot holds why. Joining
 * the two used to mean `reason.startsWith("OpenAI")`, which tied the pairing to the
 * exact wording of a Chinese UI message — rewording or translating one silently
 * dropped the upstream's own explanation from the rejection and left the operator
 * with a rule citation and no cause. The protocol now comes from the detail.
 *
 * The `not_enumerable` case covers the failure mode that this rule hides best: a
 * channel whose only catalogue is a plugin endpoint answering 403 or HTML is
 * rejected for "无法枚举", which reads as "fill in models by hand" when the actual
 * fix is the `models_url` the operator just configured.
 */
function explainRejection(
	reason: ValidationReason,
	caps: ChannelCapabilities,
): ChannelValidationDetail {
	const probed = reason.protocol ? caps[reason.protocol] : undefined
	const parts = [reason.message]
	if (reason.code === "unreachable" && probed?.error?.trim()) parts.push(probed.error.trim())
	if (reason.code === "not_enumerable" && caps.modelDiscovery?.ok === false) {
		parts.push(discoveryFailure(caps.modelDiscovery))
	}
	return {
		protocol: reason.protocol,
		code: reason.code,
		message: parts.join(": "),
		probeCode: reason.code === "unreachable" ? probed?.errorCode : undefined,
	}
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
	const result = validateChannel(channel, capabilities)
	if (!result.ok) {
		const configured = (["openai", "anthropic"] as const).filter((protocol) =>
			Boolean(channel.compat[protocol]?.baseUrl)
		)
		const failed = configured.filter((protocol) => capabilities[protocol]?.reachable === false)
		const details = result.details.map((reason) => explainRejection(reason, capabilities))
		const reasons = details.map((detail) => detail.message)
		// Deliberately NOT narrowed by `errorCode`. 403 lands on the same
		// `auth_rejected` code as a rejected credential, and an origin that refuses
		// probe-shaped requests is precisely the case a manual declaration exists
		// for — gating on the code would make that channel unsavable.
		const overrideAllowed = failed.length > 0 && failed.every((protocol) => {
			const manual = channel.compat[protocol]
			return Boolean(manual?.onlyEndpoint && manual.models?.length)
		})
		if (!options.probeFailureOverride || !overrideAllowed) {
			log.warn("channel rejected at save", {
				channelId: channel.id,
				errors: reasons,
				overrideAllowed,
			})
			throw new ChannelValidationError(reasons, overrideAllowed, details)
		}
		channel.enabled = false
		log.warn("channel saved disabled after acknowledged probe failure", {
			channelId: channel.id,
			errors: reasons,
		})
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
