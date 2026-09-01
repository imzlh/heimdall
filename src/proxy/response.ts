import type { ResolvedRoute } from "../types/channel.ts"
import type { Usage } from "../types/stats.ts"
import type { InboundRequest } from "./request.ts"
import type { AttemptOutcome } from "./attempt.ts"
import type { ForwardHooks, ForwardOptions, ForwardOutcome } from "./forward.ts"
import { MAX_NONSTREAM_RESPONSE_BYTES, NONSTREAM_RESPONSE_TIMEOUT_MS } from "../config/constants.ts"
import { getConverter } from "../core/convert/index.ts"
import { getStreamConverter } from "../core/convert/stream.ts"
import { convertStream } from "../streaming/convert.ts"
import { type RelayEndReason, relayFramedWithUsage } from "../streaming/pump.ts"
import { providerErrorFromSseEvent } from "../streaming/sse.ts"
import { extractUsageFromPayload } from "../streaming/usage.ts"
import { recordFailure, recordSuccess } from "../router/health.ts"
import { boundText, log, redactText } from "../util/log.ts"
import { BodyTooLargeError, readResponseBody } from "../util/http.ts"
import {
	expectedArrayField,
	gatewayErrorResponse,
	hasValidResultItemShape,
	isJsonObject,
	isNegativeProviderWrapper,
	loggableUpstreamCode,
	loggableUpstreamReason,
	MAX_LOGGED_UPSTREAM_CHARS,
	providerEnvelopeResponse,
	providerMessageFromPayload,
	retryableProviderErrorStatus,
	safeJson,
	safeProviderMessage,
	sseHeaders,
} from "./errors.ts"
import { bestEffortHealthUpdate, fireAndForgetHealthUpdate } from "./health-sink.ts"

/**
 * Turning ONE successful upstream exchange into the client's response: relay or
 * convert the stream, or buffer and validate the non-streaming JSON shape, and
 * write the health transition plus terminal outcome that result deserves.
 *
 * It knows nothing about candidates, attempt budgets or failover — `forward.ts`
 * owns the loop, and the one verdict this module cannot make alone
 * (`IncompatibleResponse`) is handed back for it to decide. Framing and usage
 * sniffing belong to `streaming/`, protocol translation to `core/convert/`.
 */

export async function notifyResult(hooks: ForwardHooks, outcome: ForwardOutcome): Promise<void> {
	try {
		await hooks.onResult?.(outcome)
	} catch (err) {
		log.warn("forward result hook failed", { error: String(err) })
	}
}

/**
 * A candidate answered HTTP 200 with a body that is not a completion at all.
 *
 * Held as a fallback rather than returned immediately: a retired relay that
 * replies `{"code":0,"msg":"该接口未接入…"}` to every request would otherwise fail
 * the whole request even when a healthy sibling was ranked right behind it.
 * Returned only if no other candidate serves the request.
 */
export interface IncompatibleResponse {
	response: Response
	route: ResolvedRoute
	base: ForwardOutcome
}

