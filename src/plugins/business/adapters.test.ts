import { assertEquals, assertRejects, assertThrows } from "@std/assert"
import { businessCapability } from "./adapters.ts"

Deno.test("business capability adapter preserves role, input, and context", async () => {
	const capability = businessCapability<{ value: string }, string>({
		id: "operation.echo",
		role: "operation",
		run: (input, context) => `${input.value}:${context.deadline > Date.now()}`,
	})
	assertEquals(capability.id, "operation.echo")
	assertEquals(capability.role, "operation")
	assertEquals(
		await capability.invoke({ value: "ok" }, { deadline: Date.now() + 1_000 }),
		"ok:true",
	)
})

Deno.test("business capability adapter rejects an empty id", () => {
	assertThrows(
		() => businessCapability({ id: " ", role: "tool", run: () => undefined }),
		TypeError,
		"id is required",
	)
})

Deno.test("business capability adapter preserves caller cancellation", async () => {
	const controller = new AbortController()
	controller.abort(new Error("cancelled by core"))
	const capability = businessCapability({
		id: "operation.cancelled",
		role: "operation",
		run: () => "must not run",
	})
	await assertRejects(
		() =>
			capability.invoke(undefined, {
				signal: controller.signal,
				deadline: Date.now() + 1_000,
			}),
		Error,
		"cancelled by core",
	)
})

Deno.test("business capability adapter rejects an expired deadline", async () => {
	const capability = businessCapability({
		id: "operation.expired",
		role: "operation",
		run: () => "must not run",
	})
	await assertRejects(
		() => capability.invoke(undefined, { deadline: Date.now() - 1 }),
		DOMException,
		"deadline exceeded",
	)
})

Deno.test("business capability adapter passes through presentation metadata", () => {
	const capability = businessCapability({
		id: "operation.presentation",
		role: "operation",
		title: "Echo",
		description: "Echo capability",
		channelAction: {
			title: "Run",
			icon: "zap",
			confirm: "Proceed?",
		},
		run: () => undefined,
	})
	assertEquals(capability.title, "Echo")
	assertEquals(capability.description, "Echo capability")
	assertEquals(capability.channelAction, {
		title: "Run",
		icon: "zap",
		confirm: "Proceed?",
	})
})
