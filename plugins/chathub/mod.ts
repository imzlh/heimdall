import type { Plugin } from "../../src/plugins/base.ts"
import {
	PLUGIN_API_VERSION,
	type ProtocolManifest,
	type ProtocolRegistration,
} from "../../src/plugins/api/index.ts"
import { businessCapability } from "../../src/plugins/business/index.ts"
import type { PluginRegistration } from "../../src/plugins/runtime/index.ts"
import { chathubAuthCapability } from "./auth.ts"
import {
	chatHubSourceExecutor,
	chatHubSourceResolver,
	probeChatHubCapabilities,
	validateChatHubChannel,
} from "./source.ts"
import { formatMeteringSummary, getChatHubMetering } from "./metering-store.ts"

/** Account/config registration; the data plane lives in ./source.ts. */
const chathub: Plugin = {
	id: "chathub",
	name: "Microsoft ChatHub",
	description: "通过 M365 Copilot ChatHub SignalR 协议提供 OpenAI Chat Completions",
	version: "1.3.0",
	fields: [
		{ key: "oid", label: "Microsoft user OID", type: "text", required: true },
		{ key: "tid", label: "Microsoft tenant ID", type: "text", required: true },
		{ key: "accessToken", label: "Microsoft access token", type: "password", required: true },
		{ key: "refreshToken", label: "Microsoft refresh token", type: "password" },
		// Written by the login flow and the data plane's token auto-refresh;
		// declared so the pluginExtra patch whitelist accepts them from the
		// config page. Key names must not match the admin API's secret-shape
		// regex or the values would be masked into uselessness on display.
		{ key: "accountEmail", label: "Microsoft account email", type: "text" },
		{ key: "expiresAt", label: "Access token expires at", type: "text" },
		{
			key: "models",
			label: "Models",
			type: "text",
			required: true,
			placeholder: "claude-sonnet-reasoning,gpt-5.6-reasoning,gpt-5.5-reasoning",
		},
		{
			key: "endpoint",
			label: "ChatHub WebSocket endpoint",
			type: "text",
			placeholder: "wss://substrate.office.com/m365Copilot/Chathub",
		},
		{ key: "licenseType", label: "License type", type: "text" },
		{ key: "scenario", label: "Scenario", type: "text", placeholder: "OfficeWeb" },
		{ key: "locale", label: "Locale", type: "text", placeholder: "en-us" },
		{ key: "timezone", label: "Timezone", type: "text", placeholder: "UTC" },
	],
	// ChatHub has no monetary balance. It does report, on every turn, an account
	// quota table (throttling.metering) that the data plane caches per channel;
	// surface the freshest snapshot in the balance column as usage/quota info.
	// This is a pure cache read — it never spends a turn or contacts Microsoft.
	async queryBalance(ctx) {
		const snapshot = await getChatHubMetering(ctx.channel.id)
		if (!snapshot) {
			return { summary: "尚无额度数据（发送一条消息后自动采集）" }
		}
		const llm = snapshot.allowances.LLMOnly
		return {
			remaining: typeof llm === "number" ? llm : undefined,
			unit: typeof llm === "number" ? "LLMOnly" : undefined,
			summary: formatMeteringSummary(snapshot),
			raw: snapshot,
		}
	},
}

/** ChatHub exposes an OpenAI-shaped chat endpoint over its private transport.
 * `compatKey` keeps channel storage/routing on the existing OpenAI wire family
 * while the registry still presents the plugin protocol as a selectable option. */
const chathubProtocol: ProtocolRegistration & ProtocolManifest = {
	key: "chathub",
	name: "Microsoft ChatHub",
	protocol: "openai",
	compatKey: "openai",
	operations: [{ id: "openai.chat", protocol: "openai", modelListing: false }],
	parseEndpoint(path) {
		return /chat\/completions\/?(\?|$)/.test(path) ? "openai.chat" : null
	},
	id: "chathub",
}

/**
 * Admin-console UI extension: a channels-toolbar dialog that imports
 * M365-Copilot2API accounts.json, one channel per account. The module ships in
 * this package's `static/` directory and is served unauthenticated at the
 * `/plugin/` prefix; it runs with the console's own admin-authenticated api
 * helper, so no capability endpoint is needed for the channel creation.
 */
const chathubImportUi = businessCapability({
	id: "ui.chathub-import",
	role: "ui",
	run: () => [{
		id: "chathub-import",
		title: "导入 ChatHub 账号",
		href: "/plugin/chathub/import-accounts.js",
		order: 20,
	}],
})

export const chathubRegistration: PluginRegistration<Plugin> = {
	manifest: {
		id: chathub.id,
		name: chathub.name,
		description: chathub.description,
		version: chathub.version,
		apiVersion: PLUGIN_API_VERSION,
		roles: ["source", "protocol", "authentication", "ui", "account"],
		protocol: chathubProtocol,
		config: { fields: chathub.fields },
		trust: "in-process",
	},
	protocol: chathubProtocol,
	source: {
		resolver: chatHubSourceResolver,
		executor: chatHubSourceExecutor,
		probeCapabilities: probeChatHubCapabilities,
		validateChannel: validateChatHubChannel,
		requiresChannelCredential: false,
	},
	create: () => ({ ...chathub, fields: [...chathub.fields] }),
	businessCapabilities: [chathubAuthCapability, chathubImportUi],
}
