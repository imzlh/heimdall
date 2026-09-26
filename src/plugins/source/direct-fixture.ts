import type { AttemptOutcome } from "../../../src/proxy/attempt.ts"
import type { SourceExecutor } from "./types.ts"

export interface DirectFixtureSourceOptions {
	response: unknown | ((signal: AbortSignal | undefined) => unknown | Promise<unknown>)
}

/** A non-network source used to prove that source execution does not require a base URL. */
export function createDirectFixtureSource(options: DirectFixtureSourceOptions): SourceExecutor {
	return {
		id: "direct-fixture-source",
		async execute({ inbound, signal }): Promise<AttemptOutcome> {
			if (signal?.aborted) throw signal.reason
			const value = typeof options.response === "function"
				? await options.response(signal)
				: options.response
			if (signal?.aborted) throw signal.reason
			return {
				kind: "success",
				response: Response.json(value),
				target: inbound.endpoint,
				stream: false,
				framing: "sse",
			}
		},
	}
}
