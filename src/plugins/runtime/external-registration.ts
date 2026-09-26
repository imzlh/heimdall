/**
 * Bridge between the dynamic plugin lifecycle and process-isolated plugins.
 *
 * A package declaring `trust: "isolated-process"` must never have its entry
 * module imported into the host. The registration returned here launches the
 * package's declared command (by default the host's own Deno CLI running the
 * entry module with no extra permissions) through ExternalPluginHost and
 * forwards the legacy Plugin hooks as NDJSON requests, one child process per
 * channel.
 *
 * Channel secrets never travel in the request payload: password-shaped config
 * fields and the channel API key are stripped from the serialized context and
 * are instead resolved by the plugin through the credential broker, which the
 * facade refreshes before every invocation.
 */

import type { PluginInvocationLimits, PluginPackageManifest } from "../api/index.ts"
import type {
	BalanceInfo,
	CheckinResult,
	Plugin,
	PluginContext,
	ProbeResult,
} from "../../../src/types/plugin.ts"
import { ExternalPluginHost } from "./external-host.ts"
import type { ExternalPluginCommand } from "./external-host.ts"
import { CredentialBroker } from "./external-security.ts"
import type { PluginRegistration } from "./registry.ts"

const DEFAULT_EXTERNAL_PLUGIN_LIMITS: PluginInvocationLimits = {
	timeoutMs: 30_000,
	maxActive: 64,
	maxActivePerInstance: 2,
	maxRequestBytes: 1_048_576,
	maxResponseBytes: 4_194_304,
	maxRestarts: 3,
}

/** Well-known credential name carrying the channel API key. */
const API_KEY_CREDENTIAL = "API_KEY"

export interface ExternalPluginRegistrationOptions {
	packageRoot: URL
	/** Absolute entry module URL; required when the manifest omits `runtime`. */
	entryUrl?: URL
	/** Hard override for the launch command; primarily a test seam. */
	command?: ExternalPluginCommand
	/** Floor over `manifest.limits` and the built-in defaults. */
	limits?: PluginInvocationLimits
}

function fileUrlToPath(url: URL): string {
	const raw = decodeURIComponent(url.pathname)
	if (Deno.build.os !== "windows") return raw
	return /^\/[A-Za-z]:/.test(raw) ? raw.slice(1) : raw
}

function resolveLaunchCommand(
	manifest: PluginPackageManifest,
	options: ExternalPluginRegistrationOptions,
): ExternalPluginCommand {
	const runtime = manifest.runtime
	const cwd = fileUrlToPath(options.packageRoot)
	if (runtime?.command) {
		return { command: runtime.command, args: runtime.args ?? [], env: runtime.env ?? {}, cwd }
	}
	if (!options.entryUrl) {
		throw new TypeError("isolated plugin requires a launch command or a package entry")
	}
	return {
		command: Deno.execPath(),
		args: ["run", "--no-check", fileUrlToPath(options.entryUrl)],
		env: runtime?.env ?? {},
		cwd,
	}
}

export class ExternalPluginFacade implements Plugin {
	readonly id: string
	readonly name: string
	readonly description?: string
	readonly version?: string
	readonly fields: Plugin["fields"]
	readonly #manifest: PluginPackageManifest
	readonly #command: ExternalPluginCommand
	readonly #limits: PluginInvocationLimits
	readonly #hosts = new Map<string, ExternalPluginHost>()

	readonly queryBalance?: (ctx: PluginContext) => Promise<BalanceInfo>
	readonly doCheckin?: (ctx: PluginContext) => Promise<CheckinResult>
	readonly discoverModels?: (ctx: PluginContext) => Promise<string[]>
	readonly healthProbe?: (ctx: PluginContext) => Promise<ProbeResult>

