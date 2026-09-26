import { assert, assertEquals } from "@std/assert"
import { getKv, KV_KEYS, setKvForTesting } from "./kv.ts"
import {
	getHealth,
	listBalanceSnapshots,
	listCheckinStates,
	listHealth,
	listRoutingHealth,
	routingHealthKey,
	setHealth,
} from "./channels.ts"
import type { ChannelHealth } from "../types/stats.ts"

async function freshKv(): Promise<Deno.Kv> {
	const kv = await Deno.openKv(":memory:")
	setKvForTesting(kv)
	return kv
}

Deno.test("listHealth: keys the map by channel id and reads back per channel", async () => {
	const kv = await freshKv()
	try {
		await setHealth({ channelId: "a", status: "available", consecutiveFailures: 0 })
		await setHealth({ channelId: "b", status: "dead", consecutiveFailures: 9 })
		const map = await listHealth()
		assertEquals([...map.keys()].sort(), ["a", "b"])
		assertEquals(map.get("a")?.status, "available")
		assertEquals(map.get("b")?.consecutiveFailures, 9)
	} finally {
		kv.close()
	}
})

Deno.test("listHealth: the KV key wins when value.channelId disagrees", async () => {
	const kv = await freshKv()
	try {
		// A corrupt record: stored under "victim" but claiming to be "attacker".
		// This is what a bad write or a shifted migration leaves behind.
		await getKv().set(
			KV_KEYS.health("victim"),
			{
				channelId: "attacker",
				status: "dead",
				consecutiveFailures: 12,
				lastError: "HTTP 401",
			} satisfies ChannelHealth,
		)
		await setHealth({ channelId: "attacker", status: "available", consecutiveFailures: 0 })

		const map = await listHealth()
		// Pre-fix, the corrupt row was filed under "attacker" and (depending on
		// iteration order) clobbered the real "attacker" record, reporting a
		// healthy channel as dead while "victim" vanished from the map entirely.
		assertEquals([...map.keys()].sort(), ["attacker", "victim"])
		assertEquals(map.get("victim")?.status, "dead")
		assertEquals(map.get("victim")?.consecutiveFailures, 12)
		// The genuinely healthy channel keeps its own state.
		assertEquals(map.get("attacker")?.status, "available")
		assertEquals(map.get("attacker")?.consecutiveFailures, 0)
		// The returned record is self-consistent: channelId matches its key.
		assertEquals(map.get("victim")?.channelId, "victim")
		assertEquals(map.get("attacker")?.channelId, "attacker")
		for (const [id, health] of map) assertEquals(health.channelId, id)
	} finally {
		kv.close()
	}
})

Deno.test("listHealth: ignores protocol rows and only returns aggregates", async () => {
	const kv = await freshKv()
	try {
		await setHealth({ channelId: "c1", status: "available", consecutiveFailures: 0 })
		await getKv().set(
			KV_KEYS.protocolHealth("c1", "openai"),
			{
				channelId: "c1",
				status: "dead",
				consecutiveFailures: 8,
			} satisfies ChannelHealth,
		)
		await getKv().set(
			KV_KEYS.protocolHealth("c1", "anthropic"),
			{
				channelId: "c1",
				status: "cooldown",
				consecutiveFailures: 2,
			} satisfies ChannelHealth,
		)

		const map = await listHealth()
		assertEquals(map.size, 1)
		// The aggregate, not either protocol row.
		assertEquals(map.get("c1")?.status, "available")

		// listRoutingHealth still exposes both granularities, keyed by KV key.
		const routing = await listRoutingHealth()
		assertEquals(routing.get("c1")?.status, "available")
		assertEquals(routing.get(routingHealthKey("c1", "openai"))?.status, "dead")
		assertEquals(routing.get(routingHealthKey("c1", "anthropic"))?.status, "cooldown")
	} finally {
		kv.close()
	}
})

Deno.test("listHealth: skips a blank channel id rather than creating an empty bucket", async () => {
	const kv = await freshKv()
	try {
		await getKv().set(
			["health", ""],
			{
				channelId: "ghost",
				status: "dead",
				consecutiveFailures: 3,
			} satisfies ChannelHealth,
		)
		await setHealth({ channelId: "real", status: "available", consecutiveFailures: 0 })
		const map = await listHealth()
		assertEquals([...map.keys()], ["real"])
		assert(!map.has("ghost"))
		assert(!map.has(""))
	} finally {
		kv.close()
	}
})

Deno.test("listHealth agrees with getHealth for every channel", async () => {
	const kv = await freshKv()
	try {
		await setHealth({ channelId: "x", status: "cooldown", consecutiveFailures: 1 })
		await setHealth({ channelId: "y", status: "uncertain", consecutiveFailures: 4 })
		const map = await listHealth()
		for (const id of ["x", "y"]) {
			assertEquals(map.get(id)?.status, (await getHealth(id))?.status)
			assertEquals(
				map.get(id)?.consecutiveFailures,
				(await getHealth(id))?.consecutiveFailures,
			)
		}
	} finally {
		kv.close()
	}
})

Deno.test("key-authoritative listing is consistent across the sibling listers", async () => {
	const kv = await freshKv()
	try {
		// listCheckinStates / listBalanceSnapshots already trust the key; listHealth
		// now matches them. Verify all three agree on the same convention.
		await getKv().set(
			KV_KEYS.health("ch"),
			{
				channelId: "wrong",
				status: "dead",
				consecutiveFailures: 1,
			} satisfies ChannelHealth,
		)
		await getKv().set(KV_KEYS.checkin("ch"), { lastOutcome: "success", lastCheckinAt: 1 })
		await getKv().set(KV_KEYS.balance("ch"), { checkedAt: 1, remaining: 5 })

		assert((await listHealth()).has("ch"))
		assert((await listCheckinStates()).has("ch"))
		assert((await listBalanceSnapshots()).has("ch"))
		assert(!(await listHealth()).has("wrong"))
	} finally {
		kv.close()
	}
})
