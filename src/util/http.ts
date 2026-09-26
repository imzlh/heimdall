/** Small HTTP helpers shared by the prober, model discovery, and proxy. */

import { STREAM_CANCEL_TIMEOUT_MS } from "../config/constants.ts"

export class BodyTooLargeError extends Error {
	constructor(readonly limit: number) {
		super(`body exceeds ${limit} bytes`)
		this.name = "BodyTooLargeError"
	}
}

export class BodyReadTimeoutError extends Error {
	constructor(readonly timeoutMs: number) {
		super(`body read timed out after ${timeoutMs}ms`)
		this.name = "BodyReadTimeoutError"
	}
}

export class FetchTimeoutError extends Error {
	constructor(readonly timeoutMs: number) {
		super(`upstream request timed out after ${timeoutMs}ms`)
		this.name = "FetchTimeoutError"
	}
}

export interface StreamReadOptions {
	timeoutMs?: number
	signal?: AbortSignal
}

async function cancelWithDeadline(
	cancel: () => Promise<void>,
	timeoutMs = STREAM_CANCEL_TIMEOUT_MS,
): Promise<void> {
	if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
		throw new RangeError("cancellation timeout must be non-negative")
	}
	let cancellation: Promise<void>
	try {
		cancellation = cancel().then(() => undefined).catch(() => undefined)
	} catch {
		return
	}
	if (timeoutMs === 0) return
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		await Promise.race([
			cancellation,
			new Promise<void>((resolve) => timer = setTimeout(resolve, timeoutMs)),
		])
	} finally {
		if (timer) clearTimeout(timer)
	}
}

function declaredLength(value: string | null): number | undefined {
	if (!value) return undefined
	const parsed = Number(value)
	return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined
}

/** Read a byte stream without allowing chunked bodies to bypass the size limit. */
export async function readStreamWithLimit(
	stream: ReadableStream<Uint8Array> | null,
	limit: number,
	contentLength: string | null = null,
	options: StreamReadOptions = {},
): Promise<Uint8Array> {
	if (!Number.isSafeInteger(limit) || limit < 0) {
		throw new RangeError("limit must be non-negative")
	}
	const declared = declaredLength(contentLength)
	if (declared !== undefined && declared > limit) {
		if (stream) await cancelWithDeadline(() => stream.cancel())
		throw new BodyTooLargeError(limit)
	}
	if (!stream) return new Uint8Array()

	const reader = stream.getReader()
	const chunks: Uint8Array[] = []
	let total = 0
	let timer: ReturnType<typeof setTimeout> | undefined
	let pendingRead: Promise<ReadableStreamReadResult<Uint8Array>> | undefined
	let released = false
	let stopped = false
	let rejectStop = (_reason: unknown): void => {}
	const stoppedPromise = new Promise<never>((_, reject) => rejectStop = reject)
	const releaseReader = () => {
		if (released) return
		released = true
		try {
			reader.releaseLock()
		} catch {
			// A cancellation-ignoring source may retain a pending read. Its late
			// settlement below owns lock release instead of delaying this caller.
		}
	}
	const stop = (reason: unknown) => {
		if (stopped) return
		stopped = true
		// Observe cancellation independently. The explicit rejection below is the
		// hard deadline when a non-conforming source ignores reader.cancel().
		void Promise.resolve()
			.then(() => reader.cancel(reason))
			.catch(() => {})
		rejectStop(reason)
	}
	const abort = () => stop(options.signal?.reason ?? new DOMException("Aborted", "AbortError"))
	if (options.timeoutMs !== undefined) {
		if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
			reader.releaseLock()
			throw new RangeError("timeoutMs must be positive")
		}
		timer = setTimeout(() => {
			stop(new BodyReadTimeoutError(options.timeoutMs!))
		}, options.timeoutMs)
	}
	if (options.signal?.aborted) abort()
	else options.signal?.addEventListener("abort", abort, { once: true })
	try {
		while (true) {
			const read = reader.read()
			pendingRead = read
			void read.then(
				() => {
					if (pendingRead === read) pendingRead = undefined
				},
				() => {
					if (pendingRead === read) pendingRead = undefined
				},
			)
			const { done, value } = options.timeoutMs !== undefined || options.signal
				? await Promise.race([read, stoppedPromise])
				: await read
			if (done) break
			if (!value?.byteLength) continue
			total += value.byteLength
			if (total > limit) {
				await cancelWithDeadline(() => reader.cancel())
				throw new BodyTooLargeError(limit)
			}
			chunks.push(value)
		}
	} finally {
		if (timer) clearTimeout(timer)
		options.signal?.removeEventListener("abort", abort)
		if (pendingRead) {
			// Promise.race observes both terminal paths. Release the lock only after a
			// late read settles; releaseLock throws while a read request is pending.
			void pendingRead.then(releaseReader, releaseReader)
		} else {
			releaseReader()
		}
	}

	const out = new Uint8Array(total)
	let offset = 0
	for (const chunk of chunks) {
		out.set(chunk, offset)
		offset += chunk.byteLength
	}
	return out
}

