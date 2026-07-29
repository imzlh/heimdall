import nodemailer from "nodemailer"
import { NOTIFICATION_TIMEOUT_MS } from "../config/constants.ts"
import { getSettings } from "../store/settings.ts"
import { createBoundedFlight } from "../util/bounded-flight.ts"
import { log } from "../util/log.ts"

/**
 * Email notifications over SMTP (nodemailer). All sends are best-effort: a
 * misconfigured or failing mailer logs and returns rather than throwing, so
 * notifications never take down a check-in or the proxy.
 */

type MailTransport = Pick<
	NonNullable<ReturnType<typeof nodemailer.createTransport>>,
	"sendMail" | "close"
>

export interface SendEmailOptions {
	timeoutMs?: number
	loadSettings?: typeof getSettings
	/** Test seam; production creates a transport from the current settings. */
	transport?: MailTransport
	/** Test seam; production uses the process-wide fixed-capacity limiter. */
	limiter?: NotificationSendLimiter
}

export const MAX_ACTIVE_NOTIFICATION_SENDS = 8

export interface NotificationSendLimiter {
	run<T>(operation: () => Promise<T> | T): Promise<T>
	snapshot(): { active: number; rejected: number }
}

class NotificationCapacityError extends Error {
	constructor() {
		super("email notification capacity exhausted")
		this.name = "NotificationCapacityError"
	}
}

/**
 * Track the raw SMTP Promise, not only the caller's deadline wrapper. A broken
 * transport may ignore close(), but it can occupy only a fixed number of slots.
 */
export function createNotificationSendLimiter(
	maxActive = MAX_ACTIVE_NOTIFICATION_SENDS,
): NotificationSendLimiter {
	if (!Number.isSafeInteger(maxActive) || maxActive < 1) {
		throw new RangeError("notification active limit must be a positive integer")
	}
	const active = new Set<Promise<unknown>>()
	let rejected = 0
	return {
		run<T>(operation: () => Promise<T> | T): Promise<T> {
			if (active.size >= maxActive) {
				rejected++
				return Promise.reject(new NotificationCapacityError())
			}
			const raw = Promise.resolve().then(operation)
			active.add(raw)
			const release = () => active.delete(raw)
			void raw.then(release, release)
			return raw
		},
		snapshot: () => ({ active: active.size, rejected }),
	}
}

const notificationSendLimiter = createNotificationSendLimiter()
// Deno KV reads cannot be cancelled. Share a poisoned generation and allow at
// most one bounded recovery generation instead of leaking one read per email.
const readNotificationSettings = createBoundedFlight(getSettings, NOTIFICATION_TIMEOUT_MS)

class NotificationTimeoutError extends Error {
	constructor(timeoutMs: number) {
		super(`email notification timed out after ${timeoutMs}ms`)
		this.name = "NotificationTimeoutError"
	}
}

export async function sendEmail(
	subject: string,
	text: string,
	options: SendEmailOptions = {},
): Promise<boolean> {
	const timeoutMs = options.timeoutMs ?? NOTIFICATION_TIMEOUT_MS
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		throw new RangeError("notification timeout must be positive")
	}

	let transport: MailTransport | undefined
	let transportClosed = false
	let stopped = false
	let timer: ReturnType<typeof setTimeout> | undefined
	const limiter = options.limiter ?? notificationSendLimiter
	const closeTransport = () => {
		if (transportClosed || !transport) return
		transportClosed = true
		try {
			transport.close()
		} catch {
			// Closing is best-effort; the hard caller deadline still holds.
		}
	}
	const operation = (async (): Promise<boolean> => {
		const { email } = await (options.loadSettings ?? readNotificationSettings)()
		// A settings read may ignore the caller's deadline. Do not start SMTP after
		// the timeout has already returned control to the scheduler.
		if (stopped) return false
		if (!email?.enabled || !email.host || !email.to?.length) return false
		const recipients = email.to

		await limiter.run(async () => {
			if (stopped) return
			const mailer: MailTransport = options.transport ?? nodemailer.createTransport({
				host: email.host,
				port: email.port ?? 587,
				secure: email.secure ?? false,
				auth: email.user ? { user: email.user, pass: email.pass } : undefined,
			})
			transport = mailer

			await mailer.sendMail({
				from: email.from || email.user,
				to: recipients.join(", "),
				subject,
				text,
			})
		})
		if (stopped) return false
		log.info(`email sent: ${subject}`)
		return true
	})()

	const deadline = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			stopped = true
			closeTransport()
			reject(new NotificationTimeoutError(timeoutMs))
		}, timeoutMs)
	})

	try {
		return await Promise.race([operation, deadline])
	} catch (err) {
		log.error(`email failed: ${String(err)}`)
		return false
	} finally {
		if (timer) clearTimeout(timer)
		closeTransport()
	}
}

export function notifyCheckin(
	channelName: string,
	success: boolean,
	msg: string,
): Promise<boolean> {
	const emoji = success ? "✅" : "❌"
	return sendEmail(
		`${emoji} Heimdall 签到 - ${channelName}`,
		`渠道: ${channelName}\n结果: ${msg}\n时间: ${new Date().toLocaleString()}`,
	)
}

export function notifyAllExhausted(): Promise<boolean> {
	return sendEmail(
		"⚠️ Heimdall - 所有渠道不可用",
		`所有上游渠道均已耗尽或冷却中，请检查配置。\n时间: ${new Date().toLocaleString()}`,
	)
}
