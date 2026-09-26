import {
	assertEquals,
	assertExists,
	assertLess,
	assertRejects,
	assertStrictEquals,
} from "@std/assert"
import { deleteChannel, getCheckinState, upsertChannel } from "../store/channels.ts"
import { closeKv, setKvForTesting } from "../store/kv.ts"
import {
	registerBusinessCapability,
	unregisterBusinessCapability,
} from "../plugins/business/index.ts"
import type { Channel } from "../types/channel.ts"
import {
	CHECKIN_CONCURRENCY,
	createCheckinSchedulerRunner,
	MAX_ACTIVE_CHECKIN_GENERATIONS,
	runCheckinForChannel,
	runDueCheckins,
	runMaintenance,
	scheduledCheckinsDue,
} from "./scheduler.ts"

Deno.test("scheduled check-ins catch up after the configured hour once per day", () => {
	const morning = new Date(2026, 6, 16, 7, 59)
	const late = new Date(2026, 6, 16, 12, 30)
	assertEquals(scheduledCheckinsDue(morning, 8, ""), false)
	assertEquals(scheduledCheckinsDue(late, 8, ""), true)
	assertEquals(scheduledCheckinsDue(late, 8, "2026-7-16"), false)
})

function checkinChannel(id: string): Channel {
	return {
		id,
		name: "check-in channel",
		enabled: true,
		priority: 1,
		apiKey: "sk-test",
		compat: { openai: { baseUrl: "https://example.com", models: ["m"] } },
		pluginId: "generic-checkin",
		pluginExtra: {
			checkin_url: "https://example.com/checkin",
			checkin_method: "POST",
			cookie: "session=test",
			success_keyword: "success",
		},
		checkinEnabled: true,
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	}
}

Deno.test({
	name: "an in-flight check-in cannot recreate state after channel deletion",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const channel = checkinChannel("deleted-during-checkin")
		await upsertChannel(channel)

		const originalFetch = globalThis.fetch
		let markFetchStarted!: () => void
		let releaseFetch!: (response: Response) => void
		const fetchStarted = new Promise<void>((resolve) => markFetchStarted = resolve)
		const fetchResult = new Promise<Response>((resolve) => releaseFetch = resolve)
		globalThis.fetch = (() => {
			markFetchStarted()
			return fetchResult
		}) as typeof fetch

		try {
			const pending = runCheckinForChannel(channel.id)
			await fetchStarted
			await deleteChannel(channel.id)
			releaseFetch(new Response("success: reward 5"))

			assertEquals((await pending).success, true)
			assertEquals(await getCheckinState(channel.id), null)
		} finally {
			globalThis.fetch = originalFetch
			closeKv()
		}
	},
})

Deno.test({
	name: "concurrent manual and scheduled check-ins share one provider operation",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const channel = checkinChannel("checkin-singleflight")
		await upsertChannel(channel)
		let releaseFetch!: (response: Response) => void
		let markFetchStarted!: () => void
		const fetchStarted = new Promise<void>((resolve) => markFetchStarted = resolve)
		const fetchResult = new Promise<Response>((resolve) => releaseFetch = resolve)
		const originalFetch = globalThis.fetch
		let fetches = 0
		globalThis.fetch = (() => {
			fetches++
			markFetchStarted()
			return fetchResult
		}) as typeof fetch

		try {
			const options = { notify: () => Promise.resolve(false) }
			const first = runCheckinForChannel(channel.id, options)
			const second = runCheckinForChannel(channel.id, options)
			assertStrictEquals(second, first)
			await fetchStarted
			assertEquals(fetches, 1)
			releaseFetch(new Response("success"))
			const results = await Promise.all([first, second])
			assertEquals(results.map((result) => result.success), [true, true])
		} finally {
			releaseFetch?.(new Response("success"))
			globalThis.fetch = originalFetch
			closeKv()
		}
	},
})

