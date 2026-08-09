/** Whether an upstream error describes a transient quota admission refusal. */
export function isRateLimitErrorMessage(message: string): boolean {
	const text = String(message || "").trim().toLowerCase()
	return /rate[_ -]?limit/.test(text) || text.includes("too many requests") ||
		/quota (?:is )?(?:exceeded|exhausted)/.test(text) || text.includes("限流") ||
		text.includes("请求过于频繁") || text.includes("额度已用尽")
}
