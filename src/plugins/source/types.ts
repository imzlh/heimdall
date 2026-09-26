import type { AttemptOutcome } from "../../../src/proxy/attempt.ts"
import type { InboundRequest } from "../../../src/proxy/request.ts"
import type { ResolvedRoute } from "../../../src/types/channel.ts"
import type { AttemptMiddleware } from "../middleware/types.ts"

/** A request whose body can be rebuilt independently for every retry or failover attempt. */
export interface ReplayableRequest {
	method: string
	url: URL
	headers: Headers
	bodyFactory(): Promise<Uint8Array | FormData | null>
}

/** Compatibility input for a source executor during the incremental migration. */
export interface SourceExecutionInput {
	inbound: InboundRequest
	route: ResolvedRoute
	signal?: AbortSignal
	middleware?: readonly AttemptMiddleware[]
}

/** Source execution seam preserving the existing AttemptOutcome classification. */
export interface SourceExecutor {
	id: string
	execute(input: SourceExecutionInput): Promise<AttemptOutcome>
}
