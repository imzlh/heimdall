import { assert, assertEquals } from "@std/assert"
import { getKv, setKvForTesting } from "../../src/store/kv.ts"
import {
	bindChatHubSession,
	CHATHUB_SESSION_TTL_MS,
	chathubTenant,
	maybeSweepChatHubSessions,
	resolveChatHubSession,
	sweepStaleChatHubSessions,
} from "./session-store.ts"

async function freshKv(): Promise<Deno.Kv> {
	const kv = await Deno.openKv(":memory:")
	setKvForTesting(kv)
	return kv
}

const sessionKey = (id: string) => ["chathub", "session", id] as const
const IDS = {
	linkId: "conv-1",
	conversationId: "conv-1",
	sessionId: "sess-1",
	chatSessionId: "chat-1",
}

Deno.test("a bound session resolves back for the same channel and tenant", async () => {
	const kv = await freshKv()
	try {
		await bindChatHubSession({ ...IDS, channelId: "ch-a", tenant: "tenant-x", historyLen: 3 })
		const hit = await resolveChatHubSession("conv-1", "ch-a", "tenant-x")
		assertEquals(hit?.historyLen, 3)
		assertEquals(hit?.sessionId, "sess-1")
	} finally {
		kv.close()
	}
})

Deno.test("a caller link id distinct from the ChatHub id round-trips to the cloud ids", async () => {
	const kv = await freshKv()
	try {
		// The built-in Chat page keys on its own stable conversation id, which is
		// not the ChatHub conversation id; resolving by that link id must return
		// the ChatHub ids needed to reconnect, plus the history length to trim by.
		await bindChatHubSession({
			linkId: "gateway-conv-42",
			conversationId: "chathub-cloud-id",
			sessionId: "chathub-sess",
			chatSessionId: "chathub-chat",
			channelId: "ch-a",
			tenant: "t",
			historyLen: 5,
		})
		const hit = await resolveChatHubSession("gateway-conv-42", "ch-a", "t")
		assertEquals(hit?.conversationId, "chathub-cloud-id")
		assertEquals(hit?.sessionId, "chathub-sess")
		assertEquals(hit?.historyLen, 5)
		// The ChatHub id is not itself a lookup key.
		assertEquals(await resolveChatHubSession("chathub-cloud-id", "ch-a", "t"), null)
	} finally {
		kv.close()
	}
})

Deno.test("a session never resolves for a different channel or tenant", async () => {
	const kv = await freshKv()
	try {
		await bindChatHubSession({ ...IDS, channelId: "ch-a", tenant: "tenant-x", historyLen: 1 })
		assertEquals(await resolveChatHubSession("conv-1", "ch-b", "tenant-x"), null)
		assertEquals(await resolveChatHubSession("conv-1", "ch-a", "tenant-y"), null)
		assertEquals(await resolveChatHubSession("conv-1", "ch-a", ""), null)
	} finally {
		kv.close()
	}
})

Deno.test("an unknown link id resolves to null, and an absent id short-circuits", async () => {
	const kv = await freshKv()
	try {
		assertEquals(await resolveChatHubSession("nope", "ch-a", "tenant-x"), null)
		assertEquals(await resolveChatHubSession(undefined, "ch-a", "tenant-x"), null)
	} finally {
		kv.close()
	}
})

Deno.test("a session past the idle window resolves to null and is dropped", async () => {
	const kv = await freshKv()
	try {
		const created = 1_000_000
		await bindChatHubSession({ ...IDS, channelId: "ch-a", tenant: "t", historyLen: 2 }, created)
		const later = created + CHATHUB_SESSION_TTL_MS + 1
		assertEquals(await resolveChatHubSession("conv-1", "ch-a", "t", later), null)
		assertEquals((await getKv().get(sessionKey("conv-1"))).value, null)
	} finally {
		kv.close()
	}
})

