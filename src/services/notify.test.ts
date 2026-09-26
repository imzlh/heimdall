import { assert, assertEquals, assertLess, assertStringIncludes } from "@std/assert"
import {
	createNotificationSendLimiter,
	formatCheckinNotification,
	MAX_NOTIFICATION_BODY_CHARS,
	MAX_NOTIFICATION_DETAIL_CHARS,
	MAX_NOTIFICATION_SUBJECT_CHARS,
	notifyCheckin,
	sendEmail,
} from "./notify.ts"
import { LOG_REDACTED, redactText } from "../util/log.ts"

const enabledSettings = () =>
	Promise.resolve({
		email: { enabled: true, host: "smtp.invalid", to: ["ops@example.com"] },
	})

/** Capture what actually reaches SMTP. */
function recordingTransport() {
	const sent: Array<{ subject: string; text: string }> = []
	return {
		sent,
		transport: {
			sendMail: (mail: { subject?: string; text?: string }) => {
				sent.push({ subject: mail.subject ?? "", text: mail.text ?? "" })
				return Promise.resolve()
			},
			close: () => {},
		},
	}
}

Deno.test("email settings failures are contained as best-effort notification failures", async () => {
	const result = await sendEmail("subject", "body", {
		timeoutMs: 50,
		loadSettings: () => Promise.reject(new Error("KV unavailable")),
	})
	assertEquals(result, false)
})

Deno.test("email deadline covers a stalled settings read", async () => {
	const started = performance.now()
	const result = await sendEmail("subject", "body", {
		timeoutMs: 5,
		loadSettings: () => new Promise(() => {}),
	})
	assertEquals(result, false)
	assertLess(performance.now() - started, 100)
})

Deno.test("email deadline closes a stalled SMTP transport", async () => {
	let closed = 0
	const started = performance.now()
	const result = await sendEmail("subject", "body", {
		timeoutMs: 5,
		loadSettings: enabledSettings,
		transport: {
			sendMail: () => new Promise(() => {}),
			close: () => closed++,
		},
	})
	assertEquals(result, false)
	assertEquals(closed, 1)
	assertLess(performance.now() - started, 100)
})

Deno.test("email send limiter bounds cancellation-ignoring SMTP operations", async () => {
	const limiter = createNotificationSendLimiter(2)
	let sends = 0
	const transport = {
		sendMail: () => {
			sends++
			return new Promise(() => {})
		},
		close: () => {},
	}
	const results = await Promise.all(
		Array.from(
			{ length: 5 },
			(_, index) =>
				sendEmail(`subject-${index}`, "body", {
					timeoutMs: 5,
					loadSettings: enabledSettings,
					transport,
					limiter,
				}),
		),
	)
	assertEquals(results, [false, false, false, false, false])
	assertEquals(sends, 2)
	assertEquals(limiter.snapshot(), { active: 2, rejected: 3 })
})

Deno.test("email send capacity recovers after a late SMTP settlement", async () => {
	const limiter = createNotificationSendLimiter(1)
	let resolveFirst!: () => void
	let sends = 0
	const transport = {
		sendMail: () => {
			sends++
			return sends === 1
				? new Promise<void>((resolve) => resolveFirst = resolve)
				: Promise.resolve()
		},
		close: () => {},
	}
	const options = { timeoutMs: 5, loadSettings: enabledSettings, transport, limiter }
	assertEquals(await sendEmail("first", "body", options), false)
	assertEquals(limiter.snapshot(), { active: 1, rejected: 0 })
	assertEquals(await sendEmail("blocked", "body", options), false)
	assertEquals(limiter.snapshot(), { active: 1, rejected: 1 })

	resolveFirst()
	await new Promise<void>((resolve) => setTimeout(resolve, 0))
	assertEquals(limiter.snapshot(), { active: 0, rejected: 1 })
	assertEquals(await sendEmail("recovered", "body", options), true)
	assertEquals(sends, 2)
	assertEquals(limiter.snapshot(), { active: 0, rejected: 1 })
})

// ---------------------------------------------------------------------------
// Outbound redaction. `CheckinResult.message` is the leading bytes of an
// upstream response body, so it can carry whatever the provider echoed back.
// ---------------------------------------------------------------------------