export async function buildSuccess(
	inbound: InboundRequest,
	route: ResolvedRoute,
	outcome: Extract<AttemptOutcome, { kind: "success" }>,
	hooks: ForwardHooks,
	options: ForwardOptions,
): Promise<Response | IncompatibleResponse> {
	const base: ForwardOutcome = {
		channelId: route.channel.id,
		channelName: route.channel.name,
		requestedModel: inbound.model ?? "",
		upstreamProtocol: route.upstreamProtocol,
		stream: outcome.stream,
		status: outcome.response.status,
		terminal: "success",
	}

	if (outcome.stream) {
		if (!outcome.response.body) {
			await outcome.cleanup?.()
			await bestEffortHealthUpdate(
				() =>
					recordFailure(
						route.channel,
						{ error: "upstream returned empty stream", rateLimit: outcome.rateLimit },
						{ protocol: route.upstreamProtocol },
					),
				{ channel: route.channel.id, transition: "failure", reason: "empty_stream" },
			)
			await notifyResult(hooks, {
				...base,
				status: 502,
				terminal: "upstream_error",
			})
			return gatewayErrorResponse(inbound, 502, "upstream returned empty stream")
		}
		const callbacks = {
			onComplete: async (usage: Usage | undefined, reason: RelayEndReason) => {
				try {
					if (reason === "complete") {
						// Nothing after this depends on the write; do not delay the stream tail.
						fireAndForgetHealthUpdate(
							() =>
								recordSuccess(route.channel, {
									protocol: route.upstreamProtocol,
									rateLimit: outcome.rateLimit,
								}),
							{ channel: route.channel.id, transition: "success", reason: "stream_complete" },
						)
					} else if (reason === "error") {
						await bestEffortHealthUpdate(
							() =>
								recordFailure(
									route.channel,
									{ error: "upstream stream failed", rateLimit: outcome.rateLimit },
									{ protocol: route.upstreamProtocol },
								),
							{ channel: route.channel.id, transition: "failure", reason: "stream_error" },
						)
					}
					await notifyResult(hooks, {
						...base,
						usage,
						status: reason === "complete" ? 200 : reason === "cancel" ? 499 : 502,
						terminal: reason === "complete"
							? "success"
							: reason === "cancel"
							? "client_cancel"
							: "upstream_error",
					})
				} finally {
					await outcome.cleanup?.()
				}
			},
			onError: (err: unknown) =>
				log.warn("stream relay error", { channel: route.channel.id, error: String(err) }),
		}
		// Response frames flow from the selected upstream endpoint back to the
		// client's inbound endpoint, the reverse of request conversion.
		const streamConverter = route.requiresConversion
			? getStreamConverter(outcome.target, inbound.endpoint)
			: null
		const out = streamConverter
			? convertStream(
				outcome.response.body,
				streamConverter,
				callbacks,
				undefined,
				outcome.framing,
				options.signal,
			)
			: relayFramedWithUsage(
				outcome.response.body,
				callbacks,
				outcome.framing,
				undefined,
				options.signal,
			)
		return new Response(out, { status: 200, headers: sseHeaders() })
	}

	// Non-streaming: buffer, convert if needed, sniff usage.
	let bytes: Uint8Array
	try {
		bytes = await readResponseBody(
			outcome.response,
			MAX_NONSTREAM_RESPONSE_BYTES,
			NONSTREAM_RESPONSE_TIMEOUT_MS,
			options.signal,
		)
	} catch (err) {
		await outcome.cleanup?.()
		if (options.signal?.aborted) {
			await notifyResult(hooks, {
				...base,
				status: 499,
				terminal: "client_cancel",
			})
			return gatewayErrorResponse(inbound, 499, "client cancelled request")
		}
		await bestEffortHealthUpdate(
			() =>
				recordFailure(
					route.channel,
					{ error: String(err), rateLimit: outcome.rateLimit },
					{ protocol: route.upstreamProtocol },
				),
			{ channel: route.channel.id, transition: "failure", reason: "response_read" },
		)
		const status = err instanceof BodyTooLargeError ? 502 : 502
		await notifyResult(hooks, {
			...base,
			status,
			terminal: "upstream_error",
		})
		if (err instanceof BodyTooLargeError) {
			return gatewayErrorResponse(inbound, 502, "upstream response exceeded gateway limit")
		}
		return gatewayErrorResponse(inbound, 502, "failed to read upstream response")
	}
	// The complete response proves the provider has consumed every referenced
	// file. Delete temporary uploads before parsing the result; all return paths
	// below are then leak-free without duplicating cleanup logic.
	await outcome.cleanup?.()
	if (bytes.byteLength === 0) {
		await bestEffortHealthUpdate(
			() =>
				recordFailure(
					route.channel,
					{ error: "upstream returned an empty response", rateLimit: outcome.rateLimit },
					{ protocol: route.upstreamProtocol },
				),
			{ channel: route.channel.id, transition: "failure", reason: "empty_response" },
		)
		await notifyResult(hooks, {
			...base,
			status: 502,
			terminal: "upstream_error",
		})
		return gatewayErrorResponse(inbound, 502, "upstream returned an empty response")
	}
	const text = new TextDecoder().decode(bytes)
	const data = safeJson(text)
	const providerError = providerErrorFromSseEvent({ data: text })
	const negativeWrapper = isJsonObject(data) && isNegativeProviderWrapper(data)
	if (providerError || negativeWrapper) {
		const message = safeProviderMessage(
			providerMessageFromPayload(data) ?? providerError?.providerMessage ?? "",
			route.channel.apiKey,
			"upstream reported an error",
		)
		// The provider has already returned a complete HTTP 200 body. Unknown errors
		// are ambiguous and must not replay a potentially billable generation. A
		// machine-readable admission rejection (rate limit/overload) is the narrow
		// exception: it proves no generation ran and can try a healthy sibling just
		// like the same payload paired with a real HTTP 429/503 status.
		const providerAdmissionStatus = isJsonObject(data)
			? retryableProviderErrorStatus(data)
			: undefined
		const retryableAdmissionRejection = inbound.endpoint !== "openai.images" &&
			providerAdmissionStatus !== undefined &&
			extractUsageFromPayload(data) === undefined
		await bestEffortHealthUpdate(
			() =>
				recordFailure(
					route.channel,
					{ status: providerAdmissionStatus, error: message, rateLimit: outcome.rateLimit },
					{ protocol: route.upstreamProtocol },
				),
			{ channel: route.channel.id, transition: "failure", reason: "error_envelope" },
		)
		if (retryableAdmissionRejection) {
			return {
				response: providerEnvelopeResponse(inbound, 502, message),
				route,
				base: { ...base, status: 502, terminal: "upstream_error" },
			}
		}
		await notifyResult(hooks, {
			...base,
			status: 502,
			terminal: "upstream_error",
		})
		return providerEnvelopeResponse(inbound, 502, message)
	}
	if (!isJsonObject(data)) {
		// Say what actually arrived. A body that will not parse as a JSON object is
		// the one failure the operator cannot diagnose from the message alone: an
		// HTML error page, a top-level array, and raw binary all read identically as
		// "invalid JSON". On a paid endpoint the request has already been charged by
		// the time this runs, so the body is the only evidence of what was bought.
		// Bounded and redacted, because this is an untrusted body.
		log.warn("upstream response did not parse as a JSON object", {
			channel: route.channel.id,
			endpoint: outcome.target,
			contentType: outcome.response.headers.get("content-type") ?? "(none)",
			bytes: bytes.byteLength,
			// `null` and `[…]` are valid JSON but not objects; naming the parsed shape
			// separates those from a body that is not JSON at all.
			parsed: data === undefined ? "unparseable" : Array.isArray(data) ? "array" : typeof data,
			// A binary body decodes to replacement characters, which say nothing. The
			// leading bytes identify it: an image relay that answers an image request
			// with the picture itself rather than a JSON envelope is indistinguishable
			// from a broken one without them.
			leadingBytes: [...bytes.subarray(0, 12)].map((byte) => byte.toString(16).padStart(2, "0"))
				.join(" "),
			preview: boundText(redactText(text), MAX_LOGGED_UPSTREAM_CHARS),
		})
		await bestEffortHealthUpdate(
			() =>
				recordFailure(
					route.channel,
					{ error: "upstream returned invalid JSON", rateLimit: outcome.rateLimit },
					{ protocol: route.upstreamProtocol },
				),
			{ channel: route.channel.id, transition: "failure", reason: "invalid_json_response" },
		)
		await notifyResult(hooks, {
			...base,
			status: 502,
			terminal: "upstream_error",
		})
		return gatewayErrorResponse(inbound, 502, "upstream returned an invalid JSON response")
	}
	const requiredArray = expectedArrayField(outcome.target)
	const resultArray = requiredArray === undefined ? undefined : data[requiredArray]
	const invalidResultItems = Array.isArray(resultArray) && resultArray.length > 0 &&
		!resultArray.every((item) =>
			isJsonObject(item) && hasValidResultItemShape(outcome.target, item)
		)
	const invalidResultArray = requiredArray !== undefined &&
		(!Array.isArray(resultArray) || resultArray.length === 0 ||
			invalidResultItems)
	if (invalidResultArray) {
		// Log what the upstream actually said. An upstream that answers HTTP 200
		// with a status envelope instead of a completion usually explains itself in
		// that body — one returned `{"code":0,"msg":"该接口未接入…"}` — and without it
		// the operator sees only "incompatible response" and has nothing to act on.
		// Bounded and redacted, because this is an untrusted body.
		const shapeReason = loggableUpstreamReason(data)
		log.warn("upstream response had no result array", {
			channel: route.channel.id,
			endpoint: outcome.target,
			expected: requiredArray,
			keys: Object.keys(data).slice(0, 12).join(","),
			upstreamMessage: shapeReason,
			upstreamCode: loggableUpstreamCode(data),
		})
		// Carry the upstream's own words onto the channel record too. The health
		// entry is what an operator reads in the admin plane, and a generic
		// "missing choices array" gives them nothing to act on when the real
		// explanation ("this endpoint has been retired") was in the body.
		const emptyResult = Array.isArray(resultArray) && resultArray.length === 0
		const shapeError = emptyResult
			? `upstream response returned an empty ${requiredArray} array${
				shapeReason ? `: ${shapeReason}` : ""
			}`
			: invalidResultItems
			? `upstream response returned invalid ${requiredArray} items${
				shapeReason ? `: ${shapeReason}` : ""
			}`
			: shapeReason
			? `upstream response is missing a valid ${requiredArray} array: ${shapeReason}`
			: `upstream response is missing a valid ${requiredArray} array`
		await bestEffortHealthUpdate(
			() =>
				recordFailure(
					route.channel,
					{
						error: shapeError,
						rateLimit: outcome.rateLimit,
					},
					{ protocol: route.upstreamProtocol },
				),
			{
				channel: route.channel.id,
				transition: "failure",
				reason: "invalid_response_shape",
			},
		)
		// An upstream that answered 200 with no result array and no usage figures
		// demonstrably produced no generation, so there is nothing billed to
		// duplicate and a sibling channel is free to try. Reporting the terminal
		// outcome is deferred to the caller, which knows whether any sibling
		// actually served the request.
		if (extractUsageFromPayload(data) === undefined) {
			return {
				response: gatewayErrorResponse(inbound, 502, "upstream returned an incompatible response"),
				route,
				base: { ...base, status: 502, terminal: "upstream_error" },
			}
		}
		await notifyResult(hooks, {
			...base,
			status: 502,
			terminal: "upstream_error",
		})
		return gatewayErrorResponse(inbound, 502, "upstream returned an incompatible response")
	}
	let outText = text
	if (route.requiresConversion) {
		try {
			const converter = getConverter(inbound.endpoint, outcome.target)
			if (converter) outText = JSON.stringify(converter.convertResponse(data))
		} catch (err) {
			log.warn("upstream response conversion failed", {
				channel: route.channel.id,
				error: String(err),
			})
			await bestEffortHealthUpdate(
				() =>
					recordFailure(
						route.channel,
						{ error: "upstream response conversion failed", rateLimit: outcome.rateLimit },
						{ protocol: route.upstreamProtocol },
					),
				{ channel: route.channel.id, transition: "failure", reason: "response_conversion" },
			)
			await notifyResult(hooks, {
				...base,
				status: 502,
				terminal: "upstream_error",
			})
			return gatewayErrorResponse(inbound, 502, "upstream returned an incompatible response")
		}
	}
	// The response is complete and authoritative. Recording the success is
	// control-plane bookkeeping, so it must not add a KV round trip (up to
	// HEALTH_UPDATE_TIMEOUT_MS during a slow control plane) to this client's
	// latency tail.
	fireAndForgetHealthUpdate(
		() =>
			recordSuccess(route.channel, {
				protocol: route.upstreamProtocol,
				rateLimit: outcome.rateLimit,
			}),
		{ channel: route.channel.id, transition: "success", reason: "response_complete" },
	)
	await notifyResult(hooks, { ...base, usage: extractUsageFromPayload(data) })
	return new Response(outText, {
		status: outcome.response.status,
		headers: { "content-type": "application/json" },
	})
}