Deno.test({
	name: "a stalled notification does not delay or change a check-in result",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const channel = checkinChannel("checkin-notification-stall")
		await upsertChannel(channel)
		const originalFetch = globalThis.fetch
		globalThis.fetch = (() => Promise.resolve(new Response("success"))) as typeof fetch

		try {
			const started = performance.now()
			const result = await runCheckinForChannel(channel.id, {
				notify: () => new Promise<boolean>(() => {}),
			})
			assertEquals(result.success, true)
			assertLess(performance.now() - started, 100)
			assertEquals((await getCheckinState(channel.id))?.lastCheckinAt !== undefined, true)
		} finally {
			globalThis.fetch = originalFetch
			closeKv()
		}
	},
})

Deno.test({
	name: "daily check-ins use a fixed worker pool instead of serially blocking on one channel",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const channels = Array.from(
			{ length: CHECKIN_CONCURRENCY + 2 },
			(_, i) => checkinChannel(`checkin-worker-${i}`),
		)
		let active = 0
		let maxActive = 0
		let started = 0
		let markPoolFull!: () => void
		let release!: () => void
		const poolFull = new Promise<void>((resolve) => markPoolFull = resolve)
		const gate = new Promise<void>((resolve) => release = resolve)

		try {
			for (const channel of channels) await upsertChannel(channel)
			const pending = runDueCheckins({
				runCheckin: async () => {
					active++
					maxActive = Math.max(maxActive, active)
					started++
					if (started === CHECKIN_CONCURRENCY) markPoolFull()
					await gate
					active--
					return { success: true }
				},
			})
			await poolFull
			assertEquals(maxActive, CHECKIN_CONCURRENCY)
			assertEquals(started, CHECKIN_CONCURRENCY)
			release()
			const result = await pending
			assertEquals(result, {
				eligible: channels.length,
				attempted: channels.length,
				succeeded: channels.length,
				failed: 0,
			})
			assertEquals(active, 0)
		} finally {
			release?.()
			closeKv()
		}
	},
})

Deno.test("scheduler retries KV and channel failures with backoff before marking the day", async () => {
	let current = new Date(2026, 6, 16, 12, 0, 0)
	let calls = 0
	const runner = createCheckinSchedulerRunner({
		loadSettings: () => Promise.resolve({ checkinSchedulerEnabled: true, checkinHour: 8 }),
		runDue: () => {
			calls++
			if (calls === 1) return Promise.reject(new Error("transient KV outage"))
			if (calls === 2) {
				return Promise.resolve({ eligible: 2, attempted: 2, succeeded: 1, failed: 1 })
			}
			return Promise.resolve({ eligible: 2, attempted: 1, succeeded: 1, failed: 0 })
		},
		now: () => current,
		retryDelayMs: 60_000,
	})

	await assertRejects(() => runner.tick(), Error, "transient KV outage")
	assertEquals(runner.snapshot().lastFiredDay, "")
	current = new Date(current.getTime() + 15_000)
	await runner.tick()
	assertEquals(calls, 1)

	current = new Date(current.getTime() + 45_000)
	await runner.tick()
	assertEquals(calls, 2)
	assertEquals(runner.snapshot().lastFiredDay, "")
	current = new Date(current.getTime() + 30_000)
	await runner.tick()
	assertEquals(calls, 2)

	current = new Date(current.getTime() + 30_000)
	await runner.tick()
	assertEquals(calls, 3)
	assertEquals(runner.snapshot().lastFiredDay, "2026-7-16")
	await runner.tick()
	assertEquals(calls, 3)
})