export function readRequestBody(
	req: Request,
	limit: number,
	options: StreamReadOptions = {},
): Promise<Uint8Array> {
	return readStreamWithLimit(req.body, limit, req.headers.get("content-length"), options)
}

export function readResponseBody(
	res: Response,
	limit: number,
	timeoutMs?: number,
	signal?: AbortSignal,
): Promise<Uint8Array> {
	return readStreamWithLimit(res.body, limit, res.headers.get("content-length"), {
		timeoutMs,
		signal,
	})
}

/**
 * Redirect policies a caller may explicitly opt into.
 *
 * `"follow"` is deliberately absent. Every `fetchWithTimeout` caller sends
 * channel credentials, and following an upstream-controlled `Location` would
 * replay those credentials against an arbitrary host. A caller that genuinely
 * needs to inspect hops takes `"manual"` and re-validates each one itself.
 */
export type RedirectPolicy = "error" | "manual"

export interface FetchWithTimeoutOptions {
	/**
	 * Redirect handling for this request. Defaults to `"error"`.
	 *
	 * This is a separate argument rather than a `RequestInit` field on purpose:
	 * `init` is spread from caller-supplied data, so a stray `redirect` key must
	 * not be able to silently downgrade the fail-closed default.
	 */
	redirect?: RedirectPolicy
	/** Native client used for a channel-bound outbound proxy. */
	client?: Deno.HttpClient
}

/** fetch() with an abort-based timeout. Always clears its timer. */
export async function fetchWithTimeout(
	url: string,
	init: RequestInit,
	timeoutMs: number,
	options: FetchWithTimeoutOptions = {},
): Promise<Response> {
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		throw new RangeError("fetch timeout must be positive")
	}
	const controller = new AbortController()
	const upstreamSignal = init.signal
	const abort = () =>
		controller.abort(upstreamSignal?.reason ?? new DOMException("Aborted", "AbortError"))
	if (upstreamSignal?.aborted) abort()
	else upstreamSignal?.addEventListener("abort", abort, { once: true })
	if (controller.signal.aborted) {
		upstreamSignal?.removeEventListener("abort", abort)
		throw controller.signal.reason
	}

	let rejectAbort = (_reason: unknown): void => {}
	const aborted = new Promise<never>((_, reject) => rejectAbort = reject)
	const onAbort = () =>
		rejectAbort(controller.signal.reason ?? new DOMException("Aborted", "AbortError"))
	controller.signal.addEventListener("abort", onAbort, { once: true })
	const timer = setTimeout(() => controller.abort(new FetchTimeoutError(timeoutMs)), timeoutMs)
	let completed = false
	let request: Promise<Response> | undefined
	try {
		// Credential-bearing callers must never follow an untrusted redirect, so
		// `redirect` is applied AFTER `...init`: a caller that happens to carry a
		// `redirect` key in its init cannot downgrade this invariant. Opting into
		// `manual` is explicit, via the dedicated `options` argument, and even then
		// `follow` remains unreachable. Not declaring anything fails closed.
		request = Promise.resolve(
			fetch(url, {
				...init,
				redirect: options.redirect ?? "error",
				signal: controller.signal,
				...(options.client ? { client: options.client } : {}),
			}),
		)
		const response = await Promise.race([request, aborted])
		completed = true
		return response
	} finally {
		clearTimeout(timer)
		controller.signal.removeEventListener("abort", onAbort)
		upstreamSignal?.removeEventListener("abort", abort)
		if (!completed && request) {
			// Promise.race keeps the late rejection observed. If a cancellation-
			// ignoring fetch eventually returns a response, discard its body behind
			// the bounded drain helper so it cannot retain a live connection.
			void request.then((response) => drain(response), () => {})
		}
	}
}

/** Join a base URL and a path with exactly one slash between them. */
export function joinUrl(base: string, path: string): string {
	const b = base.replace(/\/+$/, "")
	const p = path.startsWith("/") ? path : `/${path}`
	return `${b}${p}`
}

/**
 * Build an OpenAI-style `/v1/...` URL. Accepts a base with or without a
 * trailing `/v1`, so both `https://api.openai.com` and
 * `https://api.openai.com/v1` produce the same result.
 */
export function openaiUrl(base: string, sub: string): string {
	const b = base.replace(/\/+$/, "").replace(/\/v1$/, "")
	const s = sub.replace(/^\/+/, "")
	return `${b}/v1/${s}`
}

/** Cancel a response body we don't need without letting a broken source stall. */
export async function drain(res: Response, timeoutMs = STREAM_CANCEL_TIMEOUT_MS): Promise<void> {
	if (!res.body) return
	await cancelWithDeadline(() => res.body!.cancel(), timeoutMs)
}
