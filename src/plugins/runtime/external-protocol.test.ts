import { assertEquals, assertRejects } from "@std/assert"
import { PLUGIN_API_VERSION } from "../api/index.ts"
import {
	ExternalPluginProtocolError,
	negotiatePluginApiVersion,
	parseExternalPluginInbound,
} from "./external-protocol.ts"

Deno.test("external plugin API negotiation selects the supported host version", () => {
	assertEquals(negotiatePluginApiVersion(["0", PLUGIN_API_VERSION]), PLUGIN_API_VERSION)
})

Deno.test("external plugin API negotiation rejects incompatible versions", async () => {
	await assertRejects(
		() => Promise.resolve().then(() => negotiatePluginApiVersion(["0", "2"])),
		TypeError,
		"does not support API version",
	)
})

Deno.test("external plugin inbound parser rejects incomplete result frames", async () => {
	await assertRejects(
		() =>
			Promise.resolve().then(() =>
				parseExternalPluginInbound({ type: "result", id: "request-1" })
			),
		ExternalPluginProtocolError,
		"result payload is required",
	)
})

Deno.test("external plugin inbound parser validates broker request methods", async () => {
	await assertRejects(
		() =>
			Promise.resolve().then(() =>
				parseExternalPluginInbound({
					type: "broker_request",
					id: "broker-1",
					method: "shell.exec",
				})
			),
		ExternalPluginProtocolError,
		"broker request method is invalid",
	)
})
