import nodemailer from "nodemailer"
import { NOTIFICATION_TIMEOUT_MS } from "../config/constants.ts"
import { getSettings } from "../store/settings.ts"
import { createBoundedFlight } from "../util/bounded-flight.ts"
import { boundText, log, redactValues } from "../util/log.ts"

/**
 * Email notifications over SMTP (nodemailer). All sends are best-effort: a
 * misconfigured or failing mailer logs and returns rather than throwing, so
 * notifications never take down a check-in or the proxy.
 *
 * Subject and body are redacted and length-capped on the way out. Check-in text
 * is not authored here: `CheckinResult.message` is the leading bytes of an
 * upstream response body, and a provider that answers a failed check-in with
 * the request it received (or an error quoting an `Authorization` header) would
 * otherwise put that credential in an email — the least revocable destination
 * we have, since it lands in a mailbox we do not control and cannot purge.
 *
 * Two layers do that masking, because either one alone has a gap. Pattern
 * redaction (`redactText`) catches credential shapes from channels we know
 * nothing about, but it can only recognize wording it was taught. Exact-value
 * redaction closes the rest: callers that hold a channel's configured
 * credentials pass them in as `secrets`, so a panel that echoes a bare cookie
 * value with no `Cookie:` in front of it is still masked. The check-in
 * credential for the generic HTTP plugin *is* a cookie, so this is the ordinary
 * case rather than a corner one.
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
	/**
	 * Credential values known to the caller (a channel's key and its plugin's
	 * secret fields). Masked verbatim, so an echoed credential is caught even
	 * when nothing in the surrounding text looks like a credential.
	 */
	secrets?: ReadonlyArray<string>
}

export const MAX_ACTIVE_NOTIFICATION_SENDS = 8

/**
 * Outbound text bounds. A subject must survive SMTP header folding, and a body
 * is a notification, not a log export.
 */
export const MAX_NOTIFICATION_SUBJECT_CHARS = 200
export const MAX_NOTIFICATION_BODY_CHARS = 4_000
/** Per-fragment cap for provider-supplied text embedded in a body. */
export const MAX_NOTIFICATION_DETAIL_CHARS = 1_000

/**
 * Redact and cap text bound for an email. Applied at the `sendEmail` choke
 * point so every caller — including future ones — is covered.
 *
 * Exact values go first: pattern redaction rewrites the text, and a secret that
 * straddled one of those rewrites would no longer match itself verbatim.
 * Truncation is last for the same reason it is in the log — a cut must not
 * expose the tail of a partially-masked credential.
 */
export function sanitizeNotificationText(
	value: string,
	maxChars: number,
	secrets: ReadonlyArray<string> = [],
): string {
	return boundText(redactValues(value, secrets), maxChars)
}

function sanitizeSubject(subject: string, secrets: ReadonlyArray<string>): string {
	// Collapse CR/LF so the subject stays a single SMTP header line.
	return sanitizeNotificationText(
		subject.replace(/[\r\n]+/g, " "),
		MAX_NOTIFICATION_SUBJECT_CHARS,
		secrets,
	)
}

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
	// Sanitize before anything can send or log it.
	const secrets = options.secrets ?? []
	const safeSubject = sanitizeSubject(subject, secrets)
	const safeText = sanitizeNotificationText(text, MAX_NOTIFICATION_BODY_CHARS, secrets)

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
				// Explicitly reject self-signed certs by default. Set
				// email.allowSelfSigned = true to override (e.g. for internal relays).
				tls: { rejectUnauthorized: !email.allowSelfSigned },
			})
			transport = mailer

			await mailer.sendMail({
				from: email.from || email.user,
				to: recipients.join(", "),
				subject: safeSubject,
				text: safeText,
			})
		})
		if (stopped) return false
		log.info(`email sent: ${safeSubject}`)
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

/**
 * Build the check-in mail. Separate from `notifyCheckin` so the composed text
 * is assertable without an SMTP transport; `notifyCheckin`'s own signature is
 * fixed by scheduler.ts.
 *
 * `msg` is provider-supplied (`CheckinResult.message`). It is capped per
 * fragment so one verbose upstream body cannot crowd out the channel name and
 * timestamp that make the mail actionable; `sendEmail` then redacts and caps the
 * assembled subject and body.
 *
 * `secrets` must be applied here and not left to `sendEmail`: this is where the
 * per-fragment cap falls, and a credential cut in half by that cap would no
 * longer match itself verbatim downstream.
 */
export function formatCheckinNotification(
	channelName: string,
	success: boolean,
	msg: string,
	now: Date = new Date(),
	secrets: ReadonlyArray<string> = [],
): { subject: string; text: string } {
	const emoji = success ? "✅" : "❌"
	const safeName = sanitizeNotificationText(channelName, MAX_NOTIFICATION_DETAIL_CHARS, secrets)
	const safeMsg = sanitizeNotificationText(msg, MAX_NOTIFICATION_DETAIL_CHARS, secrets)
	return {
		subject: `${emoji} Heimdall 签到 - ${safeName}`,
		text: `渠道: ${safeName}\n结果: ${safeMsg}\n时间: ${now.toLocaleString()}`,
	}
}

/**
 * `secrets` carries the channel's configured credentials — for the generic HTTP
 * check-in plugin that is a session cookie, which no pattern can be relied on to
 * recognize once a panel echoes it without its key name.
 */
export function notifyCheckin(
	channelName: string,
	success: boolean,
	msg: string,
	secrets: ReadonlyArray<string> = [],
	options: SendEmailOptions = {},
): Promise<boolean> {
	const { subject, text } = formatCheckinNotification(
		channelName,
		success,
		msg,
		new Date(),
		secrets,
	)
	return sendEmail(subject, text, { ...options, secrets })
}

export function notifyAllExhausted(): Promise<boolean> {
	return sendEmail(
		"⚠️ Heimdall - 所有渠道不可用",
		`所有上游渠道均已耗尽或冷却中，请检查配置。\n时间: ${new Date().toLocaleString()}`,
	)
}
