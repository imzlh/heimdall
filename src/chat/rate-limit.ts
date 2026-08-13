/**
 * Temporary re-export shim. The predicates moved to `util/error-classify.ts` —
 * `store/chat.ts` needs them to classify a persisted run's failure, and storage
 * must not import from a product feature.
 *
 * This file exists only because `orchestrator.ts` is mid-split by another
 * change; delete it once that import is repointed at `util/error-classify.ts`.
 */
export * from "../util/error-classify.ts"
