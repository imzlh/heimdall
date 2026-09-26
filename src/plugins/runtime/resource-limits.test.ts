import { assertEquals } from "@std/assert"
import { monitorExternalProcessResources } from "./resource-limits.ts"

async function waitForLimit(
	child: Deno.ChildProcess,
	limits: { memoryBytes?: number; cpuTimeMs?: number },
): Promise<"memory" | "cpu"> {
	return await new Promise((resolve, reject) => {
		const timeout = setTimeout(() => {
			stop()
			try {
				child.kill()
			} catch {
				// The child may already have exited.
			}
			reject(new Error("timed out waiting for the resource limit"))
		}, 10_000)
		const stop = monitorExternalProcessResources({
			pid: child.pid,
			limits,
			pollIntervalMs: 25,
			onExceeded: (reason) => {
				clearTimeout(timeout)
				stop()
				try {
					child.kill()
				} catch {
					// The child may already have exited.
				}
				resolve(reason)
			},
		})
	})
}

Deno.test({
	name: "Windows resource monitor detects a real child exceeding its memory limit",
	ignore: Deno.build.os !== "windows",
	async fn() {
		const child = new Deno.Command(Deno.execPath(), {
			args: [
				"eval",
				"const allocations = []; while (true) { allocations.push(new Uint8Array(8 * 1024 * 1024)); await new Promise((resolve) => setTimeout(resolve, 10)); }",
			],
			stdin: "null",
			stdout: "null",
			stderr: "null",
		}).spawn()
		try {
			assertEquals(
				await waitForLimit(child, { memoryBytes: 32 * 1024 * 1024 }),
				"memory",
			)
		} finally {
			try {
				child.kill()
			} catch {
				// The monitor may already have terminated the child.
			}
			await child.status
		}
	},
})

Deno.test({
	name: "Windows resource monitor detects a real child exceeding its CPU limit",
	ignore: Deno.build.os !== "windows",
	async fn() {
		const child = new Deno.Command(Deno.execPath(), {
			args: ["eval", "let value = 0; while (true) value = Math.sqrt(value + 1);"],
			stdin: "null",
			stdout: "null",
			stderr: "null",
		}).spawn()
		try {
			assertEquals(await waitForLimit(child, { cpuTimeMs: 100 }), "cpu")
		} finally {
			try {
				child.kill()
			} catch {
				// The monitor may already have terminated the child.
			}
			await child.status
		}
	},
})
