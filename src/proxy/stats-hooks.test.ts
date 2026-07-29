import { assertEquals } from "@std/assert"
import { setKvForTesting } from "../store/kv.ts"
import { getDailyStats } from "../store/stats.ts"
import { clearRecentRequests, listRecentRequests } from "../services/logger.ts"
import {
	createBestEffortStatsSink,
	createForwardStatsHooks,
	recordInferenceGatewayFailure,
	recordInferenceStart,
	resultStatDelta,
} from "./stats-hooks.ts"
import type { ForwardOutcome } from "./forward.ts"
import { MAX_MODEL_ID_CHARS } from "../config/constants.ts"

async function freshKv(): Promise<Deno.Kv> {
	const kv = await Deno.openKv(":memory:")
	setKvForTesting(kv)
	clearRecentRequests()
	return kv
}

function baseOutcome(
	partial: Partial<ForwardOutcome> & Pick<ForwardOutcome, "terminal" | "status">,
): ForwardOutcome {
	return {
		channelId: "c",
		channelName: "n",
		requestedModel: "m",
		upstreamProtocol: "openai",
		stream: false,
		...partial,
	}
}

Deno.test("resultStatDelta: success includes token usage", () => {
	const delta = resultStatDelta(baseOutcome({
		status: 200,
		terminal: "success",
		usage: { promptTokens: 3, completionTokens: 4, totalTokens: 7 },
	}))
	assertEquals(delta, {
		successes: 1,
		promptTokens: 3,
		completionTokens: 4,
		totalTokens: 7,
	})
})

Deno.test("resultStatDelta: failure terminals map to failures:1; cancel is empty", () => {
	assertEquals(resultStatDelta(baseOutcome({ status: 502, terminal: "upstream_error" })), {
		failures: 1,
	})
	assertEquals(resultStatDelta(baseOutcome({ status: 400, terminal: "client_error" })), {
		failures: 1,
	})
	assertEquals(resultStatDelta(baseOutcome({ status: 503, terminal: "no_upstream" })), {
		failures: 1,
	})
	assertEquals(resultStatDelta(baseOutcome({ status: 499, terminal: "client_cancel" })), {})
})

Deno.test("best-effort stats sink bounds running and queued writes", async () => {
	const releases: Array<() => void> = []
	const sink = createBestEffortStatsSink(
		() => new Promise<void>((resolve) => releases.push(resolve)),
		{ concurrency: 2, maxPending: 3 },
	)
	const writes = Array.from(
		{ length: 10 },
		(_, i) => sink.enqueue(`model-${i}`, { requests: 1 }),
	)

	assertEquals(sink.snapshot(), { active: 2, queued: 1, dropped: 7 })
	while (sink.snapshot().active > 0 || sink.snapshot().queued > 0) {
		for (const release of releases.splice(0)) release()
		await new Promise((resolve) => setTimeout(resolve, 0))
	}
	await Promise.all(writes)
	assertEquals(sink.snapshot(), { active: 0, queued: 0, dropped: 7 })
})

Deno.test("best-effort stats sink never retains an oversized model id", async () => {
	let retained = ""
	let release!: () => void
	const sink = createBestEffortStatsSink(
		(model) => {
			retained = model
			return new Promise<void>((resolve) => release = resolve)
		},
		{ concurrency: 1, maxPending: 1 },
	)
	const pending = sink.enqueue("x".repeat(MAX_MODEL_ID_CHARS + 1), { requests: 1 })
	assertEquals(retained, "")
	release()
	await pending
})

Deno.test({
	name: "createForwardStatsHooks: records successes + tokens into daily stats",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await freshKv()
		try {
			await recordInferenceStart("gpt-test")
			const hooks = createForwardStatsHooks({
				started: Date.now() - 10,
				method: "POST",
				path: "/v1/chat/completions",
				requestedModel: "gpt-test",
				consoleLog: false,
			})
			await hooks.onResult?.(baseOutcome({
				channelId: "ch1",
				channelName: "Channel",
				requestedModel: "gpt-test",
				stream: true,
				status: 200,
				terminal: "success",
				usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
			}))
			await new Promise((r) => setTimeout(r, 20))
			const daily = await getDailyStats()
			assertEquals(daily.counters.requests, 1)
			assertEquals(daily.counters.successes, 1)
			assertEquals(daily.counters.promptTokens, 10)
			assertEquals(daily.counters.completionTokens, 5)
			assertEquals(daily.counters.totalTokens, 15)
			const recent = listRecentRequests(1)
			assertEquals(recent[0]?.totalTokens, 15)
			assertEquals(recent[0]?.path, "/v1/chat/completions")
		} finally {
			kv.close()
		}
	},
})

Deno.test({
	name: "createForwardStatsHooks: client_error records one failure + channel in request log",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await freshKv()
		try {
			await recordInferenceStart("err-model")
			const resultRecorded = { value: false }
			const hooks = createForwardStatsHooks({
				started: Date.now() - 5,
				method: "POST",
				path: "/v1/chat/completions",
				requestedModel: "err-model",
				consoleLog: false,
				resultRecorded,
			})
			await hooks.onResult?.(baseOutcome({
				channelId: "ch-4xx",
				channelName: "FourXX",
				requestedModel: "err-model",
				status: 400,
				terminal: "client_error",
			}))
			await new Promise((r) => setTimeout(r, 20))
			assertEquals(resultRecorded.value, true)
			const daily = await getDailyStats()
			assertEquals(daily.counters.requests, 1)
			assertEquals(daily.counters.failures, 1)
			assertEquals(daily.counters.successes, 0)
			const recent = listRecentRequests(1)[0]
			assertEquals(recent?.channelId, "ch-4xx")
			assertEquals(recent?.channelName, "FourXX")
			assertEquals(recent?.status, 400)
		} finally {
			kv.close()
		}
	},
})

Deno.test({
	name: "failure ownership: onResult + gateway failure with skip does not double-count",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await freshKv()
		try {
			const model = "double-guard"
			await recordInferenceStart(model)
			const resultRecorded = { value: false }
			const hooks = createForwardStatsHooks({
				started: Date.now(),
				method: "POST",
				path: "/v1/chat/completions",
				requestedModel: model,
				consoleLog: false,
				resultRecorded,
			})
			// Simulate the shipped path: onResult owns the failure, then gateway
			// checks resultRecorded and skips.
			await hooks.onResult?.(baseOutcome({
				channelId: "ch",
				channelName: "N",
				requestedModel: model,
				status: 400,
				terminal: "client_error",
			}))
			await recordInferenceGatewayFailure(model, {
				started: Date.now(),
				method: "POST",
				path: "/v1/chat/completions",
				status: 400,
				consoleLog: false,
				skip: resultRecorded.value,
			})
			// If skip were ignored, a second call without skip would add another failure —
			// prove skip is required and that the single-owner path yields failures === 1.
			await new Promise((r) => setTimeout(r, 20))
			const daily = await getDailyStats()
			assertEquals(daily.counters.failures, 1)

			// Control: without skip, gateway would add a second failure (document ownership).
			await recordInferenceGatewayFailure(model, {
				started: Date.now(),
				method: "POST",
				path: "/v1/chat/completions",
				status: 400,
				consoleLog: false,
				skip: false,
			})
			await new Promise((r) => setTimeout(r, 20))
			assertEquals((await getDailyStats()).counters.failures, 2)
		} finally {
			kv.close()
		}
	},
})
