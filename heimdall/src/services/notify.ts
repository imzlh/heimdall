import nodemailer from "npm:nodemailer@^6.9"
import { getSettings } from "../store/settings.ts"
import { log } from "../util/log.ts"

/**
 * Email notifications over SMTP (nodemailer). All sends are best-effort: a
 * misconfigured or failing mailer logs and returns rather than throwing, so
 * notifications never take down a check-in or the proxy.
 */

export async function sendEmail(subject: string, text: string): Promise<boolean> {
	const { email } = await getSettings()
	if (!email?.enabled || !email.host || !email.to?.length) return false

	const transporter = nodemailer.createTransport({
		host: email.host,
		port: email.port ?? 587,
		secure: email.secure ?? false,
		auth: email.user ? { user: email.user, pass: email.pass } : undefined,
	})

	try {
		await transporter.sendMail({
			from: email.from || email.user,
			to: email.to.join(", "),
			subject,
			text,
		})
		log.info(`email sent: ${subject}`)
		return true
	} catch (err) {
		log.error(`email failed: ${String(err)}`)
		return false
	}
}

export function notifyCheckin(channelName: string, success: boolean, msg: string): Promise<boolean> {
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