	constructor(
		manifest: PluginPackageManifest,
		command: ExternalPluginCommand,
		limits: PluginInvocationLimits,
	) {
		this.#manifest = manifest
		this.#command = command
		this.#limits = limits
		this.id = manifest.id
		this.name = manifest.name
		this.description = manifest.description
		this.version = manifest.version
		this.fields = manifest.config.fields
		if (manifest.hooks?.balance) {
			this.queryBalance = (ctx) => this.#invoke("queryBalance", ctx) as Promise<BalanceInfo>
		}
		if (manifest.hooks?.checkin) {
			this.doCheckin = (ctx) => this.#invoke("doCheckin", ctx) as Promise<CheckinResult>
		}
		if (manifest.hooks?.discoverModels) {
			this.discoverModels = (ctx) => this.#invoke("discoverModels", ctx) as Promise<string[]>
		}
		if (manifest.hooks?.healthProbe) {
			this.healthProbe = (ctx) => this.#invoke("healthProbe", ctx) as Promise<ProbeResult>
		}
	}

	/** Live per-channel child processes; surfaced for lifecycle observability. */
	get activeHosts(): number {
		return this.#hosts.size
	}

	async dispose(): Promise<void> {
		const hosts = [...this.#hosts.values()]
		this.#hosts.clear()
		await Promise.all(hosts.map((host) => host.stop().catch(() => undefined)))
	}

	async #invoke(method: string, ctx: PluginContext): Promise<unknown> {
		const channelId = ctx.channel?.id
		if (!channelId) throw new TypeError("external plugin hook requires a channel id")
		let host = this.#hosts.get(channelId)
		if (!host) {
			host = new ExternalPluginHost({
				manifest: this.#manifest,
				command: this.#command,
				limits: this.#limits,
			})
			this.#hosts.set(channelId, host)
		}
		host.credentialBroker = this.#brokerFor(ctx)
		host.httpClient = ctx.httpClient
		const params = {
			channel: { id: ctx.channel.id, name: ctx.channel.name },
			baseUrl: ctx.baseUrl,
			extra: this.#nonSecretExtra(ctx),
		}
		// Errors propagate to the core hook wrapper; the host heals itself across
		// crashes (auto-restart) and stops (spawn on next invoke), so the facade
		// never drops a host here and dispose() remains the single owner.
		return await host.invoke(method, params, { signal: ctx.signal })
	}

	/** Config fields marked password only travel through the credential broker. */
	#nonSecretExtra(ctx: PluginContext): Record<string, unknown> {
		const secretKeys = new Set(
			this.#manifest.config.fields
				.filter((field) => field.type === "password")
				.map((field) => field.key),
		)
		return Object.fromEntries(
			Object.entries(ctx.extra ?? {}).filter(([key]) => !secretKeys.has(key)),
		)
	}

	#brokerFor(ctx: PluginContext): CredentialBroker {
		const credentials: Record<string, string> = {}
		for (const name of this.#manifest.permissions?.credentials ?? []) {
			if (name === API_KEY_CREDENTIAL) {
				if (ctx.apiKey) credentials[name] = ctx.apiKey
				continue
			}
			const value = ctx.extra?.[name] ?? ctx.extra?.[name.toLowerCase()]
			if (typeof value === "string" && value) credentials[name] = value
		}
		return new CredentialBroker(credentials)
	}
}

/**
 * Build a PluginRegistration for an isolated-process package. One child process
 * serves one channel; disable/uninstall disposes the facade and stops them.
 */
export function createExternalPluginRegistration(
	manifest: PluginPackageManifest,
	options: ExternalPluginRegistrationOptions,
): PluginRegistration<Plugin> {
	if (manifest.trust !== "isolated-process") {
		throw new TypeError("external plugin registration requires isolated-process trust")
	}
	const command = options.command ?? resolveLaunchCommand(manifest, options)
	const limits: PluginInvocationLimits = {
		...DEFAULT_EXTERNAL_PLUGIN_LIMITS,
		...(manifest.limits ?? {}),
		...(options.limits ?? {}),
	}
	return {
		manifest,
		create: () => new ExternalPluginFacade(manifest, command, limits),
		dispose: (instance) =>
			instance instanceof ExternalPluginFacade ? instance.dispose() : undefined,
	}
}