Deno.test("a permanently failing check-in stops after its daily attempt ceiling", async () => {
	let current = new Date(Date.UTC(2026, 6, 16, 12, 0, 0))
	let calls = 0
	const runner = createCheckinSchedulerRunner({
		loadSettings: () => Promise.resolve({ checkinSchedulerEnabled: true, checkinHour: 8 }),
		// The shape of an expired panel credential: it fails the same way forever.
		runDue: () => {
			calls++
			return Promise.resolve({ eligible: 1, attempted: 1, succeeded: 0, failed: 1 })
		},
		now: () => current,
		retryDelayMs: 60_000,
		maxFailedAttemptsPerDay: 3,
	})

	// Retries are allowed, because a transient upstream blip is what they are for.
	for (let i = 0; i < 3; i++) {
		await runner.tick()
		current = new Date(current.getTime() + 60_000)
	}
	assertEquals(calls, 3)
	// Then attempts stop for the day. Without a ceiling this retried forever —
	// roughly 192 provider hits a day, aimed at the one account already broken,
	// while the operator heard about it exactly once.
	assertEquals(runner.snapshot().lastFiredDay, "2026-7-16")
	for (let i = 0; i < 20; i++) {
		await runner.tick()
		current = new Date(current.getTime() + 60_000)
	}
	assertEquals(calls, 3)

	// Tomorrow restores the budget: the credential may well have been renewed, so
	// yesterday's exhaustion must not carry forward.
	current = new Date(Date.UTC(2026, 6, 17, 12, 0, 0))
	await runner.tick()
	assertEquals(calls, 4)
})

Deno.test("scheduler deadlines cap stalled runDue generations and recover capacity", async () => {
	let current = new Date(2026, 6, 16, 12, 0, 0)
	let settingsCalls = 0
	let runDueCalls = 0
	const releases: Array<
		(result: {
			eligible: number
			attempted: number
			succeeded: number
			failed: number
		}) => void
	> = []
	const runner = createCheckinSchedulerRunner({
		loadSettings: () => {
			settingsCalls++
			return Promise.resolve({ checkinSchedulerEnabled: true, checkinHour: 8 })
		},
		runDue: () => {
			runDueCalls++
			if (runDueCalls > MAX_ACTIVE_CHECKIN_GENERATIONS) {
				return Promise.resolve({ eligible: 1, attempted: 1, succeeded: 1, failed: 0 })
			}
			return new Promise((resolve) => releases.push(resolve))
		},
		now: () => current,
		retryDelayMs: 10,
		timeoutMs: 5,
	})

	await assertRejects(() => runner.tick(), Error, "timed out after 5ms")
	assertEquals(runner.snapshot().activeGenerations, 1)
	current = new Date(current.getTime() + 10)
	await assertRejects(() => runner.tick(), Error, "timed out after 5ms")
	assertEquals(runner.snapshot().activeGenerations, MAX_ACTIVE_CHECKIN_GENERATIONS)

	current = new Date(current.getTime() + 10)
	await runner.tick()
	assertEquals(settingsCalls, MAX_ACTIVE_CHECKIN_GENERATIONS)
	assertEquals(runDueCalls, MAX_ACTIVE_CHECKIN_GENERATIONS)
	assertEquals(runner.snapshot().activeGenerations, MAX_ACTIVE_CHECKIN_GENERATIONS)
	assertEquals(runner.snapshot().lastFiredDay, "")

	releases[0]({ eligible: 1, attempted: 1, succeeded: 1, failed: 0 })
	await new Promise<void>((resolve) => setTimeout(resolve, 0))
	assertEquals(runner.snapshot().activeGenerations, MAX_ACTIVE_CHECKIN_GENERATIONS - 1)
	assertEquals(runner.snapshot().lastFiredDay, "")

	current = new Date(current.getTime() + 10)
	await runner.tick()
	assertEquals(settingsCalls, MAX_ACTIVE_CHECKIN_GENERATIONS + 1)
	assertEquals(runDueCalls, MAX_ACTIVE_CHECKIN_GENERATIONS + 1)
	assertEquals(runner.snapshot().lastFiredDay, "2026-7-16")
	assertEquals(runner.snapshot().activeGenerations, 1)

	releases[1]({ eligible: 1, attempted: 1, succeeded: 1, failed: 0 })
	await new Promise<void>((resolve) => setTimeout(resolve, 0))
	assertEquals(runner.snapshot().activeGenerations, 0)
	assertEquals(runner.snapshot().lastFiredDay, "2026-7-16")
})

