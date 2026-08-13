import { assert, assertEquals, assertRejects } from "@std/assert"
import { KV_KEYS, setKvForTesting } from "./kv.ts"
import { withFreshKv } from "../testing/kv.ts"
import { getSettings, type Settings, updateSettings } from "./settings.ts"

Deno.test("getSettings: defaults apply until overridden", async () => {
	await withFreshKv(async () => {
		const initial = await getSettings()
		assertEquals(initial.checkinHour, 8)
		assertEquals(initial.rateLimitPerMin, 120)
		assertEquals(initial.checkinSchedulerEnabled, false)

		await updateSettings({ checkinHour: 3 })
		const after = await getSettings()
		assertEquals(after.checkinHour, 3)
		// Untouched defaults survive the patch.
		assertEquals(after.rateLimitPerMin, 120)
		assertEquals(after.logMaxMb, 10)
	})
})

Deno.test("updateSettings: concurrent disjoint patches do not lose updates", async () => {
	await withFreshKv(async () => {
		// Every writer read-modify-writes the same single record. A correct CAS
		// loop makes each loser re-read and re-apply, so all six fields survive.
		await Promise.all([
			updateSettings({ checkinHour: 1 }),
			updateSettings({ rateLimitPerMin: 7 }),
			updateSettings({ logMaxMb: 42 }),
			updateSettings({ checkinSchedulerEnabled: true }),
			updateSettings({ proxyApiKey: "secret-key" }),
			updateSettings({ defaultCooldownMs: 1234 }),
		])
		const final = await getSettings()
		assertEquals(final.checkinHour, 1)
		assertEquals(final.rateLimitPerMin, 7)
		assertEquals(final.logMaxMb, 42)
		assertEquals(final.checkinSchedulerEnabled, true)
		assertEquals(final.proxyApiKey, "secret-key")
		assertEquals(final.defaultCooldownMs, 1234)
	})
})

Deno.test("updateSettings: the CAS guards creation of the first record", async () => {
	await withFreshKv(async () => {
		// Both writers observe an ABSENT record (versionstamp null). `.check(entry)`
		// asserts still-absent, so exactly one creation wins and the other retries
		// against the now-existing record instead of blindly overwriting it.
		await Promise.all([
			updateSettings({ checkinHour: 5 }),
			updateSettings({ rateLimitPerMin: 99 }),
		])
		const final = await getSettings()
		assertEquals(final.checkinHour, 5)
		assertEquals(final.rateLimitPerMin, 99)
	})
})

Deno.test("updateSettings: repeated patches accumulate rather than reset", async () => {
	await withFreshKv(async () => {
		await updateSettings({ proxyApiKey: "k1" })
		await updateSettings({ checkinHour: 11 })
		await updateSettings({ email: { enabled: true, host: "smtp.example" } })
		const final = await getSettings()
		assertEquals(final.proxyApiKey, "k1")
		assertEquals(final.checkinHour, 11)
		assertEquals(final.email?.enabled, true)
		assertEquals(final.email?.host, "smtp.example")
	})
})

Deno.test("updateSettings: retry is bounded and surfaces contention instead of dropping", async () => {
	await withFreshKv(async (kv) => {
		let commits = 0
		// A KV whose commits never succeed, simulating unbounded contention. The
		// builder proxy must return ITSELF from check/set so the chain stays wrapped.
		const wedged = new Proxy(kv, {
			get(target, property, receiver) {
				if (property === "atomic") {
					return () => {
						const builder: Record<string, unknown> = {
							check: () => builder,
							set: () => builder,
							delete: () => builder,
							commit: () => {
								commits++
								return Promise.resolve({ ok: false } as Deno.KvCommitError)
							},
						}
						return builder
					}
				}
				const value = Reflect.get(target, property, receiver)
				return typeof value === "function" ? value.bind(target) : value
			},
		}) as Deno.Kv
		setKvForTesting(wedged)
		// It must terminate (bounded retries) AND throw. A settings change is not
		// advisory like a stat counter, so it is never silently dropped.
		await assertRejects(
			() => updateSettings({ checkinHour: 4 }),
			Error,
			"settings update contention",
		)
		assertEquals(commits, 8)
		// Nothing was persisted.
		setKvForTesting(kv)
		assertEquals((await kv.get<Settings>(KV_KEYS.settings())).value, null)
	})
})

Deno.test("updateSettings: returns exactly what a subsequent read observes", async () => {
	await withFreshKv(async () => {
		const returned = await updateSettings({ checkinHour: 6, rateLimitPerMin: 0 })
		const read = await getSettings()
		assertEquals(returned.checkinHour, read.checkinHour)
		assertEquals(returned.rateLimitPerMin, read.rateLimitPerMin)
		// rateLimitPerMin: 0 is meaningful (disables limiting) and must not be
		// swallowed by the default of 120.
		assertEquals(read.rateLimitPerMin, 0)
		assert(returned.email !== undefined)
	})
})
