/**
 * ChatHub account import — admin UI extension entry.
 *
 * Thin shell: toolbar button + a native <dialog> filled from the real markup
 * file (import-accounts.html, fetched from this package's static/ directory —
 * no HTML or CSS lives in JS) and wired by import-accounts-page.js. Injection
 * runs in the console document, so the dialog follows the dashboard theme,
 * sizes to its content natively, and closes via Esc without any messaging.
 */

const MARKUP_URL = "/plugin/chathub/import-accounts.html"
const STYLESHEET_URL = "/plugin/chathub/import-accounts.css"
const BUTTON_ID = "chathub-import-accounts-button"
const STYLESHEET_ID = "chathub-import-accounts-style"

/**
 * (Re-)install the dialog stylesheet. The extension host can tear down and
 * re-init this module when the plugin list resyncs, and a stale teardown must
 * not leave the dialog unstyled — so this is idempotent and called both at
 * init and before every open.
 */
function ensureStyles() {
	if (document.getElementById(STYLESHEET_ID)) return
	const link = document.createElement("link")
	link.id = STYLESHEET_ID
	link.rel = "stylesheet"
	link.href = STYLESHEET_URL
	document.head.append(link)
}

export function init({ dashboard }) {
	const page = document.querySelector('[aria-labelledby="channels-title"]')
	const actions = page?.querySelector(".page-actions")
	if (!actions) return undefined

	const button = document.createElement("button")
	button.type = "button"
	button.className = "btn outline"
	button.id = BUTTON_ID
	button.innerHTML = '<i data-lucide="user-plus" aria-hidden="true"></i>导入账号'
	// Keep 新增渠道 (the primary action) last in the toolbar.
	actions.insertBefore(button, actions.lastElementChild ?? null)
	globalThis.lucide?.createIcons()

	ensureStyles()

	const dialog = document.createElement("dialog")
	dialog.className = "chathub-import-dialog"
	dialog.setAttribute("aria-label", "导入 ChatHub 账号")
	document.body.append(dialog)

	// Build the dialog content once, lazily on first open: parse the markup
	// file and move its <body> children in, then hand the root to the page
	// module. Scripts never run from the parsed fragment.
	let pageModule
	let building
	const build = () => {
		if (pageModule) return Promise.resolve()
		building ??= (async () => {
			const response = await fetch(MARKUP_URL, { cache: "no-cache" })
			if (!response.ok) throw new Error(`导入界面资源加载失败（HTTP ${response.status}）`)
			const doc = new DOMParser().parseFromString(await response.text(), "text/html")
			dialog.append(...doc.body.children)
			const { initPage } = await import("./import-accounts-page.js")
			pageModule = initPage(dialog, {
				getChannelNames: () =>
					(Array.isArray(dashboard?.channels) ? dashboard.channels : [])
						.map((channel) => String(channel?.name ?? "")),
				onImported: () => dashboard.loadChannels?.(),
				close: () => dialog.close(),
			})
		})()
		return building
	}

	const open = async () => {
		try {
			ensureStyles()
			await build()
		} catch (error) {
			dashboard.showToast?.(
				error instanceof Error ? error.message : "导入账号界面加载失败",
				"warn",
			)
			return
		}
		pageModule.reset()
		dialog.showModal()
	}

	button.addEventListener("click", () => void open())

	return () => {
		button.remove()
		dialog.remove()
		document.getElementById(STYLESHEET_ID)?.remove()
	}
}

export default { init }
