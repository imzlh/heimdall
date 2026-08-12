/** Whether an upstream error describes a transient quota admission refusal. */
export function isRateLimitErrorMessage(message: string): boolean {
	const text = String(message || "").trim().toLowerCase()
	return /rate[_ -]?limit/.test(text) || text.includes("too many requests") ||
		/quota (?:is )?(?:exceeded|exhausted)/.test(text) || text.includes("限流") ||
		text.includes("请求过于频繁") || text.includes("额度已用尽")
}

/** Whether an upstream failure is transient enough to offer an in-place retry. */
export function isTransientErrorMessage(message: string): boolean {
	const text = String(message || "").trim().toLowerCase()
	return text.includes("temporarily unavailable") || text.includes("service unavailable") ||
		text.includes("bad gateway") || text.includes("gateway timeout") ||
		/\bhttp(?: error)? 50[234]\b/.test(text) ||
		(text.includes("upstream stream error") &&
			(text.includes("timeout") || text.includes("network") || text.includes("fetch failed")))
}