Deno.test("scheduler applies the same deadline and generation cap to stalled settings", async () => {
	let current = new Date(2026, 6, 16, 12, 0, 0)
	let settingsCalls = 0
	let runDueCalls = 0
	const releases: Array<
		(settings: {
			checkinSchedulerEnabled: boolean
			checkinHour: number
		}) => void
	> = []
	const runner = createCheckinSchedulerRunner({
		loadSettings: () => {
			settingsCalls++
			return new Promise((resolve) => releases.push(resolve))
		},
		runDue: () => {
			runDueCalls++
			return Promise.resolve({ eligible: 0, attempted: 0, succeeded: 0, failed: 0 })
		},
		now: () => current,
		retryDelayMs: 10,
		timeoutMs: 5,
	})

	await assertRejects(() => runner.tick(), Error, "timed out after 5ms")
	assertEquals(runner.snapshot().activeGenerations, 1)
	current = new Date(current.getTime() + 10)
	await assertRejects(() => runner.tick(), Error, "timed out after 5ms")
	assertEquals(runner.snapshot().activeGenerations, MAX_ACTIVE_CHECKIN_GENERATIONS)

	current = new Date(current.getTime() + 10)
	await runner.tick()
	assertEquals(settingsCalls, MAX_ACTIVE_CHECKIN_GENERATIONS)
	assertEquals(runDueCalls, 0)
	assertEquals(runner.snapshot().activeGenerations, MAX_ACTIVE_CHECKIN_GENERATIONS)

	for (const release of releases) {
		release({ checkinSchedulerEnabled: true, checkinHour: 8 })
	}
	await new Promise<void>((resolve) => setTimeout(resolve, 0))
	assertEquals(runner.snapshot().activeGenerations, 0)
	assertEquals(runDueCalls, 0)
	assertEquals(runner.snapshot().lastFiredDay, "")
})

interface NotifyCall {
	channel: string
	success: boolean
	msg: string
	secrets: ReadonlyArray<string>
}

/** Collect notification calls and let the test drive each check-in's outcome. */
function notificationHarness(bodies: () => string) {
	const calls: NotifyCall[] = []
	const notify = (
		channel: string,
		success: boolean,
		msg: string,
		secrets: ReadonlyArray<string> = [],
	) => {
		calls.push({ channel, success, msg, secrets })
		return Promise.resolve(true)
	}
	const originalFetch = globalThis.fetch
	globalThis.fetch = (() => Promise.resolve(new Response(bodies()))) as typeof fetch
	const restore = () => {
		globalThis.fetch = originalFetch
	}
	return { calls, notify, restore }
}

Deno.test({
	name: "check-in notifications use the registered business capability active path",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const channel = checkinChannel("checkin-notification-plugin")
		await upsertChannel(channel)
		const { calls, notify, restore } = notificationHarness(() => "success")
		let resolveInvocation!: () => void
		const invoked = new Promise<void>((resolve) => resolveInvocation = resolve)
		let receivedInput: {
			channelName: string
			success: boolean
			message: string
			secrets: ReadonlyArray<string>
		} | undefined
		let receivedDeadline: number | undefined

		registerBusinessCapability({
			id: "notification.checkin",
			role: "operation",
			invoke: (input: {
				channelName: string
				success: boolean
				message: string
				secrets: ReadonlyArray<string>
			}, context) => {
				receivedInput = input
				receivedDeadline = context.deadline
				resolveInvocation()
				return Promise.resolve(true)
			},
		})

		try {
			const result = await runCheckinForChannel(channel.id, { notify })
			await invoked

			assertEquals(result.success, true)
			assertEquals(calls.length, 0, "legacy notification fallback must not run")
			assertEquals(receivedInput?.channelName, channel.name)
			assertEquals(receivedInput?.success, true)
			assertEquals(receivedInput?.message, "success")
			assertEquals(receivedInput?.secrets.includes("session=test"), true)
			assertEquals(receivedInput?.secrets.includes("sk-test"), true)
			assertEquals(typeof receivedDeadline, "number")
			assertEquals((receivedDeadline ?? 0) > Date.now(), true)
		} finally {
			unregisterBusinessCapability("notification.checkin")
			restore()
			closeKv()
		}
	},
})

