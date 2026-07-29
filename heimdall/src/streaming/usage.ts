import type { Usage } from "../types/stats.ts"
import { SseParser } from "./sse.ts"

/**
 * Usage extraction from streamed and non-streamed bodies.
 *
 * Accepts both OpenAI (`prompt_tokens`/`completion_tokens`) and Anthropic
 * (`input_tokens`/`output_tokens`) shapes, and the various places usage hides
 * inside SSE payloads (top-level, `response.usage`, `message.usage`,
 * `delta.usage`).
 */

function num(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

export function normalizeUsage(raw: Record<string, unknown>): Usage | undefined {
	const promptTokens = num(raw.prompt_tokens) ?? num(raw.input_tokens) ?? 0
	const completionTokens = num(raw.completion_tokens) ?? num(raw.output_tokens) ?? 0
	const totalTokens = num(raw.total_tokens) ?? promptTokens + completionTokens
	if (promptTokens === 0 && completionTokens === 0 && totalTokens === 0) return undefined
	return { promptTokens, completionTokens, totalTokens }
}

/**
 * Merge two usage readings. Streamed usage arrives incrementally (Anthropic
 * emits input at `message_start` and cumulative output at `message_delta`), so
 * we take the max of each field rather than summing.
 */
export function mergeUsage(
	current: Usage | undefined,
	next: Usage | undefined,
): Usage | undefined {
	if (!next) return current
	if (!current) return next
	const promptTokens = Math.max(current.promptTokens, next.promptTokens)
	const completionTokens = Math.max(current.completionTokens, next.completionTokens)
	const totalTokens = Math.max(
		current.totalTokens,
		next.totalTokens,
		promptTokens + completionTokens,
	)
	return { promptTokens, completionTokens, totalTokens }
}

export function extractUsageFromPayload(payload: unknown): Usage | undefined {
	if (!payload || typeof payload !== "object") return undefined
	const record = payload as Record<string, unknown>
	const nested = (key: string): Record<string, unknown> | undefined => {
		const v = record[key]
		return v && typeof v === "object" ? (v as Record<string, unknown>) : undefined
	}
	const rawUsage = record.usage ??
		nested("response")?.usage ??
		record["x-usage"] ??
		nested("message")?.usage ??
		nested("delta")?.usage
	if (!rawUsage || typeof rawUsage !== "object") return undefined
	return normalizeUsage(rawUsage as Record<string, unknown>)
}

/**
 * Tracks usage across an SSE stream. Feed decoded text; call `finish()` at the
 * end to process the residual buffered frame (the legacy tail-frame bug fix).
 */
export class SseUsageTracker {
	private parser = new SseParser()
	usage: Usage | undefined

	feed(text: string): void {
		for (const ev of this.parser.push(text)) this.consume(ev.data)
	}

	finish(): Usage | undefined {
		const ev = this.parser.flush()
		if (ev) this.consume(ev.data)
		return this.usage
	}

	private consume(data: string): void {
		const payload = data.trim()
		if (!payload || payload === "[DONE]") return
		try {
			this.usage = mergeUsage(this.usage, extractUsageFromPayload(JSON.parse(payload)))
		} catch {
			// ignore malformed frame
		}
	}
}

/** Parse usage from a complete (non-streamed) JSON body string. */
export function extractUsageFromJson(body: string): Usage | undefined {
	try {
		const json = JSON.parse(body) as Record<string, unknown>
		const usage = (json.usage ?? json["x-usage"]) as Record<string, unknown> | undefined
		if (!usage || typeof usage !== "object") return undefined
		return normalizeUsage(usage)
	} catch {
		return undefined
	}
}
