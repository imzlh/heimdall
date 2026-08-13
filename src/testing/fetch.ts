/**
 * `globalThis.fetch` stubbing for unit tests.
 *
 * The unit suite never opens a socket: every upstream in `src/**` is reached
 * through the one global `fetch`, so replacing it is how a test decides what a
 * provider answered. Two things about that are easy to get wrong by hand, and
 * both leak into other tests rather than failing here.
 *
 * The first is restoration. A stub installed with a bare assignment survives a
 * thrown assertion, and every later test in the file then talks to the previous
 * test's fake provider — which usually still answers 200, so the suite goes green
 * while testing nothing.
 *
 * The second is evidence. Asserting "the second candidate was never dialed"
 * requires knowing what was actually requested, so the stub has to record calls
 * rather than merely answer them.
 *
 * Library code only: no `Deno.test` lives here, because `deno task test` runs
 * over `src`.
 */

/** What a stubbed `fetch` receives. Matches the two-argument shape of `fetch`. */
export type FetchHandler = (
	input: RequestInfo | URL,
	init?: RequestInit,
) => Response | Promise<Response>

/**
 * Swap in `handler` as `globalThis.fetch` for the duration of `fn`.
 *
 * The original is restored in a `finally`, so a failing assertion inside `fn`
 * reports itself instead of quietly poisoning every test that runs after it.
 * Restoring the captured value rather than deleting the property also keeps
 * nested stubs working: an inner `withStubFetch` hands control back to the outer
 * one, not to the real network.
 */
export async function withStubFetch<T>(
	handler: FetchHandler,
	fn: () => T | Promise<T>,
): Promise<T> {
	const original = globalThis.fetch
	globalThis.fetch = handler as typeof fetch
	try {
		return await fn()
	} finally {
		globalThis.fetch = original
	}
}

/** One recorded request. Enough to assert which upstream was dialed, and how. */
export interface StubCall {
	/** Full request URL as the caller wrote it. */
	url: string
	/** Scheme + host, which is how a test names the channel that was dialed. */
	origin: string
	pathname: string
	method: string
	headers: Headers
	/** Request body decoded as text, or null when it is not textual bytes. */
	body: string | null
	/** The untouched body, for multipart cases text cannot represent. */
	rawBody: BodyInit | null
}

/** A `FetchHandler` that also reports what it was asked for. */
export interface ResponseStub {
	(input: RequestInfo | URL, init?: RequestInit): Promise<Response>
	/** Every request, in the order it arrived. */
	readonly calls: readonly StubCall[]
	/** Origins in call order — the usual failover assertion. */
	readonly origins: readonly string[]
	/** Full URLs in call order. */
	readonly urls: readonly string[]
	readonly count: number
}

/** A reply, or a way to build one per call so it can be served more than once. */
export type ReplyLike = Response | (() => Response | Promise<Response>)

export interface StubResponsesOptions {
	/**
	 * Served once the sequence runs out. Without it an extra call throws, which is
	 * deliberate: an unplanned request is the failure most of these tests are
	 * about, and answering it with a default would hide it.
	 */
	fallback?: ReplyLike
}

function decodeBody(body: BodyInit | null | undefined): string | null {
	if (typeof body === "string") return body
	if (body instanceof Uint8Array) return new TextDecoder().decode(body)
	if (body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(body))
	return null
}

function recordCall(input: RequestInfo | URL, init?: RequestInit): StubCall {
	const request = input instanceof Request ? input : null
	const url = new URL(request ? request.url : String(input))
	const rawBody = (init?.body ?? null) as BodyInit | null
	return {
		url: url.toString(),
		origin: url.origin,
		pathname: url.pathname,
		method: init?.method ?? request?.method ?? "GET",
		headers: new Headers(init?.headers ?? request?.headers ?? {}),
		// A `Request` body is a stream and cannot be read without consuming it, so
		// only an init body is transcribed. Every upstream call in `src/**` passes
		// its body through init.
		body: decodeBody(rawBody),
		rawBody,
	}
}

async function resolveReply(reply: ReplyLike): Promise<Response> {
	return typeof reply === "function" ? await reply() : reply
}

/**
 * A stub that answers `replies` in order and records what it was asked for.
 *
 * Sequenced rather than routed by URL because that is the property most upstream
 * tests are asserting: which candidate was dialed first, and that a later one was
 * never dialed at all. A test whose behaviour genuinely depends on the target
 * should pass its own handler to `withStubFetch` instead of encoding a routing
 * table here.
 *
 * A plain `Response` entry is served once — a body cannot be read twice, and
 * silently replaying an already-consumed one would surface as an unrelated stream
 * error. Pass a factory for a reply that has to be served repeatedly.
 */
export function stubResponses(
	replies: readonly ReplyLike[],
	options: StubResponsesOptions = {},
): ResponseStub {
	const calls: StubCall[] = []
	let next = 0

	const stub = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const call = recordCall(input, init)
		calls.push(call)
		const reply = replies[next++]
		if (reply !== undefined) return await resolveReply(reply)
		if (options.fallback !== undefined) return await resolveReply(options.fallback)
		throw new Error(
			`stubResponses: unexpected request ${call.method} ${call.url} ` +
				`(only ${replies.length} ${replies.length === 1 ? "reply" : "replies"} were queued)`,
		)
	}

	return Object.defineProperties(stub, {
		calls: { get: () => calls },
		origins: { get: () => calls.map((call) => call.origin) },
		urls: { get: () => calls.map((call) => call.url) },
		count: { get: () => calls.length },
	}) as ResponseStub
}
