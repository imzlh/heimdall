/**
 * Integration: forwardInference client_error path records stats via hooks
 * with channel identity, and gateway-level failure must not double-count.
 */
import { assertEquals, assertExists } from "@std/assert"
import { setKvForTesting } from "../store/kv.ts"
import { getHealth, upsertChannel } from "../store/channels.ts"
import { setCapabilities } from "../store/capabilities.ts"
import { getDailyStats } from "../store/stats.ts"
import { clearRecentRequests, listRecentRequests } from "../services/logger.ts"
import type { Channel } from "../types/channel.ts"
import { parseInbound } from "./request.ts"
import { forwardInference } from "./forward.ts"
import {
	createForwardStatsHooks,
	recordInferenceGatewayFailure,
	recordInferenceStart,
} from "./stats-hooks.ts"

async function seedChannel(model: string): Promise<Channel> {
	const channel: Channel = {
		id: "ch-client-err",
		name: "ClientErrChannel",
		enabled: true,
		priority: 100,
		apiKey: "sk-test",
		compat: {
			openai: {
				baseUrl: "https://upstream.test",
				models: [model],
				onlyEndpoint: "chat",
			},
		},
		createdAt: new Date().toISOString(),
		updatedAt: new Date().toISOString(),
	}
	await upsertChannel(channel)
	await setCapabilities(channel.id, {
		probedAt: Date.now(),
		openai: {
			reachable: true,
			endpoints: { chat: true, models: true },
			models: [model],
		},
	})
	return channel
}

Deno.test({
	name: "forwardInference client_error: one failure + channel-aware request log; no double-count",
	// No net: fetch is fully mocked; must match `deno task test` (no --allow-net).
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		clearRecentRequests()
		const model = "client-err-model"
		const channel = await seedChannel(model)

		const originalFetch = globalThis.fetch
		globalThis.fetch = (() =>
			Promise.resolve(
				new Response(JSON.stringify({ error: { message: "bad request" } }), {
					status: 400,
					headers: { "content-type": "application/json" },
				}),
			)) as typeof fetch

		try {
			const body = {
				model,
				messages: [{ role: "user", content: "hi" }],
				stream: false,
			}
			const inbound = parseInbound({
				method: "POST",
				path: "/v1/chat/completions",
				headers: new Headers({ "content-type": "application/json" }),
				bodyBytes: new TextEncoder().encode(JSON.stringify(body)),
			})
			assertExists(inbound)

			const started = Date.now()
			const resultRecorded = { value: false }
			const hooks = createForwardStatsHooks({
				started,
				method: "POST",
				path: "/v1/chat/completions",
				requestedModel: model,
				consoleLog: false,
				resultRecorded,
			})

			await recordInferenceStart(model)
			const res = await forwardInference(inbound, hooks)
			assertEquals(res.status, 400)
			assertEquals(resultRecorded.value, true)

			// Same as proxy-routes: skip gateway when onResult already ran.
			await recordInferenceGatewayFailure(model, {
				started,
				method: "POST",
				path: "/v1/chat/completions",
				status: res.status,
				consoleLog: false,
				skip: resultRecorded.value,
			})

			await new Promise((r) => setTimeout(r, 30))
			const daily = await getDailyStats()
			assertEquals(daily.counters.requests, 1)
			assertEquals(daily.counters.failures, 1)
			assertEquals(daily.counters.successes, 0)

			const recent = listRecentRequests(5)
			const entry = recent.find((e) => e.channelId === channel.id)
			assertExists(entry)
			assertEquals(entry.channelName, channel.name)
			assertEquals(entry.status, 400)
			assertEquals(entry.model, model)
		} finally {
			globalThis.fetch = originalFetch
			kv.close()
		}
	},
})

Deno.test({
	name: "forwardInference no_upstream: records one failure via onResult",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		clearRecentRequests()
		try {
			const model = "no-channel-model"
			const inbound = parseInbound({
				method: "POST",
				path: "/v1/chat/completions",
				headers: new Headers({ "content-type": "application/json" }),
				bodyBytes: new TextEncoder().encode(
					JSON.stringify({
						model,
						messages: [{ role: "user", content: "hi" }],
					}),
				),
			})
			assertExists(inbound)

			const resultRecorded = { value: false }
			const hooks = createForwardStatsHooks({
				started: Date.now(),
				method: "POST",
				path: "/v1/chat/completions",
				requestedModel: model,
				consoleLog: false,
				resultRecorded,
			})
			await recordInferenceStart(model)
			const res = await forwardInference(inbound, hooks)
			assertEquals(res.status, 503)
			assertEquals(resultRecorded.value, true)
			await recordInferenceGatewayFailure(model, {
				started: Date.now(),
				method: "POST",
				path: "/v1/chat/completions",
				status: res.status,
				consoleLog: false,
				skip: resultRecorded.value,
			})
			await new Promise((r) => setTimeout(r, 20))
			const daily = await getDailyStats()
			assertEquals(daily.counters.requests, 1)
			assertEquals(daily.counters.failures, 1)
		} finally {
			kv.close()
		}
	},
})

Deno.test({
	name: "an empty streaming body records one upstream failure and no success",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		clearRecentRequests()
		const model = "empty-stream-stats-model"
		const channel = await seedChannel(model)
		const originalFetch = globalThis.fetch
		globalThis.fetch = (() =>
			Promise.resolve(
				new Response("", {
					headers: { "content-type": "text/event-stream" },
				}),
			)) as typeof fetch
		try {
			const parsed = parseInbound({
				method: "POST",
				path: "/v1/chat/completions",
				headers: new Headers({ "content-type": "application/json" }),
				bodyBytes: new TextEncoder().encode(JSON.stringify({
					model,
					messages: [{ role: "user", content: "hi" }],
					stream: true,
				})),
			})
			assertExists(parsed)
			const resultRecorded = { value: false }
			const hooks = createForwardStatsHooks({
				started: Date.now(),
				method: "POST",
				path: "/v1/chat/completions",
				requestedModel: model,
				consoleLog: false,
				resultRecorded,
			})

			await recordInferenceStart(model)
			const response = await forwardInference(parsed, hooks)
			assertEquals(response.status, 200)
			assertEquals(resultRecorded.value, false)
			assertEquals(await response.text(), "")
			assertEquals(resultRecorded.value, true)
			await new Promise((resolve) => setTimeout(resolve, 30))

			const daily = await getDailyStats()
			assertEquals(daily.counters.requests, 1)
			assertEquals(daily.counters.failures, 1)
			assertEquals(daily.counters.successes, 0)
			assertEquals((await getHealth(channel.id))?.status, "cooldown")
			const recent = listRecentRequests(5).filter((entry) => entry.model === model)
			assertEquals(recent.length, 1)
			assertEquals(recent[0]?.status, 502)
		} finally {
			globalThis.fetch = originalFetch
			kv.close()
		}
	},
})
