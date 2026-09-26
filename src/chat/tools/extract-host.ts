/**
 * Run page extraction off the main thread, under a deadline that can be enforced.
 *
 * Extraction is synchronous and superlinear in document size and DOM depth. On a
 * gateway that means two distinct problems, and this module exists for both:
 *
 * - **A stall is shared.** Every other in-flight request — proxied completions,
 *   admin pages, health probes — waits behind it. Measured, a deliberately
 *   hostile page inside the extractor's own gates costs 250 ms; without them,
 *   seconds.
 * - **A deadline that cannot fire is not a deadline.** `fetch-page.ts` bounds its
 *   network work and then says plainly that the clock does not reach extraction,
 *   because nothing can interrupt a synchronous call. Across a worker boundary it
 *   can: `terminate()` was verified to reclaim a worker mid-WASM-parse and
 *   mid-scoring, with the parent's event loop still ticking and no leaked process.
 *
 * One worker serves the whole gateway. The alternative — one per fetch — pays a
 * measured 203 ms cold start every time, which for a run allowed four fetches is
 * most of a second of pure startup; a singleton pays it once. Requests serialise,
 * so a slow page delays the next one by its own duration. That is accepted
 * because the extractor's gates keep the ordinary page at tens of milliseconds,
 * and the pathological page is precisely the one being killed.
 *
 * The worker holds no runtime capability: no file, network, environment or
 * subprocess access. It receives a string and returns a string, so it needs
 * none, and a defect in the WASM parser or the scorer — both fed exclusively
 * attacker-controlled markup — then buys zero authority rather than the
 * gateway's own. Module loading is the one capability left inherited, because it
 * covers the worker's own two pinned imports and nothing a page can reach. This
 * requires `--unstable-worker-options`; without that flag Deno refuses the
 * permission descriptor outright, which is why the tasks in `deno.json` carry it.
 *
 * A terminated worker is not rebuilt eagerly. The next request spawns one, so a
 * gateway that fetches one bad page does not keep a warm worker alive for an hour
 * on the chance of another.
 */

import { log } from "../../util/log.ts"

/**
 * Wall-clock ceiling on one extraction, enforced by killing the worker.
 *
 * Well above the measured worst case the extractor's own gates admit — 250 ms for
 * a hostile 128 KiB page, 30–50 ms for ordinary articles — so reaching this means
 * the input found a shape the gates do not model, which is exactly when the
 * worker should be destroyed rather than waited on.
 */
const EXTRACT_TIMEOUT_MS = 5_000

/**
 * Ceiling on waiting for a newly spawned worker to report ready.
 *
 * Generous because the first spawn is not just process startup. Measured 203 ms
 * under `deno run`, but 4.6 s under `deno test`, which type-checks the worker's
 * module graph before evaluating it — deno-dom and Readability are most of that.
 * A budget tuned to the fast path turns the first extraction in a test run into a
 * flake, and a cold production cache would do the same. Thirty seconds is long
 * enough that reaching it means the worker is genuinely broken — a missing
 * `--unstable-worker-options`, an unresolvable import — rather than merely slow.
 */
const WORKER_READY_TIMEOUT_MS = 30_000

/**
 * Idle period after which the resident worker is released.
 *
 * A worker is a process and a WASM heap. Holding one indefinitely so that a
 * gateway which fetched a page this morning is still paying for it at midnight
 * trades real memory for a 203 ms saving nobody is waiting on.
 */
const IDLE_SHUTDOWN_MS = 120_000

/**
 * Extraction time past which the page is logged.
 *
 * Below the kill deadline on purpose: a page that is slow but survives is the
 * only warning an operator gets before one crosses the line, and the URL is what
 * makes it reproducible.
 */
const SLOW_EXTRACT_WARN_MS = 1_000

/** What the worker returns on success. */
export interface ExtractedMarkdown {
	title?: string
	text: string
	truncated: boolean
	/** Which strategy produced the text; see `readable-markdown.ts`. */
	method: string
}

/** Raised when extraction could not produce text. Never a crash of the gateway. */
export class ExtractFailedError extends Error {
	constructor(message: string, readonly kind: "timeout" | "worker" | "refused") {
		super(message)
		this.name = "ExtractFailedError"
	}
}

interface Pending {
	resolve(value: ExtractedMarkdown): void
	reject(error: unknown): void
	/** Cleared when the reply arrives; fires `terminate()` when it does not. */
	timer: TimerId
	url: string
}

/**
 * Whatever `setTimeout` returns here.
 *
 * Not `number`: `@types/node` is in the graph via a dependency, so the DOM and
 * Node overloads both apply and the result is Node's `Timeout` object. Naming it
 * this way keeps the code correct under either resolution.
 */
