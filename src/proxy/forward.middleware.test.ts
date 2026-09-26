import { assertEquals, assertExists } from "@std/assert"
import {
	registerMiddlewareContribution,
	unregisterMiddlewareContribution,
} from "../plugins/middleware/index.ts"
import { setCapabilities } from "../store/capabilities.ts"
import { setKvForTesting } from "../store/kv.ts"
import { upsertChannel } from "../store/channels.ts"
import type { Channel } from "../types/channel.ts"
import { drainHealthSinkForTesting, forwardInference } from "./forward.ts"
import { parseInbound } from "./request.ts"

function inbound(model: string) {
	const request = parseInbound({
		method: "POST",
		path: "/v1/chat/completions",
		headers: new Headers({ "content-type": "application/json" }),
		bodyBytes: new TextEncoder().encode(JSON.stringify({
			model,
			messages: [{ role: "user", content: "hello" }],
		})),
	})
	assertExists(request)
	return request
}

function channel(): Channel {
	return {
		id: "middleware-forward-channel",
		name: "middleware forward channel",
		enabled: true,
		priority: 1,
		apiKey: "channel-key",
		compat: {
			openai: {
				baseUrl: "https://middleware-forward.example",
				models: ["middleware-model"],
				onlyEndpoint: "chat",
			},
		},
		bindings: {
			middleware: [{
				pluginId: "middleware-forward-plugin",
				role: "middleware",
				config: { marker: "bound" },
			}],
		},
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	}
}

Deno.test({
	name: "bound middleware participates in the real forwarding path",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const originalFetch = globalThis.fetch
		let seenMarker: string | null = null
		registerMiddlewareContribution("middleware-forward-plugin", {
			create({ binding }) {
				return {
					id: "forward-marker",
					transformRequest(_context, request) {
						seenMarker = String(binding.config.marker)
						request.headers.set("x-plugin-marker", seenMarker)
						return request
					},
				}
			},
		})
		try {
			await upsertChannel(channel())
			await setCapabilities("middleware-forward-channel", {
				probedAt: Date.now(),
				openai: {
					reachable: true,
					endpoints: { chat: true },
					models: ["middleware-model"],
				},
			})
			globalThis.fetch = ((_input, init) => {
				assertEquals(new Headers(init?.headers).get("x-plugin-marker"), "bound")
				return Promise.resolve(Response.json({
					id: "completion",
					object: "chat.completion",
					choices: [{
						index: 0,
						message: { role: "assistant", content: "ok" },
						finish_reason: "stop",
					}],
					usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
				}))
			}) as typeof fetch
			const response = await forwardInference(inbound("middleware-model"))
			assertEquals(response.status, 200)
			assertEquals(seenMarker, "bound")
		} finally {
			globalThis.fetch = originalFetch
			unregisterMiddlewareContribution("middleware-forward-plugin")
			await drainHealthSinkForTesting()
			kv.close()
		}
	},
})
