import { assertEquals } from "@std/assert"
import type { Channel, ResolvedRoute } from "../../types/channel.ts"
import type { SourceCapabilitySnapshot, SourceRouteResolver } from "./capability.ts"
import type { SourceExecutor } from "./types.ts"
import {
	legacyHttpSourceExecutor,
	legacyHttpSourceResolver,
	resolveSourceExecutor,
	sourceRouteResolverForChannel,
} from "./index.ts"
import { registerSourceContribution, unregisterSourceContribution } from "./registry.ts"

function channel(overrides: Partial<Channel> = {}): Channel {
	return {
		id: "ch-1",
		name: "test",
		enabled: true,
		priority: 0,
		apiKey: "key",
		compat: {
			openai: { level: "full", baseUrl: "https://example.com" },
			anthropic: { level: "none", baseUrl: "" },
		},
		createdAt: "2026-01-01T00:00:00Z",
		updatedAt: "2026-01-01T00:00:00Z",
		...overrides,
	}
}

const fakeResolver: SourceRouteResolver = {
	id: "fake-source",
	describe(): SourceCapabilitySnapshot[] {
		return []
	},
	resolve() {
		return null
	},
}

const fakeExecutor: SourceExecutor = {
	id: "fake-executor",
	execute(): Promise<import("../../proxy/attempt.ts").AttemptOutcome> {
		throw new Error("not executed in this test")
	},
}

Deno.test("routing falls back to the kernel HTTP source without any contribution", () => {
	assertEquals(sourceRouteResolverForChannel(channel()), legacyHttpSourceResolver)
	// An account plugin (balance/check-in) must not change source routing.
	assertEquals(
		sourceRouteResolverForChannel(channel({ pluginId: "some-balance-plugin" })),
		legacyHttpSourceResolver,
	)
	assertEquals(
		resolveSourceExecutor({ channel: channel() } as ResolvedRoute),
		legacyHttpSourceExecutor,
	)
})

Deno.test("a registered contribution takes over routing and execution, and unloading restores the kernel default", () => {
	const ch = channel({ pluginId: "fake-source-plugin" })
	registerSourceContribution("fake-source-plugin", {
		resolver: fakeResolver,
		executor: fakeExecutor,
	})
	try {
		assertEquals(sourceRouteResolverForChannel(ch), fakeResolver)
		assertEquals(resolveSourceExecutor({ channel: ch } as ResolvedRoute), fakeExecutor)
		// The route's own binding also resolves to the contribution.
		assertEquals(
			resolveSourceExecutor({
				channel: channel(),
				source: { pluginId: "fake-source-plugin", config: {} },
			} as ResolvedRoute),
			fakeExecutor,
		)
	} finally {
		unregisterSourceContribution("fake-source-plugin")
	}
	assertEquals(sourceRouteResolverForChannel(ch), legacyHttpSourceResolver)
	assertEquals(resolveSourceExecutor({ channel: ch } as ResolvedRoute), legacyHttpSourceExecutor)
})

Deno.test("a channel whose explicitly bound source plugin is missing is declined, not mis-routed", () => {
	const ch = channel({ bindings: { source: { pluginId: "removed-plugin", config: {} } } })
	assertEquals(sourceRouteResolverForChannel(ch), undefined)
})

Deno.test("contributions resolve through the explicit source binding over the account plugin", () => {
	const ch = channel({
		pluginId: "account-plugin",
		bindings: { source: { pluginId: "bound-source-plugin", config: {} } },
	})
	registerSourceContribution("bound-source-plugin", { resolver: fakeResolver })
	try {
		assertEquals(sourceRouteResolverForChannel(ch), fakeResolver)
	} finally {
		unregisterSourceContribution("bound-source-plugin")
	}
})
