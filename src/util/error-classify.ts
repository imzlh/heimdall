/**
 * Classification of an upstream failure's *text*: is this a quota refusal, and
 * is it transient enough to retry in place?
 *
 * Both predicates read a message string rather than a status code, a header set
 * or a `Response`, because that is all their callers still have. By the time a
 * chat run has failed, the only surviving trace of why is the prose persisted
 * on the run's terminal error part; the live exchange is long gone.
 * `store/chat.ts::startChatContinueTurn` has to decide from that text alone
 * whether a failed reply may be resumed, and that is why these live in `util/`
 * and not under `chat/`: a storage module may legitimately import a shared
 * predicate from here, but it must not reach up into a product feature, and
 * these two predicates were the only thing it wanted from there.
 *
 * Heuristics over prose, deliberately — including the Chinese phrasings that
 * relay upstreams emit. Structured provider signals belong elsewhere and stay
 * there: `proxy/rate-limit.ts` reads real 429 / limit response headers, and
 * `proxy/attempt.ts` classifies a live exchange by status. Nothing in this
 * module limits anything; it only reads what a failure said about itself.
 */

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
