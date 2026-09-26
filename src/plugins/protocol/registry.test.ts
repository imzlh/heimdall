import { assertEquals, assertThrows } from "@std/assert"
import type { EndpointKind } from "../../types/protocol.ts"
import {
	getProtocolDefinition,
	listProtocolDefinitions,
	parseProtocolEndpoint,
	registerProtocol,
	unregisterProtocol,
} from "./index.ts"

Deno.test("protocol registry exposes sorted built-ins and parser delegates", () => {
	assertEquals(listProtocolDefinitions().map((item) => item.key), ["anthropic", "openai"])
	assertEquals(getProtocolDefinition("openai")?.name, "OpenAI")
	assertEquals(parseProtocolEndpoint("/v1/chat/completions"), "openai.chat" as EndpointKind)
	assertEquals(
		parseProtocolEndpoint("/v1/models", new Headers({ "anthropic-version": "2023-06-01" })),
		"anthropic.models" as EndpointKind,
	)
})

Deno.test("protocol registry rejects duplicate keys and protects built-ins", async () => {
	const openai = getProtocolDefinition("openai")!
	assertThrows(
		() => registerProtocol(openai),
		TypeError,
		"duplicate protocol key",
	)
	assertThrows(
		() => unregisterProtocol("openai"),
		Error,
		"cannot unregister",
	)
})

// Keep the registry clean for tests that register an extension protocol.
Deno.test("protocol registry accepts and sorts extension definitions", () => {
	const definition = {
		key: "zz-test",
		id: "test",
		name: "Test",
		protocol: "openai" as const,
		compatKey: "openai",
		operations: [],
		plugin: {
			id: "test",
			protocol: "openai" as const,
			operations: [],
			parseEndpoint: () => null,
		},
	}
	registerProtocol(definition)
	try {
		assertEquals(listProtocolDefinitions().at(-1)?.key, "zz-test")
	} finally {
		unregisterProtocol("zz-test")
	}
})
