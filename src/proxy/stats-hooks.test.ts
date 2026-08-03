import { assertEquals } from "@std/assert"
import { setKvForTesting } from "../store/kv.ts"
import { getDailyStats } from "../store/stats.ts"
import { clearRecentRequests, listRecentRequests } from "../services/logger.ts"
import {
	createBestEffortStatsSink,
	createForwardStatsHooks,
	proxyConsoleLog,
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

Deno.test({
	name: "per-model stats are keyed only by configured models",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await freshKv()
		const { upsertChannel } = await import("../store/channels.ts")
		const { setCapabilities } = await import("../store/capabilities.ts")
		const { invalidateModelCatalog } = await import("../core/models/discovery.ts")
		const { getModelStatsForDate } = await import("../store/stats.ts")
		const { drainStatsSinkForTesting } = await import("./stats-hooks.ts")
		try {
			await upsertChannel({
				id: "ch",
				name: "ch",
				enabled: true,
				priority: 0,
				apiKey: "sk-test",
				compat: { openai: { baseUrl: "https://ch.example" } },
				createdAt: "",
				updatedAt: "",
			})
			await setCapabilities("ch", {
				probedAt: 0,
				openai: {
					reachable: true,
					endpoints: { models: true, chat: true },
					models: ["real-model"],
				},
			})
			invalidateModelCatalog()

			await recordInferenceStart("real-model")
			// A caller can send any string it likes, and it is counted before routing
			// decides nothing can serve it. Each distinct one used to mint its own
			// durable bucket, so a client rotating random ids grew the key space at its
			// full request rate and the admin stats read had to materialize all of it.
			for (let i = 0; i < 50; i++) await recordInferenceStart(`junk-${i}`)
			await drainStatsSinkForTesting()

			const rows = await getModelStatsForDate()
			const buckets = rows.map((row) => row.model).sort()
			assertEquals(buckets, ["(unrecognized)", "real-model"])
			// The configured model keeps its own exact count.
			assertEquals(rows.find((row) => row.model === "real-model")?.counters.requests, 1)
			// The unroutable ones are counted, just not individually: a spike here is
			// itself the signal that clients are asking for models this gateway lacks.
			assertEquals(rows.find((row) => row.model === "(unrecognized)")?.counters.requests, 50)
			// The daily total stays exact either way, which is what the dashboard's
			// headline number reads.
			assertEquals((await getDailyStats()).counters.requests, 51)
		} finally {
			invalidateModelCatalog()
			kv.close()
		}
	},
})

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

Deno.test("resultStatDelta: a cancelled request still accounts for tokens already billed", () => {
	// The provider charges for whatever it generated before the client hung up,
	// so dropping these tokens understates real spend on every abandoned stream.
	assertEquals(
		resultStatDelta(baseOutcome({
			status: 499,
			terminal: "client_cancel",
			usage: { promptTokens: 12, completionTokens: 40, totalTokens: 52 },
		})),
		{ promptTokens: 12, completionTokens: 40, totalTokens: 52 },
	)
	// A cancellation is neither a success nor a failure: the upstream did nothing
	// wrong, so neither counter may move.
	const delta = resultStatDelta(baseOutcome({
		status: 499,
		terminal: "client_cancel",
		usage: { promptTokens: 5, completionTokens: 0, totalTokens: 5 },
	}))
	assertEquals("successes" in delta, false)
	assertEquals("failures" in delta, false)
	assertEquals(delta.promptTokens, 5)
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

Deno.test("proxyConsoleLog: omits PROXY marker when no upstream was contacted", () => {
	const lines: string[] = []
	const original = console.log
	console.log = (...args: unknown[]) => void lines.push(args.map(String).join(" "))
	try {
		proxyConsoleLog("POST", "/v1/chat/completions", 503, {
			protocol: undefined,
			model: "m",
			durationMs: 7,
		})
		proxyConsoleLog("POST", "/v1/messages", 200, {
			protocol: "anthropic",
			model: "m",
			upstream: "Up",
			durationMs: 9,
		})
	} finally {
		console.log = original
	}
	// A request rejected before routing never reached an upstream, so naming a
	// protocol would point incident triage at a provider that was never called.
	assertEquals(lines[0].includes("PROXY:"), false)
	assertEquals(lines[0], "POST /v1/chat/completions 503 (MODEL:m 7ms)")
	assertEquals(lines[1], "POST /v1/messages 200 (PROXY:anthropic MODEL:m UPSTREAM:Up 9ms)")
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
