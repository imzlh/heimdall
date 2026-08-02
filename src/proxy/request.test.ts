import { assertEquals } from "@std/assert"
import { parseEndpoint, parseInbound } from "./request.ts"

const ANTHROPIC = new Headers({ "anthropic-version": "2023-06-01" })
const OPENAI = new Headers({ authorization: "Bearer sk-test" })

Deno.test("parseEndpoint maps a bare catalog path to the OpenAI listing", () => {
	assertEquals(parseEndpoint("/v1/models"), "openai.models")
	assertEquals(parseEndpoint("/v1/models", OPENAI), "openai.models")
})

Deno.test("parseEndpoint maps a catalog path to the Anthropic listing for Anthropic clients", () => {
	assertEquals(parseEndpoint("/v1/models", ANTHROPIC), "anthropic.models")
	assertEquals(parseEndpoint("/v1/models/claude-3-opus", ANTHROPIC), "anthropic.models")
	assertEquals(parseEndpoint("/v1/models?limit=5", ANTHROPIC), "anthropic.models")
})

Deno.test("parseEndpoint reads anthropic-version case-insensitively", () => {
	// Header names are case-insensitive on the wire, and SDKs differ in casing;
	// missing the signal would serve an Anthropic client the OpenAI body.
	const headers = new Headers({ "Anthropic-Version": "2023-06-01" })
	assertEquals(parseEndpoint("/v1/models", headers), "anthropic.models")
})

Deno.test("parseEndpoint does not treat x-api-key as an Anthropic signal", () => {
	// The gateway accepts x-api-key as a way to present the proxy key, so an
	// OpenAI client may authenticate with it and must still get the OpenAI shape.
	const headers = new Headers({ "x-api-key": "sk-test" })
	assertEquals(parseEndpoint("/v1/models", headers), "openai.models")
})

Deno.test("parseEndpoint leaves non-catalog endpoints unaffected by protocol headers", () => {
	// Only the catalog path is protocol-ambiguous; every other suffix already
	// encodes its protocol, so the header must not reclassify it.
	for (const headers of [undefined, OPENAI, ANTHROPIC]) {
		assertEquals(parseEndpoint("/v1/chat/completions", headers), "openai.chat")
		assertEquals(parseEndpoint("/v1/completions", headers), "openai.completions")
		assertEquals(parseEndpoint("/v1/responses", headers), "openai.responses")
		assertEquals(parseEndpoint("/v1/embeddings", headers), "openai.embeddings")
		assertEquals(parseEndpoint("/v1/images/generations", headers), "openai.images")
		assertEquals(parseEndpoint("/v1/messages", headers), "anthropic.messages")
		assertEquals(parseEndpoint("/v1/nonsense", headers), null)
	}
})

Deno.test("parseInbound carries the client protocol into the endpoint", () => {
	const anthropic = parseInbound({
		method: "GET",
		path: "/v1/models",
		headers: ANTHROPIC,
		bodyBytes: null,
	})
	assertEquals(anthropic?.endpoint, "anthropic.models")

	const openai = parseInbound({
		method: "GET",
		path: "/v1/models",
		headers: OPENAI,
		bodyBytes: null,
	})
	assertEquals(openai?.endpoint, "openai.models")
})
