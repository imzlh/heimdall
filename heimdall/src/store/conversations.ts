/**
 * Conversation store — response shapes match the legacy chat.js expectations.
 * model field and messageCount are required.
 */

import { getKv } from "./kv.ts"

export interface ConvMessage {
	role: "user" | "assistant" | "system"
	content: string
	timestamp: number
	channelName?: string
	streaming?: boolean
}

export interface Conversation {
	id: string
	title: string
	model: string
	messages: ConvMessage[]
	createdAt: number
	updatedAt: number
}

export interface ConversationSummary {
	id: string
	title: string
	model: string
	createdAt: number
	updatedAt: number
	messageCount: number
}

const KEY = (id: string) => ["conversations", id] as const
const PREFIX = ["conversations"] as const

export async function listConversations(): Promise<ConversationSummary[]> {
	const kv = getKv()
	const results: ConversationSummary[] = []
	for await (const entry of kv.list<Conversation>({ prefix: PREFIX })) {
		if (!entry.value) continue
		const { messages, ...meta } = entry.value
		results.push({ ...meta, messageCount: messages.length })
	}
	return results.sort((a, b) => b.updatedAt - a.updatedAt)
}

export async function getConversation(id: string): Promise<Conversation | null> {
	const res = await getKv().get<Conversation>(KEY(id))
	return res.value ?? null
}

export async function createConversation(data: Partial<Conversation>): Promise<Conversation> {
	const now = Date.now()
	const conv: Conversation = {
		id: data.id ?? globalThis.crypto.randomUUID().slice(0, 12),
		title: data.title?.trim() || "新对话",
		model: data.model?.trim() || "",
		messages: data.messages ?? [],
		createdAt: data.createdAt ?? now,
		updatedAt: now,
	}
	await getKv().set(KEY(conv.id), conv)
	return conv
}

export async function updateConversation(
	id: string,
	patch: Partial<Conversation>,
): Promise<Conversation | null> {
	const kv = getKv()
	const res = await kv.get<Conversation>(KEY(id))
	if (!res.value) return null
	const updated: Conversation = {
		...res.value,
		...patch,
		id: res.value.id,
		title: patch.title?.trim() || res.value.title,
		model: patch.model?.trim() || res.value.model,
		updatedAt: Date.now(),
	}
	await kv.set(KEY(id), updated)
	return updated
}

export async function deleteConversation(id: string): Promise<boolean> {
	const kv = getKv()
	const res = await kv.get<Conversation>(KEY(id))
	if (!res.value) return false
	await kv.delete(KEY(id))
	return true
}
