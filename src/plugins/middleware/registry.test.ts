import { assertEquals, assertRejects } from "@std/assert"
import type { Channel } from "../../../src/types/channel.ts"
import {
	MiddlewareBindingError,
	registerMiddlewareContribution,
	resolveChannelMiddleware,
	unregisterMiddlewareContribution,
} from "./index.ts"

function channel(bindings: NonNullable<Channel["bindings"]>["middleware"]): Channel {
	return {
		id: "middleware-channel",
		name: "middleware channel",
		enabled: true,
		priority: 0,
		apiKey: "secret",
		compat: {},
		bindings: { middleware: bindings },
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	}
}

Deno.test("channel middleware is created in order and receives binding config", () => {
	const calls: string[] = []
	registerMiddlewareContribution("mw-registry-a", {
		create({ binding }) {
			calls.push(String(binding.config.label))
			return {
				id: "a",
				beforeAttempt: () => {
					calls.push("a")
				},
			}
		},
	})
	registerMiddlewareContribution("mw-registry-b", {
		create({ binding }) {
			calls.push(String(binding.config.label))
			return {
				id: "b",
				beforeAttempt: () => {
					calls.push("b")
				},
			}
		},
	})
	try {
		const resolved = resolveChannelMiddleware(channel([
			{ pluginId: "mw-registry-b", config: { label: "b" }, order: 20 },
			{ pluginId: "mw-registry-a", config: { label: "a" }, order: 10 },
		]))
		assertEquals(resolved.missing, [])
		assertEquals(resolved.middleware.map((item) => item.id), ["a", "b"])
		assertEquals(calls, ["a", "b"])
	} finally {
		unregisterMiddlewareContribution("mw-registry-a")
		unregisterMiddlewareContribution("mw-registry-b")
	}
})

Deno.test("disabled and missing bindings are reported without silently bypassing them", () => {
	registerMiddlewareContribution("mw-registry-live", {
		create: () => ({ id: "live" }),
	})
	try {
		const resolved = resolveChannelMiddleware(channel([
			{ pluginId: "mw-registry-disabled", config: {}, enabled: false },
			{ pluginId: "mw-registry-missing", config: {} },
			{ pluginId: "mw-registry-live", config: {} },
		]))
		assertEquals(resolved.missing, ["mw-registry-missing"])
		assertEquals(resolved.middleware.map((item) => item.id), ["live"])
	} finally {
		unregisterMiddlewareContribution("mw-registry-live")
	}
})

Deno.test("invalid factory output is rejected with a plugin-attributed error", async () => {
	registerMiddlewareContribution("mw-registry-invalid", {
		create: () => ({ id: "", beforeAttempt: "not-a-function" } as never),
	})
	try {
		await assertRejects(
			async () =>
				resolveChannelMiddleware(
					channel([{ pluginId: "mw-registry-invalid", config: {} }]),
				),
			MiddlewareBindingError,
			"mw-registry-invalid",
		)
	} finally {
		unregisterMiddlewareContribution("mw-registry-invalid")
	}
})
