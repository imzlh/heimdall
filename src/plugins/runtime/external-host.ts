import type { PluginInvocationLimits, PluginManifest } from "../api/index.ts"
import {
	type ExternalPluginBrokerFailure,
	type ExternalPluginBrokerRequest,
	type ExternalPluginBrokerResult,
	type ExternalPluginFailure,
	type ExternalPluginHello,
	type ExternalPluginInbound,
	type ExternalPluginOutbound,
	ExternalPluginProtocolError,
	type ExternalPluginRequest,
	type ExternalPluginResult,
	negotiatePluginApiVersion,
	parseExternalPluginInbound,
} from "./external-protocol.ts"
import { assertNetworkPermission, CredentialBroker } from "./external-security.ts"
import { monitorExternalProcessResources } from "./resource-limits.ts"

export interface ExternalPluginCommand {
	command: string
	args?: string[]
	cwd?: string
	env?: Record<string, string>
}

export interface ExternalPluginHostOptions {
	manifest: PluginManifest
	command: ExternalPluginCommand
	limits: PluginInvocationLimits
	restartBackoffMs?: number
	credentialBroker?: CredentialBroker
}

export interface ExternalPluginInvokeOptions {
	signal?: AbortSignal
	timeoutMs?: number
}

interface PendingInvocation {
	resolve(value: unknown): void
	reject(reason: unknown): void
	timer: ReturnType<typeof setTimeout>
	abort?: () => void
	signal?: AbortSignal
}

type ExternalPluginReply = ExternalPluginResult | ExternalPluginFailure

export class ExternalPluginError extends Error {
	constructor(
		message: string,
		readonly code: string,
	) {
		super(message)
		this.name = "ExternalPluginError"
	}
}

export class ExternalPluginHost {
	readonly #options: ExternalPluginHostOptions
	#credentialBroker: CredentialBroker | undefined
	#httpClient: Deno.HttpClient | undefined
	#child: Deno.ChildProcess | undefined
	#restarts = 0
	#nextRequestId = 0
	#pending = new Map<string, PendingInvocation>()
	#writer: WritableStreamDefaultWriter<Uint8Array> | undefined
	#readerTask: Promise<void> | undefined
	#stopResourceMonitor: (() => void) | undefined
	#writeChain: Promise<void> = Promise.resolve()
	#stopping = false
	/**
	 * Monotonic lifecycle generation used to cancel an auto-restart in flight.
	 *
	 * A crashed child leaves `#child` unset while restart backoff is sleeping.
	 * Without a generation check, a concurrent `stop()`/dispose() in that
	 * window could return successfully and the pending restart would still
	 * spawn a new child afterwards.
	 */
	#lifecycleGeneration = 0
	#ready: Promise<void> | undefined
	#resolveReady: (() => void) | undefined
	#rejectReady: ((reason: unknown) => void) | undefined

	constructor(options: ExternalPluginHostOptions) {
		if (options.manifest.trust !== "isolated-process") {
			throw new TypeError("external plugin must use isolated-process trust")
		}
		negotiatePluginApiVersion([options.manifest.apiVersion])
		this.#options = options
		this.#credentialBroker = options.credentialBroker
	}

	/**
	 * Swap the credential broker between invocations. Channel-scoped callers
	 * refresh it with the invoking channel's credentials so a long-lived child
	 * never sees a stale secret map.
	 */
	set credentialBroker(broker: CredentialBroker | undefined) {
		this.#credentialBroker = broker
	}

	/** Route brokered network requests through the invoking channel's proxy. */
	set httpClient(client: Deno.HttpClient | undefined) {
		this.#httpClient = client
	}

	get running(): boolean {
		return this.#child !== undefined
	}

	get restartCount(): number {
		return this.#restarts
	}

