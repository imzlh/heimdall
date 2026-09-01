import { assertEquals } from "@std/assert"
import { decodeMultipartBody, parseEndpoint, parseInbound } from "./request.ts"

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
		assertEquals(parseEndpoint("/v1/images/edits", headers), "openai.images")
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

Deno.test("parseInbound records which image operation the caller asked for", () => {
	const json = new Headers({ "content-type": "application/json" })
	const edit = parseInbound({
		method: "POST",
		path: "/v1/images/edits",
		search: "",
		headers: json,
		bodyBytes: new TextEncoder().encode(
			JSON.stringify({
				model: "gpt-image-1",
				prompt: "make it blue",
				image: "data:image/png;base64,AA==",
			}),
		),
	})
	const generate = parseInbound({
		method: "POST",
		path: "/v1/images/generations",
		search: "",
		headers: json,
		bodyBytes: new TextEncoder().encode(JSON.stringify({ model: "gpt-image-1", prompt: "a cat" })),
	})

	// Both share one EndpointKind, because they share capability, routing and
	// stats. The operation is recorded separately so rebuilding the upstream path
	// does not have to guess: inferring it from the server-set attachment turned
	// an external client's edit into a generation, which answers "edit this" with
	// an unrelated new picture and no error.
	assertEquals(edit?.endpoint, "openai.images")
	assertEquals(generate?.endpoint, "openai.images")
	assertEquals(edit?.imageOperation, "edits")
	assertEquals(generate?.imageOperation, "generations")

	// Not set for anything that is not an image request.
	const chat = parseInbound({
		method: "POST",
		path: "/v1/chat/completions",
		search: "",
		headers: json,
		bodyBytes: new TextEncoder().encode(JSON.stringify({ model: "m", messages: [] })),
	})
	assertEquals(chat?.imageOperation, undefined)
})

Deno.test("parseInbound rejects JSON primitives and arrays for mutating requests", () => {
	const headers = new Headers({ "content-type": "application/json" })
	for (const body of ["null", "[]", '"text"', "42"]) {
		assertEquals(
			parseInbound({
				method: "POST",
				path: "/v1/chat/completions",
				headers,
				bodyBytes: new TextEncoder().encode(body),
			}),
			null,
		)
	}
	// Model extraction is also safe when called directly with a primitive body.
	// The route-level parser remains the owner of the 400 response.
	assertEquals(
		parseInbound({
			method: "GET",
			path: "/v1/models",
			headers,
			bodyBytes: new TextEncoder().encode("null"),
		})?.endpoint,
		"openai.models",
	)
})

Deno.test("multipart image edits retain scalar and binary parts", async () => {
	const form = new FormData()
	form.set("model", "gpt-image-1")
	form.set("prompt", "make it blue")
	form.append(
		"image[]",
		new File([new Uint8Array([137, 80, 78, 71])], "source.png", {
			type: "image/png",
		}),
	)
	const encoded = new Request("https://gateway.test/v1/images/edits", {
		method: "POST",
		body: form,
	})
	const bodyBytes = new Uint8Array(await encoded.arrayBuffer())
	const multipart = await decodeMultipartBody(bodyBytes, encoded.headers.get("content-type")!)
	const inbound = parseInbound({
		method: "POST",
		path: "/v1/images/edits",
		headers: encoded.headers,
		bodyBytes,
		multipart,
	})

	assertEquals(inbound?.model, "gpt-image-1")
	assertEquals(inbound?.imageOperation, "edits")
	assertEquals(inbound?.multipart?.fields, [
		{ name: "model", value: "gpt-image-1" },
		{ name: "prompt", value: "make it blue" },
	])
	assertEquals(inbound?.multipart?.files[0], {
		field: "image[]",
		name: "source.png",
		mime: "image/png",
		bytes: new Uint8Array([137, 80, 78, 71]),
	})
})
