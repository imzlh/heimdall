import type { RequestLogEntry } from "../../../src/services/logger.ts"
import { invokeBusinessCapability } from "./registry.ts"

/** Stable capability id used by the completed-request audit path. */
export const AUDIT_REQUEST_CAPABILITY_ID = "audit.request"

/**
 * Dispatch a completed request to an optional audit sink.
 *
 * Core request logging remains authoritative and synchronous. Audit plugins
 * run as best-effort observers, so a plugin failure cannot break statistics,
 * response completion, failover, or connection cleanup.
 */
export function dispatchRequestAudit(entry: RequestLogEntry): void {
	void invokeBusinessCapability(
		AUDIT_REQUEST_CAPABILITY_ID,
		entry,
		{ deadline: Date.now() + 1_000 },
		() => undefined,
	).catch(() => undefined)
}
