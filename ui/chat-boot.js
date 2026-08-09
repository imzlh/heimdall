/**
 * Surface a useful recovery screen when the CDN-delivered Alpine runtime never
 * takes ownership of the page. API latency is deliberately irrelevant here:
 * chat.init marks the runtime ready before it starts any network request.
 */
;(() => {
	const root = document.documentElement
	const timeout = globalThis.setTimeout(() => {
		if (root.dataset.chatRuntime === "ready") return
		root.classList.add("chat-runtime-failed")
	}, 8000)

	globalThis.addEventListener(
		"pagehide",
		() => globalThis.clearTimeout(timeout),
		{ once: true },
	)
})()
