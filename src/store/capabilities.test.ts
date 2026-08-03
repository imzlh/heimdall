import { assertEquals } from "@std/assert"
import { getKv, KV_KEYS, setKvForTesting } from "./kv.ts"
import { getCapabilities, listCapabilities, setCapabilities } from "./capabilities.ts"
import type { ChannelCapabilities } from "../types/capability.ts"
import { modelOutputModalitySupport } from "../core/compat.ts"

async function freshKv(): Promise<Deno.Kv> {
	const kv = await Deno.openKv(":memory:")
	setKvForTesting(kv)
	return kv
}

/**
 * A capability record as written before modality data was captured: model ids
 * and nothing describing them. Records in this shape sit in every existing
 * deployment's KV until their channel happens to be re-probed, so reading one
 * has to keep working exactly as it did.
 */
const LEGACY_RECORD = {
	probedAt: 1,
	openai: {
		reachable: true,
		endpoints: { models: true, chat: true, images: true },
		models: ["dall-e-3", "gpt-4o"],
	},
}

Deno.test("a record written without modality data loads unchanged", async () => {
	const kv = await freshKv()
	try {
		await getKv().set(KV_KEYS.capability("legacy"), LEGACY_RECORD)
		const loaded = await getCapabilities("legacy")

		// The id list is still a plain string[], which is what routing,
		// effectiveModels, and the admin surfaces read.
		assertEquals(loaded?.openai?.models, ["dall-e-3", "gpt-4o"])
		assertEquals(loaded?.openai?.endpoints.images, true)
		// No modality field appears out of nowhere. An empty object here would be a
		// claim the upstream never made.
		assertEquals(loaded?.openai?.modelModalities, undefined)
	} finally {
		kv.close()
	}
})

Deno.test("a legacy record's models resolve as modality-unknown, not unsupported", async () => {
	const kv = await freshKv()
	try {
		await getKv().set(KV_KEYS.capability("legacy"), LEGACY_RECORD)
		const loaded = await getCapabilities("legacy")

		// This is the consequence that matters: were absence read as a denial, every
		// channel probed by an earlier build would drop out of the image picker
		// despite generating images perfectly well.
		for (const model of loaded?.openai?.models ?? []) {
			assertEquals(modelOutputModalitySupport(loaded?.openai, model, "image"), "unknown")
		}
	} finally {
		kv.close()
	}
})

Deno.test("modality data round-trips through the store", async () => {
	const kv = await freshKv()
	try {
		const caps: ChannelCapabilities = {
			probedAt: 2,
			openai: {
				reachable: true,
				endpoints: { models: true, chat: true, images: true },
				models: ["u1-fast", "v4-flash"],
				modelModalities: {
					"u1-fast": { input: ["text"], output: ["image"] },
					"v4-flash": { input: ["text"], output: ["text"] },
				},
			},
		}
		await setCapabilities("sensenova", caps)

		const loaded = await getCapabilities("sensenova")
		assertEquals(loaded, caps)
		assertEquals(modelOutputModalitySupport(loaded?.openai, "u1-fast", "image"), "supported")
		assertEquals(modelOutputModalitySupport(loaded?.openai, "v4-flash", "image"), "unsupported")
	} finally {
		kv.close()
	}
})

Deno.test("listCapabilities returns old and new records side by side", async () => {
	const kv = await freshKv()
	try {
		await getKv().set(KV_KEYS.capability("legacy"), LEGACY_RECORD)
		await setCapabilities("modern", {
			probedAt: 3,
			openai: {
				reachable: true,
				endpoints: { models: true, chat: true, images: true },
				models: ["u1-fast"],
				modelModalities: { "u1-fast": { output: ["image"] } },
			},
		})

		// A single deployment holds both shapes at once for as long as it takes
		// every channel to be re-probed, so the catalogue build has to read a mixed
		// set without special-casing either.
		const map = await listCapabilities()
		assertEquals([...map.keys()].sort(), ["legacy", "modern"])
		assertEquals(map.get("legacy")?.openai?.modelModalities, undefined)
		assertEquals(map.get("modern")?.openai?.modelModalities, {
			"u1-fast": { output: ["image"] },
		})
	} finally {
		kv.close()
	}
})
