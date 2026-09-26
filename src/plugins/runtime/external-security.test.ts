import { assertEquals, assertThrows } from "@std/assert"
import {
	assertNetworkPermission,
	CredentialBroker,
	PluginPermissionError,
} from "./external-security.ts"

Deno.test("credential broker exposes only explicitly allowed named credentials", () => {
	const broker = new CredentialBroker({ upstream: "secret", hidden: "other" })
	assertEquals(broker.resolve("upstream", { credentials: ["upstream"] }), "secret")
	assertThrows(
		() => broker.resolve("hidden", { credentials: ["upstream"] }),
		PluginPermissionError,
		"permission denied",
	)
})

Deno.test("credential broker rejects unavailable credentials without exposing values", () => {
	const broker = new CredentialBroker({ upstream: "secret" })
	assertThrows(
		() => broker.resolve("missing", { credentials: ["missing"] }),
		PluginPermissionError,
		"credential is unavailable: missing",
	)
})

Deno.test("external plugin networking is restricted to exact allowlisted origins", () => {
	const permissions = { network: ["https://allowed.example"] }
	assertNetworkPermission(new URL("https://allowed.example/v1/resource"), permissions)
	assertThrows(
		() => assertNetworkPermission(new URL("https://sub.allowed.example/v1"), permissions),
		PluginPermissionError,
		"network origin denied",
	)
	assertThrows(
		() => assertNetworkPermission(new URL("file:///private/config"), permissions),
		PluginPermissionError,
		"network protocol denied",
	)
})
