import { ChatHubClient, createSessionIds, nextChatSessionId, resumeChatHubSession } from "../mod.ts"

const account = {
	oid: Deno.env.get("M365_OID") ?? "",
	tid: Deno.env.get("M365_TID") ?? "",
	accessToken: Deno.env.get("M365_ACCESS_TOKEN") ?? "",
}

let ids = createSessionIds()
const client = new ChatHubClient()

const connection = { ...account, ...ids }
const result = await client.chat(
	connection,
	{ text: "Summarize the current conversation." },
	{
		onEvent(event) {
			if (event.kind === "update" && event.text) {
				console.log(event.text)
			}
		},
	},
)

console.log("Final response:", result.text)

// For another user turn, preserve the logical session and conversation IDs.
ids = nextChatSessionId(ids)

// If the original invocation was interrupted, reuse its original chatSessionId.
if (Deno.args.includes("--resume")) {
	const resumed = await resumeChatHubSession(client, connection, {
		maxReconnectAttempts: 3,
		reconnectDelayMs: 500,
	})
	console.log("Resumed response:", resumed.text)
}