Deno.test("binding again refreshes lastUsedAt but preserves createdAt", async () => {
	const kv = await freshKv()
	try {
		const t0 = 5_000_000
		await bindChatHubSession({ ...IDS, channelId: "ch-a", tenant: "t", historyLen: 2 }, t0)
		const t1 = t0 + 10_000
		await bindChatHubSession(
			{ ...IDS, channelId: "ch-a", tenant: "t", historyLen: 4, createdAt: t0 },
			t1,
		)
		const record = (await getKv().get(sessionKey("conv-1"))).value as {
			createdAt: number
			lastUsedAt: number
			historyLen: number
		}
		assertEquals(record.createdAt, t0)
		assertEquals(record.lastUsedAt, t1)
		assertEquals(record.historyLen, 4)
	} finally {
		kv.close()
	}
})

Deno.test("the sweep reclaims only bindings idle past the window", async () => {
	const kv = await freshKv()
	try {
		const now = 9_000_000
		await bindChatHubSession(
			{
				linkId: "old",
				conversationId: "old",
				sessionId: "s",
				chatSessionId: "c",
				channelId: "ch",
				tenant: "t",
				historyLen: 1,
			},
			now - CHATHUB_SESSION_TTL_MS - 1,
		)
		await bindChatHubSession(
			{
				linkId: "new",
				conversationId: "new",
				sessionId: "s",
				chatSessionId: "c",
				channelId: "ch",
				tenant: "t",
				historyLen: 1,
			},
			now - 1000,
		)
		// The reaper is invoked with each stale record before it is dropped, so a
		// caller can reclaim the upstream conversation.
		const reaped: string[] = []
		const removed = await sweepStaleChatHubSessions(CHATHUB_SESSION_TTL_MS, now, (record) => {
			reaped.push(record.conversationId)
		})
		assertEquals(removed, 1)
		assertEquals(reaped, ["old"])
		assertEquals((await getKv().get(sessionKey("old"))).value, null)
		assert(Boolean((await getKv().get(sessionKey("new"))).value))
	} finally {
		kv.close()
	}
})

Deno.test("a reaper error never blocks the local binding from being dropped", async () => {
	const kv = await freshKv()
	try {
		const now = 12_000_000
		await bindChatHubSession(
			{
				linkId: "stale",
				conversationId: "cloud-1",
				sessionId: "s",
				chatSessionId: "c",
				channelId: "ch",
				tenant: "t",
				historyLen: 1,
			},
			now - CHATHUB_SESSION_TTL_MS - 1,
		)
		const removed = await sweepStaleChatHubSessions(CHATHUB_SESSION_TTL_MS, now, () => {
			throw new Error("cloud delete failed")
		})
		assertEquals(removed, 1)
		// Local state is freed regardless of the cloud reclamation outcome.
		assertEquals((await getKv().get(sessionKey("stale"))).value, null)
	} finally {
		kv.close()
	}
})

Deno.test("the throttled sweep runs once, then skips until its interval elapses", async () => {
	const kv = await freshKv()
	try {
		const now = 20_000_000
		await bindChatHubSession(
			{
				linkId: "stale",
				conversationId: "stale",
				sessionId: "s",
				chatSessionId: "c",
				channelId: "ch",
				tenant: "t",
				historyLen: 1,
			},
			now - CHATHUB_SESSION_TTL_MS - 1,
		)
		await maybeSweepChatHubSessions(now)
		assertEquals((await getKv().get(sessionKey("stale"))).value, null)

		// A second stale binding added right after is NOT swept: the throttle
		// stamp is fresh, so this call returns without a pass.
		await bindChatHubSession(
			{
				linkId: "stale-2",
				conversationId: "stale-2",
				sessionId: "s",
				chatSessionId: "c",
				channelId: "ch",
				tenant: "t",
				historyLen: 1,
			},
			now - CHATHUB_SESSION_TTL_MS - 1,
		)
		await maybeSweepChatHubSessions(now + 1000)
		assert(Boolean((await getKv().get(sessionKey("stale-2"))).value))
	} finally {
		kv.close()
	}
})

Deno.test("tenant hashing isolates callers and treats anonymous requests as one bucket", async () => {
	const a = await chathubTenant(new Headers({ authorization: "Bearer key-a" }))
	const b = await chathubTenant(new Headers({ authorization: "Bearer key-b" }))
	const aAgain = await chathubTenant(new Headers({ authorization: "Bearer key-a" }))
	const anon = await chathubTenant(new Headers())
	assertEquals(a, aAgain)
	assertEquals(a === b, false)
	assertEquals(anon, "")
	assertEquals(a.includes("key-a"), false)
})