Deno.test({
	name: "a check-in notification carries the channel's configured credentials for masking",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const channel = checkinChannel("checkin-secret-threading")
		await upsertChannel(channel)
		// A panel that echoes the bare cookie value and never names it. Nothing in
		// this text is credential-shaped, so only the configured value can mask it
		// — and email is the destination an operator cannot revoke.
		const { calls, notify, restore } = notificationHarness(() => "welcome back session=test")

		try {
			await runCheckinForChannel(channel.id, { notify })
			assertEquals(calls.length, 1)
			// The cookie is a `password` field on the generic check-in plugin, and
			// the channel key travels with it.
			assertEquals(calls[0].secrets.includes("session=test"), true)
			assertEquals(calls[0].secrets.includes("sk-test"), true)
			// Non-secret plugin config is not swept in; masking every configured
			// string would blank the URLs that make the mail actionable.
			assertEquals(calls[0].secrets.includes("https://example.com/checkin"), false)
			assertEquals(calls[0].secrets.includes("success"), false)
		} finally {
			restore()
			closeKv()
		}
	},
})

Deno.test({
	name: "repeated check-in failures notify only once until the outcome changes",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const channel = checkinChannel("checkin-failure-suppression")
		await upsertChannel(channel)
		const { calls, notify, restore } = notificationHarness(() => "denied")

		try {
			for (let i = 0; i < 3; i++) {
				const result = await runCheckinForChannel(channel.id, { notify })
				assertEquals(result.success, false)
			}
			assertEquals(calls.length, 1)
			assertEquals(calls[0].success, false)
			assertEquals((await getCheckinState(channel.id))?.lastOutcome, "failure")
			// A failing channel never advances the last-successful timestamp.
			assertEquals((await getCheckinState(channel.id))?.lastCheckinAt, undefined)
		} finally {
			restore()
			closeKv()
		}
	},
})

Deno.test({
	name: "a check-in that recovers after failing notifies on the transition back to success",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const channel = checkinChannel("checkin-recovery")
		await upsertChannel(channel)
		let body = "denied"
		const { calls, notify, restore } = notificationHarness(() => body)

		try {
			await runCheckinForChannel(channel.id, { notify })
			await runCheckinForChannel(channel.id, { notify })
			assertEquals(calls.length, 1)
			assertEquals(calls[0].success, false)

			body = "success"
			const recovered = await runCheckinForChannel(channel.id, { notify })
			assertEquals(recovered.success, true)
			assertEquals(calls.length, 2)
			assertEquals(calls[1].success, true)
			const state = await getCheckinState(channel.id)
			assertEquals(state?.lastOutcome, "success")
			assertEquals(typeof state?.lastCheckinAt, "number")
		} finally {
			restore()
			closeKv()
		}
	},
})

Deno.test({
	name: "repeated successful check-ins do not re-notify while the outcome is unchanged",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const channel = checkinChannel("checkin-success-suppression")
		await upsertChannel(channel)
		const { calls, notify, restore } = notificationHarness(() => "success")

		try {
			for (let i = 0; i < 3; i++) {
				const result = await runCheckinForChannel(channel.id, { notify })
				assertEquals(result.success, true)
			}
			assertEquals(calls.length, 1)
			assertEquals(calls[0].success, true)
			assertEquals((await getCheckinState(channel.id))?.lastOutcome, "success")
		} finally {
			restore()
			closeKv()
		}
	},
})

