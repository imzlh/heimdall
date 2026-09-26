import { assertEquals } from "@std/assert"
import { frontendInsightsRegistration } from "./mod.ts"

Deno.test("frontend insights contributes an admin UI extension capability", async () => {
	const capability = frontendInsightsRegistration.businessCapabilities?.[0]
	assertEquals(capability?.id, "ui.frontend-insights")
	assertEquals(capability?.role, "ui")
	const extensions = await capability?.invoke(undefined, { deadline: Date.now() + 1_000 })
	assertEquals(extensions, [{
		id: "frontend-insights",
		title: "Frontend Insights",
		href: "/plugin/frontend-insights/frontend-insights.js",
		order: 100,
	}])
})
