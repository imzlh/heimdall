import { assert, assertEquals } from "@std/assert"
import {
	clientHeaders,
	configureChannel,
	getProxyKey,
	readSse,
	scratchDir,
	startFakeUpstream,
	startGateway,
} from "./harness.ts"

Deno.test("harness: gateway + fake upstream exchange real bytes", async () => {
	const scratch = await scratchDir("smoke")
	const upstream = startFakeUpstream()
	const gw = await startGateway({ dataDir: `${scratch.path}/data` })
	try {
		await configureChannel(gw, { baseUrl: upstream.baseUrl })
		assert(upstream.hits > 0, "probe should have contacted the upstream")

		const key = await getProxyKey(gw)
		const res = await fetch(`${gw.url}/v1/chat/completions`, {
			method: "POST",
			headers: clientHeaders(key),
			body: JSON.stringify({
				model: "e2e-model",
				messages: [{ role: "user", content: "hi" }],
			}),
		})
		const body = await res.json()
		assertEquals(res.status, 200)
		assertEquals(body.choices[0].message.content, "real socket reply")

		upstream.setMode("stream")
		const sse = await fetch(`${gw.url}/v1/chat/completions`, {
			method: "POST",
			headers: clientHeaders(key),
			body: JSON.stringify({
				model: "e2e-stream",
				stream: true,
				messages: [{ role: "user", content: "go" }],
			}),
		})
		const { text, arrivals } = await readSse(sse)
		assert(text.includes("Hello"), "stream should carry deltas")
		assert(text.trimEnd().endsWith("data: [DONE]"), "stream should terminate")
		assert(arrivals.length > 1, `expected incremental chunks, got ${arrivals.length}`)
	} finally {
		await gw.stop()
		await upstream.shutdown()
		await scratch.cleanup()
	}
})