Deno.test({
	name: "an in-flight failing check-in cannot recreate state after channel deletion",
	permissions: { env: true, read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		const channel = checkinChannel("deleted-during-failing-checkin")
		await upsertChannel(channel)
		const calls: NotifyCall[] = []
		const notify = (
			channel: string,
			success: boolean,
			msg: string,
			secrets: ReadonlyArray<string> = [],
		) => {
			calls.push({ channel, success, msg, secrets })
			return Promise.resolve(true)
		}

		const originalFetch = globalThis.fetch
		let markFetchStarted!: () => void
		let releaseFetch!: (response: Response) => void
		const fetchStarted = new Promise<void>((resolve) => markFetchStarted = resolve)
		const fetchResult = new Promise<Response>((resolve) => releaseFetch = resolve)
		globalThis.fetch = (() => {
			markFetchStarted()
			return fetchResult
		}) as typeof fetch

		try {
			const pending = runCheckinForChannel(channel.id, { notify })
			await fetchStarted
			await deleteChannel(channel.id)
			releaseFetch(new Response("denied"))

			assertEquals((await pending).success, false)
			assertEquals(await getCheckinState(channel.id), null)
			// The stale write is dropped, so no notification fires either.
			assertEquals(calls.length, 0)
		} finally {
			globalThis.fetch = originalFetch
			closeKv()
		}
	},
})

Deno.test({
	name:
		"runMaintenance reclaims expired stats, finalizes stale streams, and removes orphan files",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const {
			initChatStore,
			resetChatStoreForTesting,
			createChatConversation,
			addChatMessage,
			STALE_STREAMING_MS,
		} = await import("../store/chat.ts")
		const { recordStat, getDailyStats } = await import("../store/stats.ts")
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		resetChatStoreForTesting()
		const dir = await Deno.makeTempDir()
		await initChatStore({ dbPath: `${dir}/chat.sqlite3`, filesDir: `${dir}/files` })
		try {
			// An old stats bucket (beyond retention) and a fresh one.
			await recordStat("m", { requests: 1 }, "2020-01-01")
			await recordStat("m", { requests: 1 })
			const freshBefore = await getDailyStats()
			assertEquals(freshBefore.counters.requests, 1)

			// A streaming row old enough to be swept.
			const conv = createChatConversation({ title: "t", model: "m" })
			const msg = addChatMessage({
				conversationId: conv.id,
				role: "assistant",
				status: "streaming",
				content: [{ type: "text", text: "partial" }],
			})
			const { Database } = await import("../store/sqlite.ts")
			const side = new Database(`${dir}/chat.sqlite3`)
			try {
				side.prepare("update messages set updated_at = ? where id = ?").run(
					Date.now() - STALE_STREAMING_MS - 5_000,
					msg.id,
				)
			} finally {
				side.close()
			}

			// An orphan asset file with no DB row.
			await Deno.mkdir(`${dir}/files/ab`, { recursive: true })
			const orphan = `${dir}/files/ab/orphan.png`
			await Deno.writeFile(orphan, new Uint8Array([1, 2, 3]))

			const result = await runMaintenance({ retentionDays: 30, orphanMinAgeMs: 0 })

			// Expired bucket gone, current one untouched.
			assertEquals(result.pruneDone, true)
			assertLess(0, result.prunedDaily)
			const freshAfter = await getDailyStats()
			assertEquals(freshAfter.counters.requests, 1)
			// Stale stream durably finalized and orphan file reclaimed.
			assertEquals(result.finalizedStreams, 1)
			assertEquals(result.removedOrphanFiles, 1)
			assertEquals(await Deno.stat(orphan).then(() => true).catch(() => false), false)
		} finally {
			resetChatStoreForTesting()
			closeKv()
			await Deno.remove(dir, { recursive: true })
		}
	},
})

