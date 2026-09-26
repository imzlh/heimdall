import type { PluginInvocationLimits } from "../api/index.ts"

export interface ExternalProcessResourceMonitorOptions {
	pid: number
	limits: Pick<PluginInvocationLimits, "memoryBytes" | "cpuTimeMs">
	onExceeded: (reason: "memory" | "cpu") => void
	pollIntervalMs?: number
}

/**
 * Monitor an isolated plugin process using Windows' built-in process counters.
 * The process remains kill-isolated by ExternalPluginHost, while this monitor
 * provides the practical CPU and private-working-set enforcement available to
 * a Deno host without loading native extensions.
 */
export function monitorExternalProcessResources(
	options: ExternalProcessResourceMonitorOptions,
): () => void {
	if (Deno.build.os !== "windows") return () => {}
	if (!options.limits.memoryBytes && !options.limits.cpuTimeMs) return () => {}

	let stopped = false
	let polling = false
	const poll = async () => {
		if (stopped || polling) return
		polling = true
		try {
			const script = [
				`$p = Get-Process -Id ${options.pid} -ErrorAction Stop`,
				`[Console]::Out.Write(($p.PrivateMemorySize64.ToString() + ',' + (($p.TotalProcessorTime.TotalMilliseconds).ToString([Globalization.CultureInfo]::InvariantCulture))))`,
			].join("; ")
			const systemRoot = Deno.env.get("SystemRoot") ?? Deno.env.get("WINDIR") ?? "C:\\Windows"
			const powershell = `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`
			const output = await new Deno.Command(powershell, {
				args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
				stdout: "piped",
				stderr: "null",
			}).output()
			if (!output.success || stopped) return
			const [memoryText, cpuText] = new TextDecoder().decode(output.stdout).trim().split(",")
			const memoryBytes = Number(memoryText)
			const cpuTimeMs = Number(cpuText)
			if (options.limits.memoryBytes && memoryBytes > options.limits.memoryBytes) {
				stopped = true
				options.onExceeded("memory")
			} else if (options.limits.cpuTimeMs && cpuTimeMs > options.limits.cpuTimeMs) {
				stopped = true
				options.onExceeded("cpu")
			}
		} catch {
			// Process exit and transient counter failures are handled by the host.
		} finally {
			polling = false
		}
	}

	const timer = setInterval(() => void poll(), options.pollIntervalMs ?? 100)
	void poll()
	return () => {
		stopped = true
		clearInterval(timer)
	}
}
