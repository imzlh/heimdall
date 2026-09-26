import { assertEquals, assertRejects, assertThrows } from "@std/assert"
import { BusinessCapabilityRegistry } from "./capabilities.ts"

Deno.test("BusinessCapabilityRegistry selects role-bound Phase 8 capabilities", async () => {
	const registry = new BusinessCapabilityRegistry()
	registry.register({
		id: "tool.echo",
		role: "tool",
		invoke: async (input) => input,
	})
	assertEquals(registry.list("tool").map((capability) => capability.id), ["tool.echo"])
	assertEquals(
		await registry.get<string, string>("tool.echo")?.invoke("ok", {
			deadline: Date.now() + 1_000,
		}),
		"ok",
	)
})

Deno.test("BusinessCapabilityRegistry rejects duplicate ids", () => {
	const registry = new BusinessCapabilityRegistry()
	const capability = {
		id: "audit.default",
		role: "audit" as const,
		invoke: async () => undefined,
	}
	registry.register(capability)
	assertThrows(() => registry.register(capability), TypeError, "duplicate business capability id")
})

Deno.test("business capability cancellation remains owned by the caller", async () => {
	const registry = new BusinessCapabilityRegistry()
	registry.register({
		id: "operation.cancel",
		role: "operation",
		invoke: (_input, context) =>
			new Promise((_resolve, reject) => {
				context.signal?.addEventListener("abort", () => reject(context.signal?.reason), {
					once: true,
				})
			}),
	})
	const controller = new AbortController()
	const invocation = registry.get("operation.cancel")!.invoke(undefined, {
		signal: controller.signal,
		deadline: Date.now() + 1_000,
	})
	controller.abort(new Error("cancelled by core"))
	await assertRejects(() => invocation, Error, "cancelled by core")
})

Deno.test("BusinessCapabilityRegistry hard-stops a capability that ignores its deadline", async () => {
	const registry = new BusinessCapabilityRegistry()
	registry.register({
		id: "operation.deadline-ignored",
		role: "operation",
		invoke: () => new Promise(() => {}),
	})
	const started = Date.now()
	await assertRejects(
		() =>
			registry.get("operation.deadline-ignored")!.invoke(undefined, {
				deadline: Date.now() + 20,
			}),
		Error,
		"timed out",
	)
	if (Date.now() - started >= 1_000) throw new Error("capability deadline was not enforced")
})

Deno.test("BusinessCapabilityRegistry aborts a capability that ignores caller cancellation", async () => {
	const registry = new BusinessCapabilityRegistry()
	registry.register({
		id: "operation.cancel-ignored",
		role: "operation",
		invoke: () => new Promise(() => {}),
	})
	const controller = new AbortController()
	const invocation = registry.get("operation.cancel-ignored")!.invoke(undefined, {
		signal: controller.signal,
		deadline: Date.now() + 1_000,
	})
	controller.abort(new Error("cancelled by caller"))
	await assertRejects(() => invocation, Error, "cancelled by caller")
})

Deno.test("a non-interactive role is capped at two concurrent invocations", async () => {
	const registry = new BusinessCapabilityRegistry()
	let release!: () => void
	const gate = new Promise<void>((resolve) => {
		release = resolve
	})
	registry.register({
		id: "operation.slow",
		role: "operation",
		invoke: () => gate,
	})
	const cap = registry.get("operation.slow")!
	const ctx = () => ({ deadline: Date.now() + 10_000 })
	const first = cap.invoke(undefined, ctx())
	const second = cap.invoke(undefined, ctx())
	// The third concurrent call is rejected by the per-instance cap.
	await assertRejects(
		() => cap.invoke(undefined, ctx()),
		Error,
		"plugin hook capacity exhausted",
	)
	release()
	await Promise.all([first, second])
})

Deno.test("authentication and ui roles are exempt from the concurrency cap", async () => {
	for (const role of ["authentication", "ui"] as const) {
		const registry = new BusinessCapabilityRegistry()
		let release!: () => void
		const gate = new Promise<void>((resolve) => {
			release = resolve
		})
		registry.register({
			id: `${role}.slow`,
			role,
			invoke: () => gate,
		})
		const cap = registry.get(`${role}.slow`)!
		const ctx = () => ({ deadline: Date.now() + 10_000 })
		// Many operator-triggered calls may overlap (e.g. a stalled token refresh
		// while the operator retries); none is rejected for capacity.
		const inflight = [
			cap.invoke(undefined, ctx()),
			cap.invoke(undefined, ctx()),
			cap.invoke(undefined, ctx()),
		]
		release()
		await Promise.all(inflight)
	}
})