Deno.test({
	name: "runMaintenance reclaims aged runs and events without touching an active run",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const {
			initChatStore,
			resetChatStoreForTesting,
			createChatConversation,
			createChatRun,
			finishChatRun,
			recordChatEvent,
		} = await import("../store/chat.ts")
		const { Database } = await import("../store/sqlite.ts")
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		resetChatStoreForTesting()
		const dir = await Deno.makeTempDir()
		const dbPath = `${dir}/chat.sqlite3`
		await initChatStore({ dbPath, filesDir: `${dir}/files` })
		const count = (table: string): number => {
			const side = new Database(dbPath)
			try {
				return side.prepare(`select count(*) as n from ${table}`).get<{ n: number }>()?.n ??
					-1
			} finally {
				side.close()
			}
		}
		try {
			const conv = createChatConversation({ title: "t", model: "m" })
			for (let i = 0; i < 3; i++) {
				const runId = createChatRun(conv.id, "m")
				recordChatEvent(runId, "assistant_message", { text: `aged ${i}` })
				finishChatRun(runId, "complete")
			}
			const active = createChatConversation({ title: "live", model: "m" })
			const activeRun = createChatRun(active.id, "m")
			recordChatEvent(activeRun, "user_message", { text: "in flight" })
			assertEquals(count("runs"), 4)
			assertEquals(count("events"), 4)

			// runRetentionMs: 0 makes every finished run eligible; the round loop has
			// to drain the backlog even though one pass only deletes two.
			const result = await runMaintenance({
				retentionDays: 30,
				orphanMinAgeMs: 0,
				runRetentionMs: 0,
				runMaxDeletes: 2,
			})
			assertEquals(result.prunedRuns, 3)
			assertEquals(result.prunedEvents, 3)
			assertEquals(result.runPruneDone, true)
			assertEquals(count("runs"), 1)
			assertEquals(count("events"), 1)
		} finally {
			resetChatStoreForTesting()
			closeKv()
			await Deno.remove(dir, { recursive: true })
		}
	},
})

Deno.test({
	name: "runMaintenance leaves conversations alone until retention is configured",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		const {
			initChatStore,
			resetChatStoreForTesting,
			createChatConversation,
			addChatMessage,
			getChatConversation,
			createChatRun,
		} = await import("../store/chat.ts")
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		resetChatStoreForTesting()
		const dir = await Deno.makeTempDir()
		await initChatStore({ dbPath: `${dir}/chat.sqlite3`, filesDir: `${dir}/files` })
		try {
			const aged = createChatConversation({ title: "aged", model: "m" })
			addChatMessage({
				conversationId: aged.id,
				role: "user",
				content: [{ type: "text", text: "old" }],
			})
			const live = createChatConversation({ title: "live", model: "m" })
			createChatRun(live.id, "m")

			// Default: no retention configured, so a sweep must not delete authored
			// content however old it is. Every other pass in this maintenance run has a
			// built-in window; this one deliberately does not.
			const off = await runMaintenance({ retentionDays: 30, orphanMinAgeMs: 0 })
			assertEquals(off.prunedConversations, 0)
			assertEquals(off.conversationPruneDone, true)
			assertExists(getChatConversation(aged.id))

			// Explicitly configured. `chatRetentionDays: 0` would mean off, so this uses
			// a positive window with a zero-age cutoff supplied by the store's own
			// options through the maintenance budget.
			const on = await runMaintenance({
				retentionDays: 30,
				orphanMinAgeMs: 0,
				chatRetentionDays: 1,
			})
			// Nothing is a day old yet, so the window still spares everything — which is
			// the point: enabling retention is not the same as deleting immediately.
			assertEquals(on.prunedConversations, 0)
			assertExists(getChatConversation(aged.id))
			assertExists(getChatConversation(live.id))
		} finally {
			resetChatStoreForTesting()
			closeKv()
			await Deno.remove(dir, { recursive: true })
		}
	},
})

Deno.test({
	name: "runMaintenance keeps going when one reclamation step fails",
	permissions: { env: true, ffi: true, read: true, write: true },
	fn: async () => {
		// No chat store initialized: the stream sweep and orphan reconcile paths
		// must not prevent stats retention from running.
		const { resetChatStoreForTesting } = await import("../store/chat.ts")
		const { recordStat } = await import("../store/stats.ts")
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		resetChatStoreForTesting()
		try {
			await recordStat("m", { requests: 1 }, "2020-01-01")
			const result = await runMaintenance({ retentionDays: 30, orphanMinAgeMs: 0 })
			assertLess(0, result.prunedDaily)
			assertEquals(result.pruneDone, true)
			// The chat-side sweeps all threw, and stats retention still completed.
			assertEquals(result.prunedRuns, 0)
			assertEquals(result.runPruneDone, false)
		} finally {
			closeKv()
		}
	},
})