type TimerId = ReturnType<typeof setTimeout>

const WORKER_URL = new URL("./extract-worker.ts", import.meta.url)

/**
 * The resident worker and everything scoped to its lifetime.
 *
 * Grouped in one object so discarding a worker cannot leave a stale queue, a
 * stale id counter or a stale idle timer behind: `dispose` drops the whole
 * record, and the next request builds a fresh one.
 */
interface Host {
	worker: Worker
	/** Resolves when the worker reports ready; rejects if it never does. */
	ready: Promise<void>
	pending: Map<number, Pending>
	nextId: number
	idleTimer: TimerId | undefined
	/** Serialises requests, so one extraction never overlaps another. */
	tail: Promise<unknown>
}

let host: Host | undefined

/** Tear down the worker and fail everything still waiting on it. */
function dispose(reason: ExtractFailedError): void {
	const current = host
	if (!current) return
	host = undefined
	if (current.idleTimer !== undefined) clearTimeout(current.idleTimer)
	for (const [, entry] of current.pending) {
		clearTimeout(entry.timer)
		entry.reject(reason)
	}
	current.pending.clear()
	try {
		current.worker.terminate()
	} catch {
		// Already gone; nothing to reclaim.
	}
}

function scheduleIdleShutdown(current: Host): void {
	if (current.idleTimer !== undefined) clearTimeout(current.idleTimer)
	const timer = setTimeout(() => {
		// Only when nothing is in flight: a pending request means the timer raced a
		// request that arrived while it was queued.
		if (host === current && current.pending.size === 0) {
			host = undefined
			try {
				current.worker.terminate()
			} catch {
				// Already gone.
			}
		}
	}, IDLE_SHUTDOWN_MS)
	current.idleTimer = timer
	// The gateway must be able to exit while a warm worker is idle.
	Deno.unrefTimer(timer)
}

/**
 * Whether this process may load modules, so the worker can be asked for exactly
 * what the parent already holds.
 *
 * Neither a fixed `true` nor a fixed `false` works for `import`. The worker
 * resolves its own module graph at spawn, so denying it fails the spawn — but
 * requesting it when the parent does not hold it is an escalation, and Deno
 * refuses the whole `Worker` construction with `NotCapable`. Callers running
 * under narrowed permissions are not hypothetical: every test with a scoped
 * `permissions` block is one.
 *
 * Queried synchronously because it is a property of this process, fixed at
 * startup, and the answer is needed while building the descriptor.
 */
function parentMayImport(): boolean {
	try {
		return Deno.permissions.querySync({ name: "import" }).state === "granted"
	} catch {
		// An older runtime without the descriptor: inherit rather than escalate.
		return false
	}
}

function spawn(): Host {
	const worker = new Worker(WORKER_URL, {
		type: "module",
		// Every runtime capability denied. The worker takes a string and returns a
		// string, so it needs none of them, and a defect in the WASM parser or the
		// scorer — both fed exclusively attacker-controlled markup — then buys zero
		// authority rather than the gateway's own.
		//
		// `import` is the exception, and it is mirrored from the parent rather than
		// fixed: see `parentMayImport`. Granting it is safe for the same reason the
		// others are unnecessary — the worker's imports are two static specifiers
		// pinned by `deno.lock`, resolved before any page is seen, so nothing a page
		// contains can introduce one.
		deno: {
			permissions: {
				read: false,
				write: false,
				net: false,
				env: false,
				run: false,
				ffi: false,
				sys: false,
				...(parentMayImport() ? { import: true } : {}),
			},
		},
	})
	const current: Host = {
		worker,
		ready: Promise.resolve(),
		pending: new Map(),
		nextId: 1,
		idleTimer: undefined,
		tail: Promise.resolve(),
	}

	current.ready = new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => {
			reject(new ExtractFailedError("extraction worker did not start", "worker"))
			dispose(new ExtractFailedError("extraction worker did not start", "worker"))
		}, WORKER_READY_TIMEOUT_MS)
		Deno.unrefTimer(timer)
		worker.onmessage = (event: MessageEvent) => {
			if ((event.data as { ready?: boolean } | undefined)?.ready !== true) return
			clearTimeout(timer)
			// From here on, replies are extraction results.
			worker.onmessage = (reply: MessageEvent) => onReply(current, reply)
			resolve()
		}
	})

	worker.onerror = (event: ErrorEvent) => {
		// A worker-level error has no request id, so nothing in flight can be
		// attributed. The whole worker goes.
		event.preventDefault?.()
		log.warn("extraction worker failed", { detail: String(event.message ?? "").slice(0, 200) })
		dispose(new ExtractFailedError("extraction worker failed", "worker"))
	}

	return current
}

