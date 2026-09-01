import {
	IMAGE_RATE_LIMIT_BASE_DELAY_MS,
	IMAGE_RATE_LIMIT_MAX_DELAY_MS,
	IMAGE_RATE_LIMIT_MAX_RETRIES,
	IMAGE_RATE_LIMIT_MAX_TOTAL_WAIT_MS,
} from "../config/constants.ts"
import { parseRetryAfter } from "../proxy/rate-limit.ts"

/** HTTP statuses that may represent a pre-execution model or endpoint refusal. */
const PRE_EXECUTION_REFUSAL_STATUSES = new Set([400, 404, 405, 415, 422])

/** Stable structured codes accepted as proof that image execution did not start. */
const PRE_EXECUTION_REFUSAL_CODES = new Set([
	"endpoint_not_found",
	"invalid_endpoint",
	"method_not_allowed",
	"model_not_found",
	"model_not_supported",
	"unsupported_endpoint",
	"unsupported_media_type",
	"unsupported_model",
	"unsupported_request_shape",
])

function record(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? value as Record<string, unknown>
		: undefined
}

function normalizedToken(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined
	const token = value.trim().toLowerCase().replaceAll("-", "_").replaceAll(" ", "_")
	return token || undefined
}

/**
 * Return true only when a structured response explicitly says the selected image
 * model or endpoint rejected the request before execution. Prose, policy errors,
 * WAF pages, gateway failures and ambiguous client errors are never sufficient.
 */
export function isDefinitiveImagePreExecutionRefusal(
	status: number,
	payload: unknown,
): boolean {
	if (!PRE_EXECUTION_REFUSAL_STATUSES.has(status)) return false
	const root = record(payload)
	if (!root) return false
	const error = record(root.error)
	const response = record(root.response)
	const responseError = record(response?.error)
	const structured = [root, error, responseError].filter(
		(value): value is Record<string, unknown> => value !== undefined,
	)

	for (const item of structured) {
		for (const key of ["code", "type", "reason"]) {
			const token = normalizedToken(item[key])
			if (token && PRE_EXECUTION_REFUSAL_CODES.has(token)) return true
		}
		const phase = normalizedToken(item.phase ?? item.stage)
		const rejected = item.rejected === true || item.accepted === false
		if (
			rejected && (phase === "admission" || phase === "validation" || phase === "pre_execution")
		) {
			return true
		}
	}
	return false
}

export interface ImageAttemptBudgetSnapshot {
	attempts: number
	remainingAttempts: number
	waitedMs: number
	remainingWaitMs: number
}

/**
 * Shared budget for request-shape compatibility retries, same-model 429 retries,
 * and candidate switching. Every upstream request consumes one attempt.
 */
export class ImageAttemptBudget {
	#attempts = 0
	#waitedMs = 0

	constructor(
		readonly maxAttempts: number,
		readonly maxTotalWaitMs = IMAGE_RATE_LIMIT_MAX_TOTAL_WAIT_MS,
		readonly maxSingleWaitMs = IMAGE_RATE_LIMIT_MAX_DELAY_MS,
	) {
		if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
			throw new RangeError("maxAttempts must be a positive integer")
		}
	}

	consumeAttempt(): void {
		if (this.#attempts >= this.maxAttempts) throw new ImageAttemptBudgetExhaustedError()
		this.#attempts++
	}

	canAttempt(): boolean {
		return this.#attempts < this.maxAttempts
	}

	requestedRetryDelay(header: string | null, retryIndex: number, now = Date.now()): number {
		const named = parseRetryAfter(header, now)
		const exponential = IMAGE_RATE_LIMIT_BASE_DELAY_MS * 2 ** retryIndex
		const requested = named ?? exponential
		const remaining = this.maxTotalWaitMs - this.#waitedMs
		if (requested > this.maxSingleWaitMs || requested > remaining) {
			throw new ImageRetryAfterBudgetExceededError(requested, now + requested)
		}
		return requested
	}

	async wait(delayMs: number, signal?: AbortSignal): Promise<void> {
		if (signal?.aborted) throw new DOMException("Aborted", "AbortError")
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => {
				signal?.removeEventListener("abort", abort)
				resolve()
			}, delayMs)
			const abort = () => {
				clearTimeout(timer)
				reject(new DOMException("Aborted", "AbortError"))
			}
			signal?.addEventListener("abort", abort, { once: true })
		})
		this.#waitedMs += delayMs
	}

	snapshot(): ImageAttemptBudgetSnapshot {
		return {
			attempts: this.#attempts,
			remainingAttempts: Math.max(0, this.maxAttempts - this.#attempts),
			waitedMs: this.#waitedMs,
			remainingWaitMs: Math.max(0, this.maxTotalWaitMs - this.#waitedMs),
		}
	}
}

export class ImageAttemptBudgetExhaustedError extends Error {
	constructor() {
		super("image generation attempt budget exhausted")
		this.name = "ImageAttemptBudgetExhaustedError"
	}
}

export class ImageRetryAfterBudgetExceededError extends Error {
	constructor(readonly retryAfterMs: number, readonly retryAt: number) {
		super("image generation rate limit exceeds the safe retry budget")
		this.name = "ImageRetryAfterBudgetExceededError"
	}
}

/** Maximum same-model retry count retained for callers constructing a total bound. */
export const IMAGE_RATE_LIMIT_RETRY_LIMIT = IMAGE_RATE_LIMIT_MAX_RETRIES
