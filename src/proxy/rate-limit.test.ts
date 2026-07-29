import { assertEquals } from "@std/assert"
import { MAX_BACKOFF_MS } from "../config/constants.ts"
import {
	inspectProviderRateLimit,
	parseProviderRateLimit,
	parseRateLimitReset,
	retryAfterFromRateLimit,
} from "./rate-limit.ts"

Deno.test("OpenAI quota durations are normalized and exhausted windows drive retry", () => {
	const now = 1_700_000_000_000
	const headers = new Headers({
		"x-ratelimit-limit-requests": "60",
		"x-ratelimit-remaining-requests": "0",
		"x-ratelimit-reset-requests": "1s",
		"x-ratelimit-limit-tokens": "150000",
		"x-ratelimit-remaining-tokens": "0",
		"x-ratelimit-reset-tokens": "6m0s",
	})
	const rateLimit = parseProviderRateLimit(headers, "openai", now)
	assertEquals(rateLimit, {
		provider: "openai",
		observedAt: now,
		requests: { limit: 60, remaining: 0, resetAt: now + 1_000 },
		tokens: { limit: 150_000, remaining: 0, resetAt: now + 360_000 },
	})
	assertEquals(retryAfterFromRateLimit(rateLimit, now), 360_000)
})

Deno.test("Anthropic RFC3339 resets are used when Retry-After is absent", () => {
	const now = Date.parse("2026-07-22T10:00:00Z")
	const headers = new Headers({
		"anthropic-ratelimit-requests-limit": "1000",
		"anthropic-ratelimit-requests-remaining": "0",
		"anthropic-ratelimit-requests-reset": "2026-07-22T10:00:12Z",
	})
	assertEquals(inspectProviderRateLimit(headers, "anthropic", now), {
		rateLimit: {
			provider: "anthropic",
			observedAt: now,
			requests: { limit: 1000, remaining: 0, resetAt: now + 12_000 },
			tokens: undefined,
		},
		retryAfterMs: 12_000,
	})
})

Deno.test("standard Retry-After wins and malformed provider values are ignored", () => {
	const now = 1_700_000_000_000
	const headers = new Headers({
		"retry-after": "7",
		"x-ratelimit-remaining-requests": "NaN",
		"x-ratelimit-reset-requests": "1s",
	})
	assertEquals(inspectProviderRateLimit(headers, "openai", now).retryAfterMs, 7_000)
	assertEquals(parseRateLimitReset("not-a-reset", now), undefined)
	assertEquals(parseRateLimitReset("90m", now), now + MAX_BACKOFF_MS)
	assertEquals(
		inspectProviderRateLimit(headers, "openai", now, { deriveRetryFromReset: false })
			.retryAfterMs,
		7_000,
	)
	const resetOnly = new Headers({ "x-ratelimit-reset-requests": "1s" })
	assertEquals(
		inspectProviderRateLimit(resetOnly, "openai", now, { deriveRetryFromReset: false })
			.retryAfterMs,
		undefined,
	)
})