function onReply(current: Host, event: MessageEvent): void {
	const data = event.data as
		| { id?: number; ok?: boolean; note?: string; elapsedMs?: number }
		| undefined
	const id = typeof data?.id === "number" ? data.id : undefined
	if (id === undefined) return
	const entry = current.pending.get(id)
	// An unknown id means the request already timed out and its worker was killed,
	// or the worker echoed something the host never sent. Neither has a caller.
	if (!entry) return
	current.pending.delete(id)
	clearTimeout(entry.timer)
	if (current.pending.size === 0) scheduleIdleShutdown(current)

	if (data?.ok !== true) {
		entry.reject(
			new ExtractFailedError(
				`extraction refused: ${String(data?.note ?? "unknown reason").slice(0, 200)}`,
				"refused",
			),
		)
		return
	}
	const elapsed = typeof data.elapsedMs === "number" ? data.elapsedMs : 0
	if (elapsed > SLOW_EXTRACT_WARN_MS) {
		log.warn("page text extraction was slow", { url: entry.url, elapsedMs: elapsed })
	}
	const page = data as unknown as ExtractedMarkdown
	entry.resolve({
		...(page.title ? { title: page.title } : {}),
		text: page.text,
		truncated: page.truncated,
		method: page.method,
	})
}

/**
 * Extract Markdown from HTML in the worker.
 *
 * Requests serialise: the returned promise waits for any extraction already
 * running. A request that outruns `EXTRACT_TIMEOUT_MS` kills the worker rather
 * than being abandoned, because the work is uninterruptible from inside and a
 * worker still grinding on it would delay every request behind it.
 *
 * `signal` aborting does not resolve or reject this call early — the run ending
 * is the caller's concern, and the work is already bounded. It exists so a
 * cancelled run releases the worker rather than holding the queue.
 *
 * Throws only {@linkcode ExtractFailedError}.
 */
export function extractInWorker(
	html: string,
	maxChars: number,
	url: string,
): Promise<ExtractedMarkdown> {
	const previous = host?.tail ?? Promise.resolve()
	const run = previous
		.catch(() => {})
		.then(() => submit(html, maxChars, url))
	// The tail must never reject: it is only a sequencing handle, and an unhandled
	// rejection here would surface as a crash unrelated to any caller.
	const current = host
	if (current) current.tail = run.catch(() => {})
	return run
}

async function submit(html: string, maxChars: number, url: string): Promise<ExtractedMarkdown> {
	if (!host) {
		host = spawn()
		host.tail = Promise.resolve()
	}
	const current = host
	try {
		await current.ready
	} catch (error) {
		throw error instanceof ExtractFailedError
			? error
			: new ExtractFailedError("extraction worker did not start", "worker")
	}
	// A worker disposed while we waited on `ready` leaves this request without one.
	if (host !== current) {
		throw new ExtractFailedError(
			"extraction worker was replaced before the request ran",
			"worker",
		)
	}
	if (current.idleTimer !== undefined) {
		clearTimeout(current.idleTimer)
		current.idleTimer = undefined
	}

	const id = current.nextId++
	return await new Promise<ExtractedMarkdown>((resolve, reject) => {
		const timer = setTimeout(() => {
			// The worker cannot be asked to stop: the call it is inside does not yield.
			// Killing it is the enforcement, and it was verified to work mid-parse and
			// mid-scoring without leaking the process.
			log.warn("page text extraction timed out; discarding the worker", { url })
			dispose(new ExtractFailedError(`extracting ${url} timed out`, "timeout"))
		}, EXTRACT_TIMEOUT_MS)
		Deno.unrefTimer(timer)
		current.pending.set(id, { resolve, reject, timer, url })
		try {
			current.worker.postMessage({ id, html, maxChars, pageUrl: url })
		} catch (error) {
			current.pending.delete(id)
			clearTimeout(timer)
			reject(
				new ExtractFailedError(
					`could not hand the page to the extractor: ${
						error instanceof Error ? error.message : String(error)
					}`,
					"worker",
				),
			)
		}
	})
}

/**
 * Release the resident worker.
 *
 * For tests and for shutdown. A test that leaves a worker running fails Deno's
 * resource sanitiser, and the leak is reported against whichever test happens to
 * finish last rather than the one that caused it.
 */
export function shutdownExtractor(): void {
	dispose(new ExtractFailedError("extraction worker was shut down", "worker"))
}