Deno.test("email body and subject are redacted before reaching SMTP", async () => {
	const { sent, transport } = recordingTransport()
	const result = await sendEmail(
		"签到失败 Bearer abcdef0123456789",
		"upstream said: Authorization: Bearer abcdef0123456789\napi_key=abcdef0123456789\n" +
			"token: abcdef0123456789",
		{ timeoutMs: 1_000, loadSettings: enabledSettings, transport },
	)
	assertEquals(result, true)
	assertEquals(sent.length, 1)
	assertEquals(sent[0].subject.includes("abcdef0123456789"), false)
	assertEquals(sent[0].text.includes("abcdef0123456789"), false)
	assertStringIncludes(sent[0].subject, LOG_REDACTED)
	assertStringIncludes(sent[0].text, LOG_REDACTED)
	// Non-secret context survives so the mail stays actionable.
	assertStringIncludes(sent[0].subject, "签到失败")
	assertStringIncludes(sent[0].text, "upstream said")
})

Deno.test("notifyCheckin redacts a credential echoed in the provider message", async () => {
	const { sent, transport } = recordingTransport()
	// A provider that quotes the request it received back at us.
	const providerMessage =
		'{"error":"invalid_api_key","request":{"headers":{"authorization":"Bearer sk-live_abcdef0123456789"}}}'
	const { subject, text } = formatCheckinNotification("渠道 A", false, providerMessage)
	const result = await sendEmail(subject, text, {
		timeoutMs: 1_000,
		loadSettings: enabledSettings,
		transport,
	})
	assertEquals(result, true)
	assertEquals(sent.length, 1)
	assertEquals(sent[0].text.includes("sk-live_abcdef0123456789"), false)
	assertEquals(sent[0].text.includes("abcdef0123456789"), false)
	assertStringIncludes(sent[0].text, LOG_REDACTED)
	// The parts an operator needs are still there.
	assertStringIncludes(sent[0].text, "渠道: 渠道 A")
	assertStringIncludes(sent[0].subject, "渠道 A")
	assertStringIncludes(sent[0].subject, "❌")
})

Deno.test("notification subject and body are length-capped", async () => {
	const { sent, transport } = recordingTransport()
	await sendEmail("s".repeat(5_000), "b".repeat(50_000), {
		timeoutMs: 1_000,
		loadSettings: enabledSettings,
		transport,
	})
	assertEquals(sent.length, 1)
	// Bounded, with the truncation marker the log format uses.
	assert(
		sent[0].subject.length <= MAX_NOTIFICATION_SUBJECT_CHARS + 32,
		`subject not bounded: ${sent[0].subject.length}`,
	)
	assert(
		sent[0].text.length <= MAX_NOTIFICATION_BODY_CHARS + 32,
		`body not bounded: ${sent[0].text.length}`,
	)
	assertStringIncludes(sent[0].text, "chars)")
})

Deno.test("a verbose provider message cannot crowd out the check-in context", async () => {
	const { sent, transport } = recordingTransport()
	const { subject, text } = formatCheckinNotification("渠道 B", true, "x".repeat(100_000))
	await sendEmail(subject, text, {
		timeoutMs: 1_000,
		loadSettings: enabledSettings,
		transport,
	})
	assertEquals(sent.length, 1)
	assert(sent[0].text.length <= MAX_NOTIFICATION_BODY_CHARS + 32)
	// Per-fragment cap leaves room for the trailing fields.
	assertEquals(sent[0].text.includes("x".repeat(MAX_NOTIFICATION_DETAIL_CHARS + 1)), false)
	assertStringIncludes(sent[0].text, "渠道: 渠道 B")
	assertStringIncludes(sent[0].text, "时间:")
})

Deno.test("a newline in a subject cannot forge an SMTP header", async () => {
	const { sent, transport } = recordingTransport()
	await sendEmail("real subject\r\nBcc: attacker@example.com", "body", {
		timeoutMs: 1_000,
		loadSettings: enabledSettings,
		transport,
	})
	assertEquals(sent.length, 1)
	assertEquals(/[\r\n]/.test(sent[0].subject), false)
	assertStringIncludes(sent[0].subject, "real subject")
})

Deno.test("notifyCheckin masks a cookie the panel echoes back", async () => {
	const { sent, transport } = recordingTransport()
	// The generic HTTP check-in plugin authenticates with a cookie, and
	// `CheckinResult.message` is the leading bytes of the panel's own response.
	const leaks = [
		"Cookie: session=a1b2c3d4e5f6g7h8",
		"Cookie: PHPSESSID=9f8e7d6c5b4a3210zzzz",
		"Cookie: sessionid=abcdef1234567890",
		"Cookie: remember_me=zzzzyyyyxxxxwwww1234",
	]
	const values = [
		"a1b2c3d4e5f6g7h8",
		"9f8e7d6c5b4a3210zzzz",
		"abcdef1234567890",
		"zzzzyyyyxxxxwwww1234",
	]
	for (let i = 0; i < leaks.length; i++) {
		const { subject, text } = formatCheckinNotification("渠道 E", false, `失败: ${leaks[i]}`)
		const ok = await sendEmail(subject, text, {
			timeoutMs: 1_000,
			loadSettings: enabledSettings,
			transport,
		})
		assertEquals(ok, true)
		const mail = sent[sent.length - 1]
		assertEquals(mail.text.includes(values[i]), false, leaks[i])
		assertStringIncludes(mail.text, LOG_REDACTED)
		// Still actionable.
		assertStringIncludes(mail.text, "渠道: 渠道 E")
	}
})

