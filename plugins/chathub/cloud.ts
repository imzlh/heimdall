import { requestCloudAccessToken } from "./auth.ts"

/**
 * Minimal client for the m365.cloud.microsoft server-action API.
 *
 * This is the same `POST /chat` React-Server-Action endpoint the M365 Copilot
 * web app uses for conversation housekeeping — distinct from the SignalR chat
 * wire. We use only one action here: `DeleteConversation`, to reclaim a cloud
 * conversation the plugin created once its sticky binding has gone stale.
 *
 * Everything is best-effort. A cloud delete that fails leaves the conversation
 * for Microsoft's own retention to reap; it never blocks the local sweep.
 */
const CLOUD_CHAT_URL = "https://m365.cloud.microsoft/chat"

/** Bound on how long a single cloud action may take. */
const CLOUD_ACTION_TIMEOUT_MS = 15_000

/**
 * Delete one cloud conversation via the m365.cloud server action. `accessToken`
 * must carry the m365.cloud audience (see requestCloudAccessToken). Returns true
 * only on a 2xx; any error is swallowed and reported as false.
 */
export async function deleteCloudConversation(
	accessToken: string,
	conversationId: string,
	signal?: AbortSignal,
	httpClient?: Deno.HttpClient,
): Promise<boolean> {
	if (!accessToken || !conversationId) return false
	const timeout = AbortSignal.timeout(CLOUD_ACTION_TIMEOUT_MS)
	const effectiveSignal = signal
		? typeof AbortSignal.any === "function" ? AbortSignal.any([signal, timeout]) : timeout
		: timeout
	// Payload mirrors the web app's DeleteConversation action: the id, plus an
	// empty chat-history state so the server drops every message in the thread.
	const body = JSON.stringify({
		action: "DeleteConversation",
		conversationId,
		state: {
			conversationPageHistoryList: { chats: [] },
		},
	})
	try {
		const response = await fetch(CLOUD_CHAT_URL, {
			method: "POST",
			headers: {
				authorization: `Bearer ${accessToken}`,
				"content-type": "application/json",
				accept: "application/json, text/plain, */*",
				origin: "https://m365.cloud.microsoft",
				referer: "https://m365.cloud.microsoft/",
				"x-requested-with": "XMLHttpRequest",
			},
			body,
			signal: effectiveSignal,
			client: httpClient,
		})
		// Drain the body so the connection can be reused/closed cleanly.
		await response.body?.cancel().catch(() => {})
		return response.ok
	} catch {
		return false
	}
}

export { requestCloudAccessToken }
