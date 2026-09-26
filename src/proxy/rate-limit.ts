import { MAX_BACKOFF_MS } from "../config/constants.ts"
import type { RateLimitSnapshot, RateLimitWindow } from "../types/stats.ts"
import type { WireProtocol } from "../types/protocol.ts"

const DURATION_UNIT_MS: Record<string, number> = {
	ms: 1,
	s: 1_000,
	m: 60_000,
	h: 3_600_000,
	d: 86_400_000,
}

function finiteNonNegative(value: string | null): number | undefined {
	if (value === null || value.trim() === "") return undefined
	const parsed = Number(value)
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
}

function parseDurationMs(value: string): number | undefined {
	const input = value.trim().toLowerCase()
	if (!input) return undefined
	const part = /(\d+(?:\.\d+)?)(ms|s|m|h|d)/gy
	let total = 0
	let offset = 0
	while (offset < input.length) {
		part.lastIndex = offset
		const match = part.exec(input)
		if (!match || match.index !== offset) return undefined
		total += Number(match[1]) * DURATION_UNIT_MS[match[2]]
		offset = part.lastIndex
	}
	return Number.isFinite(total) ? total : undefined
}

/** Parse a provider reset value into an epoch timestamp, bounded for routing use. */
export function parseRateLimitReset(value: string | null, now = Date.now()): number | undefined {
	if (value === null || !value.trim()) return undefined
	const input = value.trim()
	const durationMs = parseDurationMs(input)
	if (durationMs !== undefined) return now + Math.min(durationMs, MAX_BACKOFF_MS)

	const numeric = Number(input)
	let timestamp: number | undefined
	if (Number.isFinite(numeric) && numeric >= 0) {
		if (numeric >= 1_000_000_000_000) timestamp = numeric
		else if (numeric >= 1_000_000_000) timestamp = numeric * 1_000
		else timestamp = now + numeric * 1_000
	} else {
		const parsed = Date.parse(input)
		if (!Number.isNaN(parsed)) timestamp = parsed
	}
	if (timestamp === undefined) return undefined
	return Math.max(now, Math.min(timestamp, now + MAX_BACKOFF_MS))
}

export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
	if (!value || !value.trim()) return undefined
	const secs = Number(value)
	if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1_000, MAX_BACKOFF_MS)
	const timestamp = Date.parse(value)
	if (Number.isNaN(timestamp)) return undefined
	return Math.min(MAX_BACKOFF_MS, Math.max(0, timestamp - now))
}

function readWindow(
	headers: Headers,
	fields: { limit: string; remaining: string; reset: string },
	now: number,
): RateLimitWindow | undefined {
	const limit = finiteNonNegative(headers.get(fields.limit))
	const remaining = finiteNonNegative(headers.get(fields.remaining))
	const resetAt = parseRateLimitReset(headers.get(fields.reset), now)
	if (limit === undefined && remaining === undefined && resetAt === undefined) return undefined
	return { limit, remaining, resetAt }
}

/** Normalize the common OpenAI and Anthropic request/token quota headers. */
export function parseProviderRateLimit(
	headers: Headers,
	provider: WireProtocol,
	now = Date.now(),
): RateLimitSnapshot | undefined {
	const requests = provider === "openai"
		? readWindow(headers, {
			limit: "x-ratelimit-limit-requests",
			remaining: "x-ratelimit-remaining-requests",
			reset: "x-ratelimit-reset-requests",
		}, now)
		: readWindow(headers, {
			limit: "anthropic-ratelimit-requests-limit",
			remaining: "anthropic-ratelimit-requests-remaining",
			reset: "anthropic-ratelimit-requests-reset",
		}, now)
	const tokens = provider === "openai"
		? readWindow(headers, {
			limit: "x-ratelimit-limit-tokens",
			remaining: "x-ratelimit-remaining-tokens",
			reset: "x-ratelimit-reset-tokens",
		}, now)
		: readWindow(headers, {
			limit: "anthropic-ratelimit-tokens-limit",
			remaining: "anthropic-ratelimit-tokens-remaining",
			reset: "anthropic-ratelimit-tokens-reset",
		}, now)
	if (!requests && !tokens) return undefined
	return { provider, observedAt: now, requests, tokens }
}

/**
 * Derive a cooldown from reset windows when Retry-After is absent. If multiple
 * dimensions are exhausted, all must reset; otherwise use the earliest known
 * window because the provider did not identify the limiting dimension.
 */
export function retryAfterFromRateLimit(
	rateLimit: RateLimitSnapshot | undefined,
	now = Date.now(),
): number | undefined {
	if (!rateLimit) return undefined
	const windows = [rateLimit.requests, rateLimit.tokens].filter(
		(window): window is RateLimitWindow => window?.resetAt !== undefined,
	)
	if (windows.length === 0) return undefined
	const exhausted = windows.filter((window) => window.remaining === 0)
	const resetAt = exhausted.length > 0
		? Math.max(...exhausted.map((window) => window.resetAt!))
		: Math.min(...windows.map((window) => window.resetAt!))
	return Math.min(MAX_BACKOFF_MS, Math.max(0, resetAt - now))
}

export function inspectProviderRateLimit(
	headers: Headers,
	provider: WireProtocol,
	now = Date.now(),
	options: { deriveRetryFromReset?: boolean } = {},
): { rateLimit?: RateLimitSnapshot; retryAfterMs?: number } {
	const rateLimit = parseProviderRateLimit(headers, provider, now)
	const retryAfterMs = parseRetryAfter(headers.get("retry-after"), now) ??
		(options.deriveRetryFromReset === false
			? undefined
			: retryAfterFromRateLimit(rateLimit, now))
	return { rateLimit, retryAfterMs }
}
