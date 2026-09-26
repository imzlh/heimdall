import type { AttemptOutcome } from "../../../src/proxy/attempt.ts"
import type { InboundRequest } from "../../../src/proxy/request.ts"
import type { Channel, ResolvedRoute } from "../../../src/types/channel.ts"
import type { PluginBinding } from "../api/binding.ts"

export interface MiddlewareAttemptContext {
	inbound: InboundRequest
	route: ResolvedRoute
	signal?: AbortSignal
}

export interface MiddlewareRequest {
	url: URL
	method: string
	headers: Headers
	body: Uint8Array | FormData | null
}

export interface MiddlewareResponseContext extends MiddlewareAttemptContext {
	response: Response
}

export interface AttemptMiddleware {
	id: string
	beforeAttempt?(context: MiddlewareAttemptContext): void | Promise<void>
	transformRequest?(
		context: MiddlewareAttemptContext,
		request: MiddlewareRequest,
	): MiddlewareRequest | Promise<MiddlewareRequest>
	signRequest?(
		context: MiddlewareAttemptContext,
		request: MiddlewareRequest,
	): MiddlewareRequest | Promise<MiddlewareRequest>
	afterHeaders?(
		context: MiddlewareResponseContext,
		response: Response,
	): Response | Promise<Response>
	transformBody?(
		context: MiddlewareResponseContext,
		stream: ReadableStream<Uint8Array<ArrayBuffer>>,
	): ReadableStream<Uint8Array<ArrayBuffer>>
	afterResult?(
		context: MiddlewareAttemptContext,
		outcome: AttemptOutcome,
	): AttemptOutcome | Promise<AttemptOutcome>
	onError?(context: MiddlewareAttemptContext, error: unknown): void | Promise<void>
}

/** Context used when a channel binding creates its per-request middleware. */
export interface MiddlewareFactoryContext {
	channel: Channel
	binding: PluginBinding
	signal?: AbortSignal
}

/** A package-owned middleware contribution. Factories run once per request. */
export interface MiddlewareContribution {
	create(context: MiddlewareFactoryContext): AttemptMiddleware | readonly AttemptMiddleware[]
}
