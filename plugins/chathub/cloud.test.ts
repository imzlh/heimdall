import { assert, assertEquals } from "@std/assert"
import { deleteCloudConversation } from "./cloud.ts"

Deno.test("a cloud delete posts the DeleteConversation action with a bearer token", async () => {
	const originalFetch = globalThis.fetch
	let capturedUrl = ""
	let capturedAuth = ""
	let capturedBody: Record<string, unknown> | undefined
	globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
		capturedUrl = String(url)
		capturedAuth = new Headers(init?.headers).get("authorization") ?? ""
		capturedBody = init?.body ? JSON.parse(String(init.body)) : undefined
		return Promise.resolve(new Response("{}", { status: 200 }))
	}) as typeof fetch
	try {
		const ok = await deleteCloudConversation("cloud-token", "conv-42")
		assert(ok)
		assertEquals(capturedUrl, "https://m365.cloud.microsoft/chat")
		assertEquals(capturedAuth, "Bearer cloud-token")
		assertEquals(capturedBody?.action, "DeleteConversation")
		assertEquals(capturedBody?.conversationId, "conv-42")
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("a cloud delete short-circuits without a token or conversation id", async () => {
	const originalFetch = globalThis.fetch
	let called = false
	globalThis.fetch = (() => {
		called = true
		return Promise.resolve(new Response("{}", { status: 200 }))
	}) as typeof fetch
	try {
		assertEquals(await deleteCloudConversation("", "conv-1"), false)
		assertEquals(await deleteCloudConversation("token", ""), false)
		assertEquals(called, false)
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("a non-2xx cloud response reports failure without throwing", async () => {
	const originalFetch = globalThis.fetch
	globalThis.fetch =
		(() => Promise.resolve(new Response("nope", { status: 403 }))) as typeof fetch
	try {
		assertEquals(await deleteCloudConversation("token", "conv-1"), false)
	} finally {
		globalThis.fetch = originalFetch
	}
})

Deno.test("a transport error is swallowed and reported as failure", async () => {
	const originalFetch = globalThis.fetch
	globalThis.fetch = (() => Promise.reject(new Error("network down"))) as typeof fetch
	try {
		assertEquals(await deleteCloudConversation("token", "conv-1"), false)
	} finally {
		globalThis.fetch = originalFetch
	}
})
