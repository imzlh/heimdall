/**
 * Show a useful recovery screen if Alpine never takes ownership of the admin
 * page. API latency is irrelevant: app.init marks the runtime ready before it
 * starts any request.
 */
;(() => {
	const root = document.documentElement
	const timeout = globalThis.setTimeout(() => {
		if (root.dataset.adminRuntime === "ready") return
		root.classList.add("admin-runtime-failed")
	}, 8000)

	globalThis.addEventListener(
		"pagehide",
		() => globalThis.clearTimeout(timeout),
		{ once: true },
	)
})()