	start(): Deno.ChildProcess {
		if (this.#child) return this.#child
		const command = this.#options.command
		const runtimeEnv: Record<string, string> = {}
		const denoDir = Deno.env.get("DENO_DIR")
		const localAppData = Deno.env.get("LOCALAPPDATA")
		if (denoDir) runtimeEnv.DENO_DIR = denoDir
		else if (Deno.build.os === "windows" && localAppData) {
			runtimeEnv.LOCALAPPDATA = localAppData
		}
		this.#ready = new Promise<void>((resolve, reject) => {
			this.#resolveReady = resolve
			this.#rejectReady = reject
		})
		// start() may be used without invoke(); observe readiness rejection so
		// stopping before the handshake cannot create an unhandled promise.
		void this.#ready.catch(() => undefined)
		const child = new Deno.Command(command.command, {
			args: command.args,
			cwd: command.cwd,
			clearEnv: true,
			env: { ...runtimeEnv, ...command.env },
			stdin: "piped",
			stdout: "piped",
			stderr: "piped",
		}).spawn()
		this.#child = child
		this.#writer = child.stdin.getWriter()
		// A previous child may have left a rejected write chain behind. A new
		// process gets an independent queue; each queued write below captures its
		// own writer so stale work can never land in this process.
		this.#writeChain = Promise.resolve()
		this.#stopResourceMonitor = monitorExternalProcessResources({
			pid: child.pid,
			limits: this.#options.limits,
			onExceeded: (reason) => {
				if (this.#child !== child) return
				this.#rejectPending(
					new ExternalPluginError(
						`external plugin ${reason} limit exceeded`,
						"resource_limit",
					),
				)
				try {
					child.kill()
				} catch {
					// The process may already have exited.
				}
			},
		})
		this.#readerTask = this.#readReplies(child)
		void child.status.then(() => this.#handleExit(child))
		return child
	}

	async invoke(
		method: string,
		params?: unknown,
		options: ExternalPluginInvokeOptions = {},
	): Promise<unknown> {
		if (options.signal?.aborted) throw options.signal.reason
		const timeoutMs = Math.min(
			options.timeoutMs ?? this.#options.limits.timeoutMs,
			this.#options.limits.timeoutMs,
		)
		const request: ExternalPluginRequest = {
			type: "request",
			id: String(++this.#nextRequestId),
			method,
			params,
		}
		this.#assertRequestAllowed(request)
		this.start()
		const ready = this.#ready
		if (!ready) {
			throw new ExternalPluginError("external plugin is not running", "stopped")
		}
		await ready
		if (options.signal?.aborted) throw options.signal.reason
		return await new Promise<unknown>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.#settle(
					request.id,
					undefined,
					new ExternalPluginError("external plugin invocation timed out", "timeout"),
				)
				void this.#send({ type: "cancel", id: request.id }).catch(() => undefined)
			}, timeoutMs)
			const abort = options.signal
				? () => {
					this.#settle(request.id, undefined, options.signal?.reason)
					void this.#send({ type: "cancel", id: request.id }).catch(() => undefined)
				}
				: undefined
			if (abort) options.signal?.addEventListener("abort", abort, { once: true })
			this.#pending.set(request.id, {
				resolve,
				reject,
				timer,
				abort,
				signal: options.signal,
			})
			this.#send(request).catch((error) => {
				this.#settle(request.id, undefined, error)
			})
		})
	}

	async stop(): Promise<void> {
		// Invalidate any restart that is currently waiting for backoff. The check
		// in restart() runs after its final await, before start() can interleave.
		this.#lifecycleGeneration++
		this.#stopping = true
		this.#stopResourceMonitor?.()
		this.#stopResourceMonitor = undefined
		const child = this.#child
		this.#child = undefined
		const writer = this.#writer
		this.#writer = undefined
		if (!child) {
			this.#stopping = false
			return
		}
		await writer?.close().catch(() => undefined)
		try {
			child.kill()
		} catch {
			// The process may already have exited.
		}
		await child.status.catch(() => undefined)
		await this.#readerTask?.catch(() => undefined)
		this.#readerTask = undefined
		this.#rejectReady?.(new ExternalPluginError("external plugin stopped", "stopped"))
		this.#clearReady()
		this.#rejectPending(new ExternalPluginError("external plugin stopped", "stopped"))
		this.#stopping = false
	}

	async restart(): Promise<Deno.ChildProcess> {
		if (this.#restarts >= this.#options.limits.maxRestarts) {
			throw new Error("external plugin restart limit exhausted")
		}
		const generationBeforeStop = this.#lifecycleGeneration
		await this.stop()
		const generation = this.#lifecycleGeneration
		// stop() above accounts for exactly one generation. Any additional
		// increment means another owner asked the host to stop while we were
		// tearing down the old child, so do not resurrect it after backoff.
		if (generation !== generationBeforeStop + 1) {
			throw new ExternalPluginError("external plugin restart cancelled", "stopped")
		}
		this.#restarts++
		const delay = this.#options.restartBackoffMs ?? 100
		if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay))
		if (generation !== this.#lifecycleGeneration) {
			throw new ExternalPluginError("external plugin restart cancelled", "stopped")
		}
		return this.start()
	}

	async #readReplies(child: Deno.ChildProcess): Promise<void> {
		const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader()
		let buffered = ""
		try {
			while (true) {
				const { value, done } = await reader.read()
				if (done) break
				buffered += value
				if (
					new TextEncoder().encode(buffered).byteLength >
						this.#options.limits.maxResponseBytes
				) {
					throw new ExternalPluginError(
						"external plugin response exceeds size limit",
						"response_too_large",
					)
				}
				let newline: number
				while ((newline = buffered.indexOf("\n")) >= 0) {
					const line = buffered.slice(0, newline).trim()
					buffered = buffered.slice(newline + 1)
					if (!line) continue
					this.#handleMessage(parseExternalPluginInbound(JSON.parse(line)))
				}
			}
			if (buffered.trim()) {
				this.#handleMessage(parseExternalPluginInbound(JSON.parse(buffered)))
			}
		} catch (error) {
			// A malformed frame is a protocol failure, not an ordinary invocation
			// error.  Kill this child so #handleExit can clear the writer/reader and
			// apply the normal bounded restart policy; leaving it alive would leave
			// every later invocation permanently stuck behind a cleared #ready.
			const failure = error instanceof ExternalPluginError ? error : new ExternalPluginError(
				error instanceof ExternalPluginProtocolError
					? error.message
					: "external plugin emitted an invalid NDJSON frame",
				"protocol_error",
			)
			this.#rejectReady?.(failure)
			this.#clearReady()
			this.#rejectPending(failure)
			try {
				child.kill()
			} catch {
				// The process may already have exited; #handleExit still performs
				// cleanup and decides whether a restart is allowed.
			}
		}
	}

	#handleMessage(message: ExternalPluginInbound): void {
		if (message.type === "hello") {
			this.#handleHello(message)
			return
		}
		if (message.type === "broker_request") {
			void this.#handleBrokerRequest(message)
			return
		}
		if (message.type === "result") {
			this.#settle(message.id, message.result)
			return
		}
		this.#settle(
			message.id,
			undefined,
			new ExternalPluginError(message.error.message, message.error.code),
		)
	}

	async #handleBrokerRequest(request: ExternalPluginBrokerRequest): Promise<void> {
		try {
			let result: unknown
			if (request.method === "credential.resolve") {
				const name = (request.params as { name?: unknown } | undefined)?.name
				if (typeof name !== "string") throw new TypeError("credential name is required")
				if (!this.#credentialBroker) {
					throw new ExternalPluginError(
						"credential broker is unavailable",
						"permission_denied",
					)
				}
				result = this.#credentialBroker.resolve(
					name,
					this.#options.manifest.permissions,
				)
			} else {
				const params = request.params as {
					url?: unknown
					method?: unknown
					headers?: unknown
					body?: unknown
				} | undefined
				if (typeof params?.url !== "string") throw new TypeError("network URL is required")
				const target = new URL(params.url)
				assertNetworkPermission(target, this.#options.manifest.permissions)
				const response = await fetch(target, {
					method: typeof params.method === "string" ? params.method : "GET",
					headers: params.headers instanceof Object
						? new Headers(params.headers as Record<string, string>)
						: undefined,
					body: typeof params.body === "string" ? params.body : undefined,
					redirect: "manual",
					client: this.#httpClient,
				})
				const body = new Uint8Array(await response.arrayBuffer())
				if (body.byteLength > this.#options.limits.maxResponseBytes) {
					throw new ExternalPluginError(
						"brokered network response exceeds size limit",
						"response_too_large",
					)
				}
				result = {
					status: response.status,
					headers: Object.fromEntries(response.headers),
					body: Array.from(body),
				}
			}
			const reply: ExternalPluginBrokerResult = {
				type: "broker_result",
				id: request.id,
				result,
			}
			await this.#send(reply)
		} catch (error) {
			const reply: ExternalPluginBrokerFailure = {
				type: "broker_error",
				id: request.id,
				error: {
					code: error instanceof ExternalPluginError ? error.code : "permission_denied",
					message: error instanceof Error ? error.message : "broker request failed",
				},
			}
			await this.#send(reply).catch(() => undefined)
		}
	}

	#handleHello(hello: ExternalPluginHello): void {
		if (hello.manifest.id !== this.#options.manifest.id) {
			throw new ExternalPluginError(
				"external plugin manifest id mismatch",
				"incompatible_plugin",
			)
		}
		const apiVersion = negotiatePluginApiVersion(hello.apiVersions)
		void this.#send({ type: "welcome", apiVersion }).then(() => {
			this.#resolveReady?.()
			// Retire only the settle callbacks: the settled promise stays on
			// #ready so every later invocation can await the completed handshake.
			this.#resolveReady = undefined
			this.#rejectReady = undefined
		}, (error) => {
			this.#rejectReady?.(error)
			this.#clearReady()
		})
	}

	#clearReady(): void {
		this.#ready = undefined
		this.#resolveReady = undefined
		this.#rejectReady = undefined
	}

	#assertRequestAllowed(request: ExternalPluginRequest): void {
		const encoded = new TextEncoder().encode(JSON.stringify(request))
		if (encoded.byteLength > this.#options.limits.maxRequestBytes) {
			throw new ExternalPluginError(
				"external plugin request exceeds size limit",
				"request_too_large",
			)
		}
		if (request.method === "credential.resolve") {
			const name = (request.params as { name?: unknown } | undefined)?.name
			if (typeof name !== "string") throw new TypeError("credential name is required")
			this.#credentialBroker?.resolve(name, this.#options.manifest.permissions)
		}
		if (request.method === "network.fetch") {
			const url = (request.params as { url?: unknown } | undefined)?.url
			if (typeof url !== "string") throw new TypeError("network URL is required")
			assertNetworkPermission(new URL(url), this.#options.manifest.permissions)
		}
	}

	#send(message: ExternalPluginOutbound): Promise<void> {
		const bytes = new TextEncoder().encode(`${JSON.stringify(message)}\n`)
		if (bytes.byteLength > this.#options.limits.maxRequestBytes) {
			return Promise.reject(
				new ExternalPluginError(
					"external plugin request exceeds size limit",
					"request_too_large",
				),
			)
		}
		const writer = this.#writer
		if (!writer) {
			return Promise.reject(
				new ExternalPluginError("external plugin is not running", "stopped"),
			)
		}
		// Observe a failed predecessor so one broken pipe cannot permanently poison
		// the queue. Capturing `writer` also prevents a delayed old write from being
		// sent to a newly restarted child.
		const write = this.#writeChain.catch(() => undefined).then(() => writer.write(bytes))
		this.#writeChain = write
		return write
	}

	#settle(id: string, value?: unknown, error?: unknown): void {
		const pending = this.#pending.get(id)
		if (!pending) return
		this.#pending.delete(id)
		clearTimeout(pending.timer)
		if (pending.abort) pending.signal?.removeEventListener("abort", pending.abort)
		if (error !== undefined) pending.reject(error)
		else pending.resolve(value)
	}

	#rejectPending(error: unknown): void {
		for (const id of [...this.#pending.keys()]) {
			this.#settle(id, undefined, error)
		}
	}

	async #handleExit(child: Deno.ChildProcess): Promise<void> {
		if (this.#child !== child) return
		this.#stopResourceMonitor?.()
		this.#stopResourceMonitor = undefined
		this.#child = undefined
		this.#writer = undefined
		this.#rejectReady?.(new ExternalPluginError("external plugin process exited", "crashed"))
		this.#clearReady()
		this.#rejectPending(new ExternalPluginError("external plugin process exited", "crashed"))
		if (this.#stopping || this.#restarts >= this.#options.limits.maxRestarts) return
		await this.restart().catch(() => undefined)
	}
}
