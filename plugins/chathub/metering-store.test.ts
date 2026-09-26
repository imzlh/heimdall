import { assert, assertEquals } from "@std/assert"
import { setKvForTesting } from "../../src/store/kv.ts"
import {
	type ChatHubMeteringSnapshot,
	formatMeteringSummary,
	getChatHubMetering,
	recordChatHubMetering,
} from "./metering-store.ts"
import type { ChatHubThrottling } from "./protocol/mod.ts"

async function freshKv(): Promise<Deno.Kv> {
	const kv = await Deno.openKv(":memory:")
	setKvForTesting(kv)
	return kv
}

const throttling: ChatHubThrottling = {
	maxNumUserMessagesInConversation: 600,
	numUserMessagesInConversation: 3,
	metering: {
		LLMOnly: { remainingAllowance: 100 },
		ImageGeneration: { remainingAllowance: 100 },
		GraphicArt: { remainingAllowance: 0 },
		ClaudeOpusQuery: { remainingAllowance: 75 },
		SomeReservedPool: { remainingAllowance: 0 },
	},
}

Deno.test("recording flattens the metering table and counters, and reads back", async () => {
	const kv = await freshKv()
	try {
		await recordChatHubMetering("ch-a", throttling, 1_000)
		const snap = await getChatHubMetering("ch-a")
		assertEquals(snap?.allowances.LLMOnly, 100)
		assertEquals(snap?.allowances.ClaudeOpusQuery, 75)
		assertEquals(snap?.allowances.GraphicArt, 0)
		assertEquals(snap?.messagesUsed, 3)
		assertEquals(snap?.messagesMax, 600)
		assertEquals(snap?.capturedAt, 1_000)
	} finally {
		kv.close()
	}
})

Deno.test("an absent channel, missing throttling, or empty table stores nothing", async () => {
	const kv = await freshKv()
	try {
		await recordChatHubMetering("", throttling)
		await recordChatHubMetering("ch-b", undefined)
		await recordChatHubMetering("ch-c", { metering: {} })
		assertEquals(await getChatHubMetering("ch-b"), null)
		assertEquals(await getChatHubMetering("ch-c"), null)
	} finally {
		kv.close()
	}
})

Deno.test("the summary leads with core capabilities and drops the zero-allowance tail", () => {
	const snapshot: ChatHubMeteringSnapshot = {
		allowances: {
			LLMOnly: 100,
			ImageGeneration: 100,
			GraphicArt: 0,
			ClaudeOpusQuery: 75,
			SomeReservedPool: 0,
		},
		messagesUsed: 3,
		messagesMax: 600,
		capturedAt: 1,
	}
	const summary = formatMeteringSummary(snapshot)
	// Core capabilities lead, in priority order.
	assert(summary.startsWith("LLMOnly 100"))
	assert(summary.includes("ClaudeOpusQuery 75"))
	// A core capability at zero is meaningful (hard-disabled) and kept.
	assert(summary.includes("GraphicArt 0"))
	// A non-core reserved pool at zero is dropped from the glanceable line.
	assertEquals(summary.includes("SomeReservedPool"), false)
	// Conversation counter is appended.
	assert(summary.includes("会话 3/600"))
})

Deno.test("an empty snapshot summarizes to the no-data label", () => {
	assertEquals(
		formatMeteringSummary({ allowances: {}, capturedAt: 1 }),
		"无额度数据",
	)
})
