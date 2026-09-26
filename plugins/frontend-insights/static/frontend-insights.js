/**
 * Example front-end plugin module. The host passes the live dashboard model;
 * this module only owns the small panel it adds and returns a cleanup function.
 */
export function init({ dashboard, extension }) {
	const root = document.querySelector('[aria-labelledby="plugins-title"]')
	if (!root) return

	const panel = document.createElement("section")
	panel.className = "request-panel frontend-plugin-panel"
	panel.setAttribute("aria-labelledby", `${extension.id}-title`)
	const heading = document.createElement("h3")
	heading.id = `${extension.id}-title`
	heading.textContent = extension.title || "Frontend Insights"
	const summary = document.createElement("p")
	summary.className = "plugin-extension-summary"
	const refresh = document.createElement("button")
	refresh.type = "button"
	refresh.className = "btn outline"
	refresh.textContent = "刷新概览"
	const update = () => {
		const plugins = Array.isArray(dashboard?.plugins) ? dashboard.plugins.length : 0
		const capabilities = Array.isArray(dashboard?.businessCapabilities)
			? dashboard.businessCapabilities.length
			: 0
		summary.textContent = `当前已加载 ${plugins} 个插件、${capabilities} 项业务能力。`
	}
	refresh.addEventListener("click", update)
	panel.append(heading, summary, refresh)
	root.append(panel)
	update()
	return () => {
		refresh.removeEventListener("click", update)
		panel.remove()
	}
}

export default { init }
