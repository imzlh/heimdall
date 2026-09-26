/**
 * Show whether recent chat replies actually carried a tool call.
 *
 * Written for one specific confusion, which cost an afternoon: a reply that ends
 * after `reasoning` with no tool activity looks, in the UI, exactly like a
 * gateway that dropped the call. It is usually a model that never emitted one.
 * The distinction is invisible in the transcript and obvious here, so this exists
 * to be run instead of guessed at.
 *
 * Read-only against the conversation store. Safe to run against a live gateway.
 *
 *   deno run --allow-read --allow-ffi scripts/inspect-tool-calls.ts [count]
 */

import { DatabaseSync } from "node:sqlite"

const DB_PATH = "data/conversations.sqlite3"
const DEFAULT_LIMIT = 20

interface MessageRow {
	role: string
	status: string
	model: string | null
	content_json: string
	created_at: number
}

/** One line per content part, short enough to scan a whole reply at a glance. */
function describePart(part: Record<string, unknown>): string {
	const type = String(part.type)
	const oneLine = (value: unknown, max: number) =>
		String(value ?? "").replace(/\s+/g, " ").trim().slice(0, max)
	switch (type) {
		case "text": {
			const text = oneLine(part.text, 80)
			// A lone space is the signature of the failure this script diagnoses:
			// Anthropic emits a whitespace text block immediately before a tool_use,
			// so a reply ending here means the tool_use never followed.
			return text.length === 0 ? "text(empty)" : `text("${text}")`
		}
		case "reasoning":
			return `reasoning("${oneLine(part.text, 100)}")`
		case "tool_activity":
			return `TOOL ${part.name} -> ${part.status}${
				part.message ? `: ${oneLine(part.message, 60)}` : ""
			}`
		case "image_generation":
			return `image_generation(${part.status})`
		case "asset":
			return "asset"
		default:
			return type
	}
}

function main(): void {
	const limit = Number(Deno.args[0]) || DEFAULT_LIMIT
	let db: DatabaseSync
	try {
		db = new DatabaseSync(DB_PATH, { readOnly: true })
	} catch (error) {
		console.error(`cannot open ${DB_PATH}: ${error instanceof Error ? error.message : error}`)
		Deno.exit(1)
	}
	try {
		const rows = db.prepare(
			`SELECT role, status, model, content_json, created_at
			 FROM messages ORDER BY created_at DESC, rowid DESC LIMIT ?`,
		).all(limit) as unknown as MessageRow[]

		let toolless = 0
		for (const row of rows.reverse()) {
			let parts: Array<Record<string, unknown>> = []
			try {
				const parsed = JSON.parse(row.content_json)
				if (Array.isArray(parsed)) parts = parsed
			} catch {
				// A row whose content is not an array is still worth showing as a header.
			}
			const when = new Date(row.created_at).toISOString().replace("T", " ").slice(0, 19)
			console.log(`\n[${when}] ${row.role}  status=${row.status}  model=${row.model ?? "-"}`)
			for (const part of parts) console.log(`    ${describePart(part)}`)

			// The diagnosis, stated rather than left to the reader to infer.
			if (row.role !== "assistant") continue
			const hasTool = parts.some((p) => p.type === "tool_activity")
			const hasReasoning = parts.some((p) => p.type === "reasoning")
			const prose = parts.filter((p) => p.type === "text")
				.map((p) => String(p.text ?? "")).join("").trim()
			if (!hasTool && hasReasoning && prose.length === 0) {
				toolless++
				console.log(
					"    ^ reasoning but no tool call and no prose: the model did not emit a\n" +
						"      tool call, so there was nothing for the gateway to run.",
				)
			}
		}
		if (toolless > 0) {
			console.log(
				`\n${toolless} repl${
					toolless === 1 ? "y" : "ies"
				} ended with reasoning and no tool ` +
					`call.\nThat is model behaviour, not a dropped call: compare against a reply ` +
					`showing\n"TOOL <name> -> success", which is the same path working.`,
			)
		}
	} finally {
		db.close()
	}
}

main()
