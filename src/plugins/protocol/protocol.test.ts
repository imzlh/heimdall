import { assertEquals } from "@std/assert"
import { parseProtocolEndpoint } from "./index.ts"

Deno.test("protocol adapters preserve OpenAI and Anthropic endpoint parity", () => {
	assertEquals(parseProtocolEndpoint("/v1/chat/completions"), "openai.chat")
	assertEquals(parseProtocolEndpoint("/v1/responses"), "openai.responses")
	assertEquals(parseProtocolEndpoint("/v1/images/edits"), "openai.images")
	assertEquals(parseProtocolEndpoint("/v1/messages"), "anthropic.messages")
	assertEquals(parseProtocolEndpoint("/v1/models"), "openai.models")
	assertEquals(
		parseProtocolEndpoint(
			"/v1/models",
			new Headers({ "anthropic-version": "2023-06-01" }),
		),
		"anthropic.models",
	)
	assertEquals(parseProtocolEndpoint("/v1/nonsense"), null)
})
