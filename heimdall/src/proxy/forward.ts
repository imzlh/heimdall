import type { ResolvedRoute } from "../types/channel.ts"
import type { Usage } from "../types/stats.ts"
import type { InboundRequest } from "./request.ts"
import type { AttemptOutcome } from "./attempt.ts"
import { MAX_TOTAL_ATTEMPTS, MAX_UPSTREAM_ATTEMPTS } from "../config/constants.ts"
import { getConverter } from "../core/convert/index.ts"
import { getStreamConverter } from "../core/convert/stream.ts"
import { convertStream } from "../streaming/convert.ts"
import { relayWithUsage } from "../streaming/pump.ts"
import { extractUsageFromPayload } from "../streaming/usage.ts"
import { recordFailure, recordSuccess } from "../router/health.ts"
import { selectCandidates } from "../router/selector.ts"
import { runAttempt } from "./attempt.ts"
import { log } from "../util/log.ts"

/**
 * Inference forwarding orchestrator.
 *
 * Responsibilities kept here (and ONLY here): candidate iteration with the
 * global attempt budget, health transitions on each outcome, and assembling the
 * client response (delegating conversion + streaming to their own modules). The
 * actual HTTP exchange lives in `attempt.ts`; this is deliberately not the
 * legacy 300-line god function.
 */

export interface ForwardOutcome {
	channelId: string
	channelName: string
	requestedModel: string
	upstreamProtocol: "openai" | "anthropic"
	stream: boolean
	usage?: Usage
}

export interface ForwardHooks {
	/** Invoked once the result is known (non-stream: immediately; stream: on completion). */
	onResult?: (outcome: ForwardOutcome) => void | Promise<void>
}

function jsonResponse(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	})
}

function sseHeaders(): HeadersInit {
	return {
		"content-type": "text/event-stream; charset=utf-8",
		"cache-control": "no-cache",
		"connection": "keep-alive",
	}
}

function safeJson(text: string): unknown {
	try {
		return JSON.parse(text)
	} catch {
		return undefined
	}
}

async function buildSuccess(
	inbound: InboundRequest,
	route: ResolvedRoute,
	outcome: Extract<AttemptOutcome, { kind: "success" }>,
	hooks: ForwardHooks,
): Promise<Response> {
	const base: ForwardOutcome = {
		channelId: route.channel.id,
		channelName: route.channel.name,
		requestedModel: inbound.model ?? "",
		upstreamProtocol: route.upstreamProtocol,
		stream: outcome.stream,
	}

	if (outcome.stream) {
		if (!outcome.response.body) {
			return jsonResponse(502, { error: "upstream returned empty stream" })
		}
		const callbacks = {
			onComplete: (usage: Usage | undefined) => hooks.onResult?.({ ...base, usage }),
			onError: (err: unknown) =>
				log.warn("stream relay error", { channel: route.channel.id, error: String(err) }),
		}
		const streamConverter = route.requiresConversion
			? getStreamConverter(inbound.endpoint, outcome.target)
			: null
		const out = streamConverter
			? convertStream(outcome.response.body, streamConverter, callbacks)
			: relayWithUsage(outcome.response.body, callbacks)
		return new Response(out, { status: 200, headers: sseHeaders() })
	}

	// Non-streaming: buffer, convert if needed, sniff usage.
	const text = await outcome.response.text()
	const data = safeJson(text)
	let outText = text
	if (route.requiresConversion && data !== undefined) {
		const converter = getConverter(inbound.endpoint, outcome.target)
		if (converter) outText = JSON.stringify(converter.convertResponse(data))
	}
	await hooks.onResult?.({ ...base, usage: extractUsageFromPayload(data) })
	return new Response(outText, {
		status: outcome.response.status,
		headers: { "content-type": "application/json" },
	})
}

/** Route an inbound inference request through the best available channel(s). */
export async function forwardInference(
	inbound: InboundRequest,
	hooks: ForwardHooks = {},
): Promise<Response> {
	if (!inbound.model) {
		return jsonResponse(400, { error: "missing or invalid 'model' in request body" })
	}

	const tried = new Set<string>()
	const notes: string[] = []
	let fallback: Response | null = null
	let attempts = 0
	let total = 0

	while (attempts < MAX_UPSTREAM_ATTEMPTS && total < MAX_TOTAL_ATTEMPTS) {
		total++
		// Re-select each round so health changes (cooldowns) take effect.
		const candidates = await selectCandidates(inbound.endpoint, inbound.model)
		const next = candidates.find((c) => !tried.has(c.route.channel.id))
		if (!next) break
		tried.add(next.route.channel.id)
		attempts++

		const outcome = await runAttempt(inbound, next.route)
		if (outcome.kind === "switch") {
			await recordFailure(next.route.channel, outcome.failure)
			notes.push(`${next.route.channel.id}:${outcome.failure.status ?? "net"}`)
			continue
		}
		if (outcome.kind === "client_error") {
			// Client's fault: don't penalize the channel. Keep the first such response
			// as a fallback and try other channels in case another accepts it.
			if (!fallback) fallback = outcome.response
			else await outcome.response.body?.cancel().catch(() => {})
			notes.push(`${next.route.channel.id}:${outcome.status}`)
			continue
		}
		await recordSuccess(next.route.channel.id)
		return buildSuccess(inbound, next.route, outcome, hooks)
	}

	if (fallback) return fallback
	log.warn("no available upstream", { model: inbound.model, tried: notes })
	return jsonResponse(503, { error: "no available upstream", model: inbound.model, tried: notes })
}
