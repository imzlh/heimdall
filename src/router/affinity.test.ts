import { assertEquals } from "@std/assert"
import { setKvForTesting } from "../store/kv.ts"
import { recallAffineChannel, rememberAffineChannel, ROUTE_AFFINITY_TTL_MS } from "./affinity.ts"

Deno.test({
	name: "affinity remembers and recalls the channel that served a conversation",
	permissions: { read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		try {
			await rememberAffineChannel("conv-1", "ch-a", 1_000)
			assertEquals(await recallAffineChannel("conv-1", 2_000), "ch-a")
			// Re-binding to a different channel wins (a later turn moved).
			await rememberAffineChannel("conv-1", "ch-b", 3_000)
			assertEquals(await recallAffineChannel("conv-1", 3_500), "ch-b")
		} finally {
			kv.close()
		}
	},
})

Deno.test({
	name: "affinity ignores and drops a binding past its idle window",
	permissions: { read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		try {
			const t0 = 1_000_000
			await rememberAffineChannel("conv-2", "ch-a", t0)
			const stale = t0 + ROUTE_AFFINITY_TTL_MS + 1
			assertEquals(await recallAffineChannel("conv-2", stale), null)
			// The stale record was dropped in passing.
			assertEquals(
				(await kv.get(["route-affinity", "conv-2"])).value,
				null,
			)
		} finally {
			kv.close()
		}
	},
})

Deno.test({
	name: "affinity is a no-op without a conversation id or channel",
	permissions: { read: true, write: true },
	fn: async () => {
		const kv = await Deno.openKv(":memory:")
		setKvForTesting(kv)
		try {
			await rememberAffineChannel(undefined, "ch-a")
			await rememberAffineChannel("conv-3", "")
			assertEquals(await recallAffineChannel(undefined), null)
			assertEquals(await recallAffineChannel("conv-3"), null)
		} finally {
			kv.close()
		}
	},
})
