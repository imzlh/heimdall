import type { SourceExecutor } from "../source/index.ts"
import type { AttemptMiddleware, MiddlewareAttemptContext, MiddlewareRequest } from "./types.ts"

export class MiddlewareHookError extends Error {
	constructor(readonly pluginId: string, readonly hook: string, options: ErrorOptions) {
		super(`middleware ${pluginId} ${hook} failed`, options)
		this.name = "MiddlewareHookError"
	}
}

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) throw signal.reason
}

/** Run request transforms in declaration order, then sign the final request. */
export async function prepareMiddlewareRequest(
	context: MiddlewareAttemptContext,
	request: MiddlewareRequest,
	middleware: readonly AttemptMiddleware[],
): Promise<MiddlewareRequest> {
	let current = request
	for (const plugin of middleware) {
		throwIfAborted(context.signal)
		try {
			current = await plugin.transformRequest?.(context, current) ?? current
		} catch (cause) {
			throw new MiddlewareHookError(plugin.id, "transformRequest", { cause })
		}
	}
	for (const plugin of middleware) {
		throwIfAborted(context.signal)
		try {
			current = await plugin.signRequest?.(context, current) ?? current
		} catch (cause) {
			throw new MiddlewareHookError(plugin.id, "signRequest", { cause })
		}
	}
	throwIfAborted(context.signal)
	return current
}

/** Apply response-header hooks outside-in without consuming the response body. */
export async function applyResponseMiddleware(
	context: MiddlewareAttemptContext,
	response: Response,
	middleware: readonly AttemptMiddleware[],
): Promise<Response> {
	let current = response
	for (const plugin of middleware.toReversed()) {
		throwIfAborted(context.signal)
		try {
			current = await plugin.afterHeaders?.({ ...context, response: current }, current) ??
				current
		} catch (cause) {
			throw new MiddlewareHookError(plugin.id, "afterHeaders", { cause })
		}
	}
	if (!current.body) return current
	let body = current.body
	for (const plugin of middleware.toReversed()) {
		throwIfAborted(context.signal)
		try {
			body = plugin.transformBody?.({ ...context, response: current }, body) ?? body
		} catch (cause) {
			throw new MiddlewareHookError(plugin.id, "transformBody", { cause })
		}
	}
	return new Response(body, {
		status: current.status,
		statusText: current.statusText,
		headers: current.headers,
	})
}

/**
 * Compose deterministic per-attempt middleware around a source executor.
 * Request hooks run in declaration order, result hooks run in reverse order,
 * and errors are observed without changing retry, billing, health, or failover
 * classification owned by forwardInference.
 */
export function withAttemptMiddleware(
	executor: SourceExecutor,
	middleware: readonly AttemptMiddleware[],
): SourceExecutor {
	return {
		id: `${executor.id}:middleware`,
		async execute(input) {
			const entered: AttemptMiddleware[] = []
			try {
				for (const current of middleware) {
					throwIfAborted(input.signal)
					try {
						await current.beforeAttempt?.(input)
					} catch (cause) {
						throw new MiddlewareHookError(current.id, "beforeAttempt", { cause })
					}
					entered.push(current)
				}
				// Pass the materialized list through the source seam as well as the
				// wrapper. The legacy HTTP executor uses it for per-attempt request
				// transforms; custom source executors can make the same choice without
				// reaching into the registry.
				let outcome = await executor.execute({ ...input, middleware })
				if (outcome.kind === "success" || outcome.kind === "client_error") {
					outcome = {
						...outcome,
						response: await applyResponseMiddleware(input, outcome.response, entered),
					}
				}
				for (const current of entered.toReversed()) {
					throwIfAborted(input.signal)
					try {
						outcome = await current.afterResult?.(input, outcome) ?? outcome
					} catch (cause) {
						throw new MiddlewareHookError(current.id, "afterResult", { cause })
					}
				}
				return outcome
			} catch (error) {
				for (const current of entered.toReversed()) {
					try {
						await current.onError?.(input, error)
					} catch {
						// Observability hooks must not replace the original failure.
					}
				}
				throw error
			}
		},
	}
}