Deno.test("a configured cookie is masked by value even with no key name in the text", async () => {
	const { sent, transport } = recordingTransport()
	// This is the case pattern matching cannot reach: the panel greets the
	// operator with the bare credential and never writes "cookie" or "session"
	// anywhere near it. Email cannot be recalled, so the known value is masked on
	// sight rather than guessed at from the wording.
	const cookie = "session=a1b2c3d4e5f6g7h8"
	const echoed = "欢迎回来 a1b2c3d4e5f6g7h8，今日已签到"
	// Confirm the premise: nothing here looks like a credential to the patterns.
	assertEquals(redactText(echoed), echoed)

	const ok = await notifyCheckin("渠道 F", true, echoed, [cookie, "a1b2c3d4e5f6g7h8"], {
		timeoutMs: 1_000,
		loadSettings: enabledSettings,
		transport,
	})
	assertEquals(ok, true)
	assertEquals(sent.length, 1)
	assertEquals(sent[0].text.includes("a1b2c3d4e5f6g7h8"), false)
	assertStringIncludes(sent[0].text, LOG_REDACTED)
	assertStringIncludes(sent[0].text, "渠道: 渠道 F")
})

Deno.test("exact-value masking survives the per-fragment cap", async () => {
	const { sent, transport } = recordingTransport()
	// The credential sits past the per-fragment cap boundary, where a naive
	// redact-after-truncate would leave its tail in the mail.
	const secret = "a1b2c3d4e5f6g7h8"
	const padded = `${"x".repeat(MAX_NOTIFICATION_DETAIL_CHARS - 8)}${secret} trailing`
	const { subject, text } = formatCheckinNotification("渠道 G", true, padded, new Date(), [
		secret,
	])
	await sendEmail(subject, text, {
		timeoutMs: 1_000,
		loadSettings: enabledSettings,
		transport,
		secrets: [secret],
	})
	assertEquals(sent.length, 1)
	assertEquals(sent[0].text.includes(secret), false)
	// A partial tail is a leak too.
	assertEquals(sent[0].text.includes("c3d4e5f6g7h8"), false)
})

Deno.test("a channel name carrying a credential is masked in the subject", async () => {
	const { sent, transport } = recordingTransport()
	const secret = "a1b2c3d4e5f6g7h8"
	await notifyCheckin(`渠道 ${secret}`, true, "ok", [secret], {
		timeoutMs: 1_000,
		loadSettings: enabledSettings,
		transport,
	})
	assertEquals(sent.length, 1)
	assertEquals(sent[0].subject.includes(secret), false)
	assertEquals(sent[0].text.includes(secret), false)
})

Deno.test("formatCheckinNotification keeps the existing layout and success marker", () => {
	const at = new Date(0)
	const ok = formatCheckinNotification("渠道 C", true, "签到成功，获得 10 点", at)
	assertStringIncludes(ok.subject, "✅ Heimdall 签到 - 渠道 C")
	assertStringIncludes(ok.text, "渠道: 渠道 C")
	assertStringIncludes(ok.text, "结果: 签到成功，获得 10 点")
	assertStringIncludes(ok.text, `时间: ${at.toLocaleString()}`)
	assertStringIncludes(formatCheckinNotification("x", false, "y").subject, "❌")
})

Deno.test("redaction does not disturb the existing deadline behaviour", async () => {
	// A long, secret-bearing body must still be released by the deadline.
	const started = performance.now()
	const { subject, text } = formatCheckinNotification(
		"渠道 D",
		false,
		`Bearer ${"a".repeat(20_000)}`,
	)
	const result = await sendEmail(subject, text, {
		timeoutMs: 5,
		loadSettings: enabledSettings,
		transport: { sendMail: () => new Promise(() => {}), close: () => {} },
	})
	assertEquals(result, false)
	assertLess(performance.now() - started, 200)
})
