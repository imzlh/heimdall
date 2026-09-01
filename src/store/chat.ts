import { newId } from "../util/id.ts"
import {
	CHAT_UNLINKED_ASSET_TTL_MS,
	MAX_ASK_USER_ANSWER_CHARS,
	MAX_CHAT_ASSET_BYTES,
	MAX_CHAT_STORED_ASSET_BYTES,
} from "../config/constants.ts"
import { log } from "../util/log.ts"
import { isRateLimitErrorMessage, isTransientErrorMessage } from "../util/error-classify.ts"
import { Database } from "./sqlite.ts"
import type {
	ChatAskUserAnswer,
	ChatAsset,
	ChatAssetKind,
	ChatContentPart,
	ChatConversation,
	ChatConversationDetail,
	ChatConversationSummary,
	ChatMessage,
	ChatRole,
} from "../types/chat.ts"

let db: Database | null = null
let filesRoot = ""
let transactionDepth = 0
/** Resolved at init so a test can lower it; defaults to the configured ceiling. */
let storedBytesCeiling = MAX_CHAT_STORED_ASSET_BYTES
/**
 * Serialize asset reservations in this process.
 *
 * The byte ceiling is checked before an asset's file and metadata are written,
 * and both operations await I/O. Without one shared gate, concurrent uploads
 * can all observe the same free space and collectively exceed the ceiling. The
 * SQLite connection is process-local too, so an in-process mutex is the right
 * boundary; deployments that share the database across processes still need
 * the filesystem/database to be single-owner, as the rest of this store assumes.
 */
let assetWriteTail: Promise<void> = Promise.resolve()

async function withAssetWriteLock<T>(fn: () => Promise<T>): Promise<T> {
	const previous = assetWriteTail
	let release!: () => void
	assetWriteTail = new Promise<void>((resolve) => release = resolve)
	await previous
	try {
		return await fn()
	} finally {
		release()
	}
}

export class ChatRunConflictError extends Error {
	constructor(readonly conversationId: string) {
		super("conversation already has an active generation")
		this.name = "ChatRunConflictError"
	}
}

/** Raised when storing an asset would take the asset store past its ceiling. */
export class ChatStoreFullError extends Error {
	constructor(readonly storedBytes: number, readonly limitBytes: number) {
		super(`chat asset store is full (${storedBytes} of ${limitBytes} bytes used)`)
		this.name = "ChatStoreFullError"
	}
}

interface ConversationRow {
	id: string
	title: string
	model: string
	system_prompt: string
	reasoning_effort?: string | null
	title_auto?: number | null
	mode?: "text" | "image" | null
	image_model?: string | null
	active_root_id?: string | null
	created_at: number
	updated_at: number
	message_count?: number
	last_preview?: string
}

interface MessageRow {
	id: string
	conversation_id: string
	role: ChatRole
	content_json: string
	status: "complete" | "streaming" | "error"
	model?: string | null
	metadata_json?: string | null
	parent_id?: string | null
	active_child_id?: string | null
	created_at: number
	updated_at: number
}

/** The pointers alone, for walking the tree without parsing message content. */
interface MessageTreeRow {
	id: string
	parent_id: string | null
	active_child_id: string | null
	created_at: number
}

interface AssetRow {
	id: string
	kind: ChatAssetKind
	mime: string
	name: string
	size: number
	sha256: string
	path: string
	created_at: number
	prompt: string | null
}

export interface ChatPagination {
	limit?: number
	offset?: number
}

export interface InitChatStoreOptions {
	dbPath: string
	filesDir: string
	/**
	 * Ceiling on total stored asset bytes. Overridable so a test can reach the
	 * limit without writing the whole ceiling to disk.
	 */
	maxStoredAssetBytes?: number
}

async function ensureParent(path: string): Promise<void> {
	const idx = path.lastIndexOf("/")
	if (idx > 0) await Deno.mkdir(path.slice(0, idx), { recursive: true })
}

export async function initChatStore(opts: InitChatStoreOptions): Promise<void> {
	if (db) return
	await ensureParent(opts.dbPath)
	await Deno.mkdir(opts.filesDir, { recursive: true })
	filesRoot = opts.filesDir
	storedBytesCeiling = opts.maxStoredAssetBytes ?? MAX_CHAT_STORED_ASSET_BYTES
	// node:sqlite returns safe-range integers as numbers, preserving ms epoch timestamps.
	db = new Database(opts.dbPath)
	db.exec("pragma journal_mode = WAL")
	db.exec("pragma synchronous = normal")
	db.exec("pragma foreign_keys = ON")
	// The default busy timeout is 0: a writer that finds the write lock held fails
	// instantly with SQLITE_BUSY. The server keeps one connection, so its own
	// transactions serialize and never contend — but anything else that opens the
	// file does contend, and a WAL database invites exactly that (a backup tool, an
	// operator running sqlite3 against the live db). Losing that race would surface
	// as a chat turn whose bookkeeping silently failed. Waiting a few seconds is
	// safe here because every transaction is synchronous and holds no file IO.
	db.exec("pragma busy_timeout = 5000")
	db.exec(`
		create table if not exists conversations (
			id text primary key,
			title text not null,
			model text not null,
			system_prompt text not null default '',
			reasoning_effort text not null default 'medium',
			title_auto integer not null default 0,
			mode text not null default 'text',
			image_model text not null default '',
			created_at integer not null,
			updated_at integer not null
		);
		create table if not exists messages (
			id text primary key,
			conversation_id text not null references conversations(id) on delete cascade,
			role text not null check(role in ('system','user','assistant')),
			content_json text not null,
			status text not null check(status in ('complete','streaming','error')),
			model text,
			metadata_json text,
			parent_id text references messages(id) on delete set null,
			active_child_id text,
			created_at integer not null,
			updated_at integer not null
		);
		create index if not exists idx_messages_conversation_created
			on messages(conversation_id, created_at);
		-- The index on parent_id is created after ensureColumn instead of here:
		-- "create table if not exists" leaves a pre-branch table as it found it, so
		-- indexing the column before it has been added fails on every existing
		-- database.
		create table if not exists assets (
			id text primary key,
			kind text not null,
			mime text not null,
			name text not null,
			size integer not null,
			sha256 text not null,
			path text not null,
			created_at integer not null,
			prompt text
		);
		create table if not exists message_assets (
			message_id text not null references messages(id) on delete cascade,
			asset_id text not null references assets(id) on delete cascade,
			position integer not null,
			primary key (message_id, asset_id)
		);
		create table if not exists runs (
			id text primary key,
			conversation_id text references conversations(id) on delete cascade,
			status text not null,
			model text,
			started_at integer not null,
			finished_at integer,
			error text
		);
		create table if not exists events (
			id text primary key,
			run_id text not null references runs(id) on delete cascade,
			type text not null,
			payload_json text not null,
			created_at integer not null
		);
		-- Both retention and conversation delete remove events by run. Without
		-- this index each removal scans the largest table in the schema, so a
		-- prune pass over a backlog would degrade quadratically.
		create index if not exists idx_events_run on events(run_id);
	`)
	ensureColumn("conversations", "mode", "text not null default 'text'")
	ensureColumn("conversations", "image_model", "text not null default ''")
	ensureColumn("conversations", "reasoning_effort", "text not null default 'medium'")
	// Defaults to 0 — "titled deliberately" — so conversations that predate
	// generated titles keep the ones their readers already recognize. Treating
	// them as replaceable would rewrite the whole sidebar on the next turn.
	ensureColumn("conversations", "title_auto", "integer not null default 0")
	// Nullable with no default: an asset stored before provenance was recorded has
	// no prompt, and inventing one would misattribute an image to text nobody wrote.
	ensureColumn("assets", "prompt", "text")
	// Branch pointers. A conversation is a tree of messages: `parent_id` is the
	// turn a message replies to, and `active_child_id` records which of several
	// children the reader is currently looking at. `on delete set null` keeps a
	// deleted message from taking its subtree with it (deleteChatMessage repairs
	// the chain explicitly); adding the column to an existing table is only legal
	// because its default is null.
	ensureColumn("messages", "parent_id", "text references messages(id) on delete set null")
	ensureColumn("messages", "active_child_id", "text")
	ensureColumn("conversations", "active_root_id", "text")
	// Sibling lookup walks children by parent on every read of a conversation, so
	// without this the branch pointers would turn each read into a scan of every
	// message the conversation owns. Created here because the column it indexes may
	// have only just been added above.
	db.exec("create index if not exists idx_messages_parent on messages(parent_id)")
	chainLegacyFlatMessages()
	ensureRunsCascadeOnConversationDelete()
	recoverInterruptedChatState()
	db.exec(`
		create unique index if not exists idx_runs_one_active_per_conversation
		on runs(conversation_id) where status = 'running' and conversation_id is not null
	`)
	// Created here, after the cascade rebuild, because rebuilding drops the
	// table's indexes with it. Matches the retention sweep's predicate exactly so
	// the scan seeks straight to expired rows instead of walking every run.
	db.exec(`
		create index if not exists idx_runs_expiry
		on runs(coalesce(finished_at, started_at)) where status <> 'running'
	`)
	await pruneUnlinkedChatAssets()
	// Reclaim files whose metadata row never landed (or was deleted while the
	// unlink failed); pruneUnlinkedChatAssets only sees files that still have a row.
	await reconcileOrphanAssetFiles()
}

/**
 * Columns added after the original schema, per table.
 *
 * The allowlist is what keeps this from being a string-interpolated DDL hole:
 * both the table and the column are checked against it before either reaches a
 * statement, since neither can be bound as a parameter.
 */
const ALLOWED_COLUMNS: Record<string, ReadonlySet<string>> = {
	conversations: new Set([
		"mode",
		"image_model",
		"title_auto",
		"reasoning_effort",
		"active_root_id",
	]),
	messages: new Set(["parent_id", "active_child_id"]),
	assets: new Set(["prompt"]),
}

/**
 * Link pre-branch conversations into the parent chain the tree model expects.
 *
 * Before branching, messages were a flat chronological list with no parent
 * pointers, so a database written by an older build has `parent_id` null on
 * every row. The active path is computed by walking those pointers, which would
 * read such a conversation as a pile of roots and show only one message.
 *
 * A conversation is treated as legacy only when it has more than one message and
 * *none* of them has a parent. That test cannot misfire on a branched
 * conversation: branching always produces at least one child, and a child always
 * has a parent. Conversations already linked are skipped, so this is idempotent
 * and costs one indexed count per conversation on every start.
 */
function chainLegacyFlatMessages(): void {
	const conversations = database().prepare(`
		select c.id from conversations c
		where (select count(*) from messages m where m.conversation_id = c.id) > 1
			and not exists (
				select 1 from messages m where m.conversation_id = c.id and m.parent_id is not null
			)
	`).all<{ id: string }>()
	for (const { id } of conversations) {
		withTransaction(() => {
			const rows = database().prepare(`
				select id from messages where conversation_id = ?
				order by created_at asc, rowid asc
			`).all<{ id: string }>(id)
			for (let i = 1; i < rows.length; i++) {
				database().prepare("update messages set parent_id = ? where id = ?")
					.run(rows[i - 1].id, rows[i].id)
				database().prepare("update messages set active_child_id = ? where id = ?")
					.run(rows[i].id, rows[i - 1].id)
			}
			database().prepare("update conversations set active_root_id = ? where id = ?")
				.run(rows[0].id, id)
		})
	}
	// Single-message conversations need no chain but still need a root pointer, and
	// so does any conversation the loop above just linked from an older build.
	database().prepare(`
		update conversations set active_root_id = (
			select m.id from messages m
			where m.conversation_id = conversations.id and m.parent_id is null
			order by m.created_at asc, m.rowid asc limit 1
		)
		where active_root_id is null
	`).run()
}

function ensureColumn(table: string, name: string, definition: string): void {
	if (!ALLOWED_COLUMNS[table]?.has(name)) throw new Error(`unexpected column: ${table}.${name}`)
	const columns = database().prepare(`pragma table_info(${table})`).all<{ name: string }>()
	if (!columns.some((column) => column.name === name)) {
		database().exec(`alter table ${table} add column ${name} ${definition}`)
	}
}

/**
 * Rebuild `runs` so deleting a conversation deletes its runs, and with them
 * (via the existing cascade on `events`) every recorded event.
 *
 * The original schema declared `on delete set null`, which made "delete
 * conversation" a privacy failure rather than merely a leak: the conversation
 * and its messages went away, but each run survived with a null conversation and
 * kept its events, and events hold whole serialized user and assistant
 * messages. The full text of a conversation the user explicitly asked to remove
 * stayed readable in the database forever, with nothing pointing at it to make
 * it findable or reclaimable.
 *
 * SQLite cannot alter a foreign key in place, so the table is rebuilt. Existing
 * databases are also repaired here: runs already stranded by the old rule are
 * deleted, because under `set null` a finished run with no conversation can only
 * be residue from a deleted one (every chat turn is created with a conversation).
 * Runs still marked `running` are kept regardless — this executes before
 * interrupted runs are finalized, so a crash mid-generation is not mistaken for
 * an orphan.
 */
function ensureRunsCascadeOnConversationDelete(): void {
	const foreignKeys = database().prepare("pragma foreign_key_list(runs)").all<{
		table: string
		from: string
		on_delete: string
	}>()
	const link = foreignKeys.find((fk) =>
		fk.table === "conversations" && fk.from === "conversation_id"
	)
	if (link && link.on_delete.toUpperCase() === "CASCADE") return

	// The rebuild drops the old `runs`, which would cascade into `events` and
	// destroy history we are trying to preserve. Enforcement is therefore off for
	// the copy and restored immediately afterwards; `pragma foreign_keys` is a
	// no-op inside a transaction, so it has to be toggled out here.
	database().exec("pragma foreign_keys = OFF")
	try {
		withTransaction(() => {
			database().exec(`
				create table runs_cascade (
					id text primary key,
					conversation_id text references conversations(id) on delete cascade,
					status text not null,
					model text,
					started_at integer not null,
					finished_at integer,
					error text
				)
			`)
			database().exec(`
				insert into runs_cascade
					(id, conversation_id, status, model, started_at, finished_at, error)
				select id, conversation_id, status, model, started_at, finished_at, error from runs
			`)
			database().exec("drop table runs")
			database().exec("alter table runs_cascade rename to runs")
		})
	} finally {
		database().exec("pragma foreign_keys = ON")
	}

	// Discard the history the old rule stranded. Enforcement is back on, so
	// deleting the run also deletes its events through the existing cascade.
	withTransaction(() => {
		database().prepare(`
			delete from runs
			where status <> 'running' and (
				conversation_id is null
				or conversation_id not in (select id from conversations)
			)
		`).run()
	})
}

export function resetChatStoreForTesting(): void {
	storedBytesCeiling = MAX_CHAT_STORED_ASSET_BYTES
	closeChatStore()
	filesRoot = ""
	assetWriteTail = Promise.resolve()
}

export function closeChatStore(): void {
	db?.close()
	db = null
	transactionDepth = 0
}

function database(): Database {
	if (!db) throw new Error("chat store not initialized")
	return db
}

/**
 * Re-entrant transaction helper. The outermost call owns `begin immediate` /
 * `commit`; nested calls use savepoints. `fn` is deliberately synchronous so no
 * file IO can ever be awaited while the write lock is held (long transactions
 * would block every other writer). All asset file IO is done by callers before
 * entering or after leaving the transaction.
 */
function withTransaction<T>(fn: () => T): T {
	const isOuter = transactionDepth === 0
	const depth = transactionDepth
	if (isOuter) database().exec("begin immediate")
	else database().exec(`savepoint sp_${depth}`)
	transactionDepth = depth + 1
	let result: T
	try {
		result = fn()
	} catch (err) {
		// Restore depth first so the unwind below cannot leave it skewed, then
		// release the savepoint after rolling back (rollback keeps it on the
		// stack, so re-entering the same depth would otherwise stack duplicates).
		transactionDepth = depth
		try {
			if (isOuter) database().exec("rollback")
			else {
				database().exec(`rollback to savepoint sp_${depth}`)
				database().exec(`release savepoint sp_${depth}`)
			}
		} catch {
			// A failed unwind means the connection state is already broken; keep
			// the original error, which describes the actual fault.
		}
		throw err
	}
	// Commit outside the try: a commit failure must not trigger the rollback
	// path above with a half-torn-down transaction, and must not be reported as
	// if `fn` had thrown.
	transactionDepth = depth
	if (isOuter) database().exec("commit")
	else database().exec(`release savepoint sp_${depth}`)
	return result
}

function recoverInterruptedChatState(): void {
	const now = Date.now()
	withTransaction(() => {
		database().prepare(`
			update runs
			set status = 'error', finished_at = ?, error = 'generation interrupted by restart'
			where status = 'running'
		`).run(now)
		const messages = database().prepare(
			"select id, content_json from messages where status = 'streaming'",
		).all<Pick<MessageRow, "id" | "content_json">>()
		const update = database().prepare(
			"update messages set status = 'complete', content_json = ?, updated_at = ? where id = ?",
		)
		for (const message of messages) {
			const content = parseJson<ChatContentPart[]>(message.content_json, []).map((part) => {
				if (part.type === "image_generation" && part.status === "generating") {
					return { ...part, status: "failed" as const, message: "生成已中断" }
				}
				if (part.type === "tool_activity" && part.status === "running") {
					return { ...part, status: "error" as const, message: "执行已中断" }
				}
				return part
			})
			update.run(JSON.stringify(content), now, message.id)
		}
	})
}

function parseJson<T>(value: string | null | undefined, fallback: T): T {
	if (!value) return fallback
	try {
		return JSON.parse(value) as T
	} catch {
		return fallback
	}
}

function contentPreview(content: ChatContentPart[]): string {
	for (const part of content) {
		if (part.type === "text" && part.text.trim()) return part.text.trim().slice(0, 80)
		if (part.type === "asset") {
			return part.kind === "generated_image" ? "[生成图片]" : `[${part.mime}]`
		}
		if (part.type === "image_generation") {
			return part.status === "generating" ? "[正在生成图片]" : "[图片生成失败]"
		}
		if (part.type === "tool_activity") {
			return part.status === "running" ? "[正在使用工具]" : "[已使用工具]"
		}
		if (part.type === "ask_user") {
			return part.status === "pending" ? "[等待你的回答]" : "[已回答]"
		}
		if (part.type === "error") return part.message.slice(0, 80)
	}
	return ""
}

function conversationFromRow(row: ConversationRow): ChatConversation {
	const reasoningEffort = ["low", "medium", "high"].includes(row.reasoning_effort ?? "")
		? row.reasoning_effort as "low" | "medium" | "high"
		: "medium"
	return {
		id: row.id,
		title: row.title,
		model: row.model,
		systemPrompt: row.system_prompt,
		reasoningEffort,
		titleAuto: (row.title_auto ?? 0) === 1,
		mode: row.mode === "image" ? "image" : "text",
		imageModel: row.image_model ?? "",
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	}
}

function summaryFromRow(row: ConversationRow): ChatConversationSummary {
	return {
		...conversationFromRow(row),
		messageCount: row.message_count ?? 0,
		lastMessagePreview: row.last_preview ?? "",
	}
}

function messageFromRow(row: MessageRow): ChatMessage {
	return {
		id: row.id,
		conversationId: row.conversation_id,
		role: row.role,
		content: parseJson<ChatContentPart[]>(row.content_json, []),
		status: row.status,
		model: row.model ?? undefined,
		metadata: parseJson<Record<string, unknown>>(row.metadata_json, {}),
		parentId: row.parent_id ?? null,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
	}
}

function assetFromRow(row: AssetRow): ChatAsset {
	return {
		id: row.id,
		kind: row.kind,
		mime: row.mime,
		name: row.name,
		size: row.size,
		sha256: row.sha256,
		path: row.path,
		url: `/api/chat/assets/${row.id}`,
		createdAt: row.created_at,
		...(row.prompt ? { prompt: row.prompt } : {}),
	}
}

function normalizePagination(options: ChatPagination = {}): { limit?: number; offset: number } {
	const offset = Math.max(0, Math.floor(options.offset ?? 0))
	if (options.limit === undefined) return { offset }
	return {
		limit: Math.max(1, Math.min(200, Math.floor(options.limit))),
		offset,
	}
}

export function listChatConversations(options: ChatPagination = {}): ChatConversationSummary[] {
	const page = normalizePagination(options)
	const sql = `
		select c.*,
			(select count(*) from messages m where m.conversation_id = c.id) as message_count,
			(select m.content_json from messages m where m.conversation_id = c.id order by m.created_at desc, m.rowid desc limit 1) as last_preview
		from conversations c
		order by c.updated_at desc, c.rowid desc
	`
	const rows = page.limit === undefined
		? database().prepare(sql).all<ConversationRow>()
		: database().prepare(`${sql} limit ? offset ?`).all<ConversationRow>(page.limit, page.offset)
	return rows.map((row) => {
		const raw = row.last_preview
		const parts = typeof raw === "string" ? parseJson<ChatContentPart[]>(raw, []) : []
		return { ...summaryFromRow(row), lastMessagePreview: contentPreview(parts) }
	})
}

export function createChatConversation(input: {
	title?: string
	model?: string
	systemPrompt?: string
	reasoningEffort?: "low" | "medium" | "high"
	/**
	 * Marks `title` as a provisional guess. Defaults to false whenever a title is
	 * supplied, so a caller that names a conversation — a fork, an API client —
	 * keeps that name. The orchestrator opts in for the stand-in it derives
	 * before the model has answered.
	 */
	titleAuto?: boolean
	mode?: "text" | "image"
	imageModel?: string
} = {}): ChatConversation {
	const now = Date.now()
	const conv: ChatConversation = {
		id: newId("conv"),
		title: input.title?.trim() || "新对话",
		model: input.model?.trim() || "",
		systemPrompt: input.systemPrompt?.trim() || "",
		reasoningEffort: input.reasoningEffort ?? "medium",
		titleAuto: input.titleAuto ?? !input.title?.trim(),
		mode: input.mode === "image" ? "image" : "text",
		imageModel: input.imageModel?.trim() || "",
		createdAt: now,
		updatedAt: now,
	}
	database().prepare(`
		insert into conversations
			(id, title, model, system_prompt, reasoning_effort, title_auto, mode, image_model, created_at, updated_at)
		values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`).run(
		conv.id,
		conv.title,
		conv.model,
		conv.systemPrompt,
		conv.reasoningEffort,
		conv.titleAuto ? 1 : 0,
		conv.mode,
		conv.imageModel,
		conv.createdAt,
		conv.updatedAt,
	)
	return conv
}

export function updateChatConversation(
	id: string,
	patch: Partial<
		Pick<
			ChatConversation,
			"title" | "model" | "systemPrompt" | "reasoningEffort" | "titleAuto" | "mode" | "imageModel"
		>
	>,
): ChatConversation | null {
	const current = getChatConversation(id)
	if (!current) return null
	assertNoActiveChatRun(id)
	const retitled = Boolean(patch.title?.trim())
	const next: ChatConversation = {
		...current,
		title: patch.title?.trim() || current.title,
		model: patch.model?.trim() || current.model,
		systemPrompt: patch.systemPrompt !== undefined ? patch.systemPrompt : current.systemPrompt,
		reasoningEffort: patch.reasoningEffort === undefined
			? current.reasoningEffort
			: patch.reasoningEffort,
		// A new title is a deliberate choice unless its author says otherwise, so
		// renaming through any route stops later turns from overwriting it.
		titleAuto: patch.titleAuto ?? (retitled ? false : current.titleAuto),
		mode: patch.mode === undefined ? current.mode : (patch.mode === "image" ? "image" : "text"),
		imageModel: patch.imageModel === undefined ? current.imageModel : patch.imageModel.trim(),
		updatedAt: Date.now(),
	}
	database().prepare(`
		update conversations
		set title = ?, model = ?, system_prompt = ?, reasoning_effort = ?, title_auto = ?, mode = ?, image_model = ?,
			updated_at = ?
		where id = ?
	`).run(
		next.title,
		next.model,
		next.systemPrompt,
		next.reasoningEffort,
		next.titleAuto ? 1 : 0,
		next.mode,
		next.imageModel,
		next.updatedAt,
		id,
	)
	return next
}

export function getChatConversation(id: string): ChatConversation | null {
	const row = database().prepare("select * from conversations where id = ?").get<ConversationRow>(
		id,
	)
	return row ? conversationFromRow(row) : null
}

export function getChatConversationDetail(
	id: string,
	options: ChatPagination = {},
): ChatConversationDetail | null {
	const conv = getChatConversation(id)
	if (!conv) return null
	// Pure read: abandoned streams are presented as terminal in memory only.
	// Durable finalization happens at startup (recoverInterruptedChatState) or
	// via sweepStaleStreamingMessages(); reads never take a write lock.
	const messages = presentStaleStreamingMessages(id, listChatMessages(id, options))
	return { ...conv, messages }
}

/**
 * Age-gated, read-only projection of abandoned `streaming` rows to `complete`.
 * Keeps `getChatConversationDetail` free of write transactions (a read taking
 * `begin immediate` made concurrent readers of one conversation fight over the
 * write lock and risk SQLITE_BUSY) while preserving the response contract:
 * stale streams are never surfaced as "still generating".
 */
function presentStaleStreamingMessages(
	conversationId: string,
	messages: ChatMessage[],
): ChatMessage[] {
	if (!messages.some((message) => message.status === "streaming")) return messages
	if (hasActiveChatRun(conversationId)) return messages
	const cutoff = Date.now() - STALE_STREAMING_MS
	return messages.map((message) =>
		// Strict `>` mirrors finalizeStaleStreamingMessages so both paths agree.
		message.status === "streaming" && message.updatedAt <= cutoff
			? {
				...message,
				status: "complete",
				content: message.content.map((part) => {
					if (part.type === "image_generation" && part.status === "generating") {
						return { ...part, status: "failed" as const, message: "生成已中断" }
					}
					if (part.type === "tool_activity" && part.status === "running") {
						return { ...part, status: "error" as const, message: "执行已中断" }
					}
					return part
				}),
			}
			: message
	)
}

/**
 * Durably finalize abandoned `streaming` rows across every conversation.
 * Intended for a background sweep (or an explicit maintenance call) now that
 * the read path no longer writes. Conversations with an active run are skipped.
 */
export function sweepStaleStreamingMessages(
	options: FinalizeStaleStreamingOptions = {},
): ChatMessage[] {
	const ids = database().prepare(`
		select distinct conversation_id from messages where status = 'streaming'
	`).all<{ conversation_id: string }>()
	const finalized: ChatMessage[] = []
	for (const { conversation_id } of ids) {
		finalized.push(...finalizeStaleStreamingMessages(conversation_id, options))
	}
	return finalized
}

export async function deleteChatConversation(id: string): Promise<boolean> {
	const existing = getChatConversation(id)
	if (!existing) return false
	assertNoActiveChatRun(id)
	const unusedAssets = withTransaction(() => {
		const assets = database().prepare(`
			select distinct a.* from assets a
			join message_assets ma on ma.asset_id = a.id
			join messages m on m.id = ma.message_id
			where m.conversation_id = ?
		`).all<AssetRow>(id).map(assetFromRow)
		deleteRunHistoryForConversation(id)
		database().prepare("delete from conversations where id = ?").run(id)
		const unused = filterUnusedAssets(assets)
		deleteAssetRows(unused)
		return unused
	})
	await deleteAssetFiles(unusedAssets)
	return true
}

/**
 * Erase the run and event rows belonging to one conversation.
 *
 * Events carry entire serialized messages, so this is what makes "delete
 * conversation" actually delete the content rather than just unlink it. The
 * schema cascade covers this too, but deleting explicitly keeps the guarantee
 * from depending on the connection having `pragma foreign_keys` enabled and on
 * the rebuild having already run. It must happen before the conversation row
 * goes away, since that row is how the runs are found.
 */
function deleteRunHistoryForConversation(conversationId: string): void {
	database().prepare(`
		delete from events
		where run_id in (select id from runs where conversation_id = ?)
	`).run(conversationId)
	database().prepare("delete from runs where conversation_id = ?").run(conversationId)
}

/**
 * The pointer rows of one conversation, grouped for a tree walk.
 *
 * Loading ids and timestamps rather than whole rows is what keeps a bounded read
 * bounded: the path has to be known before the window can be sliced, and parsing
 * every message's JSON to find out which ones are on it would defeat the limit.
 * Children are ordered oldest→newest so a sibling's position is stable — the
 * `< 1/3 >` counter must not renumber itself when a new variant is added.
 */
function loadMessageTree(conversationId: string): {
	children: Map<string | null, MessageTreeRow[]>
	byId: Map<string, MessageTreeRow>
} {
	const rows = database().prepare(`
		select id, parent_id, active_child_id, created_at from messages
		where conversation_id = ?
		order by created_at asc, rowid asc
	`).all<MessageTreeRow>(conversationId)
	const children = new Map<string | null, MessageTreeRow[]>()
	const byId = new Map<string, MessageTreeRow>()
	for (const row of rows) {
		byId.set(row.id, row)
		const key = row.parent_id ?? null
		const bucket = children.get(key)
		if (bucket) bucket.push(row)
		else children.set(key, [row])
	}
	// A `parent_id` pointing at a message in another conversation, or at one that
	// was deleted and had the pointer nulled unevenly, would strand its subtree
	// off every path. Re-seat those as roots so no message is unreachable.
	for (const row of rows) {
		if (row.parent_id !== null && !byId.has(row.parent_id)) {
			const orphans = children.get(row.parent_id)
			if (!orphans) continue
			children.delete(row.parent_id)
			const roots = children.get(null)
			if (roots) roots.push(...orphans)
			else children.set(null, orphans)
		}
	}
	const roots = children.get(null)
	if (roots) roots.sort((a, b) => a.created_at - b.created_at)
	return { children, byId }
}

/**
 * The chain of messages the reader is currently looking at, oldest first.
 *
 * At each step the stored `active_child_id` wins when it still names a real
 * child; otherwise the newest child does. Falling back to the newest is what
 * makes an ordinary send land on the visible path without having to write a
 * pointer for it, and what keeps a conversation readable if a pointer is ever
 * left dangling by a delete.
 */
function activePathIds(conversationId: string, activeRootId: string | null): string[] {
	const { children, byId } = loadMessageTree(conversationId)
	const pick = (parentId: string | null, preferred: string | null): MessageTreeRow | undefined => {
		const bucket = children.get(parentId)
		if (!bucket || bucket.length === 0) return undefined
		if (preferred) {
			const chosen = bucket.find((row) => row.id === preferred)
			if (chosen) return chosen
		}
		return bucket[bucket.length - 1]
	}
	const path: string[] = []
	// Guards against a cycle written by a bug or a hand-edited database: a pointer
	// loop would otherwise hang the read that renders the conversation.
	const seen = new Set<string>()
	let current = pick(null, activeRootId)
	while (current && !seen.has(current.id)) {
		seen.add(current.id)
		path.push(current.id)
		const next = pick(current.id, current.active_child_id ?? null)
		current = next && byId.has(next.id) ? next : undefined
	}
	return path
}

/**
 * How many variants a message shares its parent with, and which one it is.
 *
 * Both numbers are 1-based for the `< 1/3 >` control, and a message with no
 * siblings reports `{ index: 1, count: 1 }` so the UI can hide the control by
 * testing `count > 1` alone.
 */
function siblingInfoFor(
	conversationId: string,
	ids: readonly string[],
): Map<string, { index: number; count: number }> {
	const info = new Map<string, { index: number; count: number }>()
	if (ids.length === 0) return info
	const { children, byId } = loadMessageTree(conversationId)
	for (const id of ids) {
		const row = byId.get(id)
		if (!row) continue
		const bucket = children.get(row.parent_id ?? null) ?? []
		const index = bucket.findIndex((candidate) => candidate.id === id)
		info.set(id, { index: index < 0 ? 0 : index + 1, count: bucket.length })
	}
	return info
}

/**
 * Attach one message's sibling position without walking the whole conversation.
 *
 * Every read that returns a single message goes through here, because the fields
 * have to survive the trip to the client on their own: a `message` or `done`
 * frame is merged over the copy the page already holds, so a message emitted
 * without them overwrites good metadata with `undefined` and the `< 1/3 >`
 * control silently stops rendering.
 *
 * Scoped to the sibling set rather than the tree — a handful of rows behind the
 * `parent_id` index — because this runs on the streaming path, where a delta
 * flush would otherwise pay for loading every message in the conversation.
 */
function withBranchInfo(message: ChatMessage): ChatMessage {
	const parentId = message.parentId ?? null
	const siblings = parentId === null
		? database().prepare(`
			select id from messages where conversation_id = ? and parent_id is null
			order by created_at asc, rowid asc
		`).all<{ id: string }>(message.conversationId)
		: database().prepare(`
			select id from messages where parent_id = ?
			order by created_at asc, rowid asc
		`).all<{ id: string }>(parentId)
	const at = siblings.findIndex((row) => row.id === message.id)
	return {
		...message,
		branchIndex: at < 0 ? 1 : at + 1,
		branchCount: siblings.length === 0 ? 1 : siblings.length,
	}
}

export function listChatMessages(
	conversationId: string,
	options: ChatPagination = {},
): ChatMessage[] {
	const page = normalizePagination(options)
	const conv = database().prepare("select active_root_id from conversations where id = ?")
		.get<{ active_root_id?: string | null }>(conversationId)
	const path = activePathIds(conversationId, conv?.active_root_id ?? null)
	// Unbounded: the whole active path, oldest→newest. With a limit: the newest
	// window of that path, so callers keep the ascending page they always got.
	const window = page.limit === undefined ? path : path.slice(
		Math.max(0, path.length - page.limit - page.offset),
		Math.max(0, path.length - page.offset),
	)
	if (window.length === 0) return []
	const placeholders = window.map(() => "?").join(", ")
	const rows = database().prepare(`
		select * from messages where id in (${placeholders})
	`).all<MessageRow>(...window)
	const byId = new Map(rows.map((row) => [row.id, row]))
	const siblings = siblingInfoFor(conversationId, window)
	// Ordered by the path rather than by the `in (...)` result, which is unordered.
	return window.flatMap((id) => {
		const row = byId.get(id)
		if (!row) return []
		const sibling = siblings.get(id) ?? { index: 1, count: 1 }
		return [{
			...messageFromRow(row),
			branchIndex: sibling.index,
			branchCount: sibling.count,
		}]
	})
}

/** Default grace period before a `streaming` row is treated as abandoned. */
export const STALE_STREAMING_MS = 60_000

export interface FinalizeStaleStreamingOptions {
	/** Finalize only rows with updated_at older than this many ms (default STALE_STREAMING_MS). */
	olderThanMs?: number
	/** When true, finalize every streaming row regardless of age. */
	force?: boolean
}

/**
 * Turn abandoned `streaming` rows into terminal `complete` status so reloads
 * and later history builds are not stuck on an open stream forever.
 * Partial content is preserved. In-flight streams stay streaming until they
 * age past the grace window (or `force` is set).
 */
export function finalizeStaleStreamingMessages(
	conversationId: string,
	options: FinalizeStaleStreamingOptions = {},
): ChatMessage[] {
	const force = options.force === true
	if (!force && hasActiveChatRun(conversationId)) return []
	const olderThanMs = Math.max(0, options.olderThanMs ?? STALE_STREAMING_MS)
	const cutoff = Date.now() - olderThanMs
	const rows = database().prepare(`
		select * from messages
		where conversation_id = ? and status = 'streaming'
		order by created_at asc, rowid asc
	`).all<MessageRow>(conversationId)
	const finalized: ChatMessage[] = []
	for (const row of rows) {
		// Strict `>` so olderThanMs: 0 finalizes rows written in the same ms as now
		// (Date.now() equality would otherwise leave them streaming forever under `>=`).
		if (!force && row.updated_at > cutoff) continue
		const content = parseJson<ChatContentPart[]>(row.content_json, []).map((part) => {
			if (part.type === "image_generation" && part.status === "generating") {
				return { ...part, status: "failed" as const, message: "生成已中断" }
			}
			if (part.type === "tool_activity" && part.status === "running") {
				return { ...part, status: "error" as const, message: "执行已中断" }
			}
			return part
		})
		const next = updateChatMessage(row.id, { status: "complete", content })
		if (next) finalized.push(next)
	}
	return finalized
}

export function getChatMessage(id: string): ChatMessage | null {
	const row = database().prepare("select * from messages where id = ?").get<MessageRow>(id)
	return row ? withBranchInfo(messageFromRow(row)) : null
}

/**
 * The last message on the conversation's active path, or null when it is empty.
 * This is the parent an ordinary new turn hangs from.
 */
function activeLeafId(conversationId: string): string | null {
	const conv = database().prepare("select active_root_id from conversations where id = ?")
		.get<{ active_root_id?: string | null }>(conversationId)
	const path = activePathIds(conversationId, conv?.active_root_id ?? null)
	return path.length > 0 ? path[path.length - 1] : null
}

/**
 * Point the tree at `messageId`, making it the visible choice among its siblings.
 *
 * A root is selected on the conversation, a child on its parent, because those
 * are the two places a set of siblings can live.
 */
function setActiveChoice(
	conversationId: string,
	parentId: string | null,
	messageId: string,
): void {
	if (parentId === null) {
		database().prepare("update conversations set active_root_id = ? where id = ?")
			.run(messageId, conversationId)
		return
	}
	database().prepare("update messages set active_child_id = ? where id = ?")
		.run(messageId, parentId)
}

/**
 * Insert a message.
 *
 * `parentId` is the turn it replies to. Omitted, it defaults to the end of the
 * active path, which is what every ordinary send wants: the new message extends
 * what the reader is looking at. Passing `null` explicitly makes a new root,
 * which is how editing the very first message of a conversation branches it.
 *
 * The insert also claims the active slot among its siblings, so a freshly
 * created variant is the one on screen.
 */
export function addChatMessage(input: {
	conversationId: string
	role: ChatRole
	content: ChatContentPart[]
	status?: ChatMessage["status"]
	model?: string
	metadata?: Record<string, unknown>
	parentId?: string | null
}): ChatMessage {
	return withTransaction(() => {
		const now = Date.now()
		const parentId = input.parentId === undefined
			? activeLeafId(input.conversationId)
			: input.parentId
		const msg: ChatMessage = {
			id: newId("msg"),
			conversationId: input.conversationId,
			role: input.role,
			content: input.content,
			status: input.status ?? "complete",
			model: input.model,
			metadata: input.metadata ?? {},
			parentId,
			createdAt: now,
			updatedAt: now,
		}
		database().prepare(`
			insert into messages
				(id, conversation_id, role, content_json, status, model, metadata_json, parent_id, created_at, updated_at)
			values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`).run(
			msg.id,
			msg.conversationId,
			msg.role,
			JSON.stringify(msg.content),
			msg.status,
			msg.model,
			JSON.stringify(msg.metadata ?? {}),
			parentId,
			msg.createdAt,
			msg.updatedAt,
		)
		setActiveChoice(msg.conversationId, parentId, msg.id)
		linkMessageAssets(msg)
		touchConversation(msg.conversationId)
		return withBranchInfo(msg)
	})
}

function addChatMessageWithTimestamps(input: {
	conversationId: string
	role: ChatRole
	content: ChatContentPart[]
	status?: ChatMessage["status"]
	model?: string
	metadata?: Record<string, unknown>
	createdAt?: number
	updatedAt?: number
	parentId?: string | null
}): ChatMessage {
	return withTransaction(() => {
		const now = Date.now()
		const parentId = input.parentId === undefined
			? activeLeafId(input.conversationId)
			: input.parentId
		const msg: ChatMessage = {
			id: newId("msg"),
			conversationId: input.conversationId,
			role: input.role,
			content: input.content,
			status: input.status ?? "complete",
			model: input.model,
			metadata: input.metadata ?? {},
			parentId,
			createdAt: input.createdAt ?? now,
			updatedAt: input.updatedAt ?? input.createdAt ?? now,
		}
		database().prepare(`
			insert into messages
				(id, conversation_id, role, content_json, status, model, metadata_json, parent_id, created_at, updated_at)
			values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`).run(
			msg.id,
			msg.conversationId,
			msg.role,
			JSON.stringify(msg.content),
			msg.status,
			msg.model,
			JSON.stringify(msg.metadata ?? {}),
			parentId,
			msg.createdAt,
			msg.updatedAt,
		)
		setActiveChoice(msg.conversationId, parentId, msg.id)
		linkMessageAssets(msg)
		touchConversation(msg.conversationId)
		return withBranchInfo(msg)
	})
}

export function updateChatMessage(
	id: string,
	patch: Partial<Pick<ChatMessage, "content" | "status" | "model" | "metadata">>,
): ChatMessage | null {
	return withTransaction(() => {
		const row = database().prepare("select * from messages where id = ?").get<MessageRow>(id)
		if (!row) return null
		const current = messageFromRow(row)
		const next: ChatMessage = {
			...current,
			content: patch.content ?? current.content,
			status: patch.status ?? current.status,
			model: patch.model ?? current.model,
			metadata: patch.metadata ?? current.metadata,
			updatedAt: Date.now(),
		}
		database().prepare(`
			update messages set content_json = ?, status = ?, model = ?, metadata_json = ?, updated_at = ? where id = ?
		`).run(
			JSON.stringify(next.content),
			next.status,
			next.model,
			JSON.stringify(next.metadata ?? {}),
			next.updatedAt,
			id,
		)
		database().prepare("delete from message_assets where message_id = ?").run(id)
		linkMessageAssets(next)
		touchConversation(next.conversationId)
		return withBranchInfo(next)
	})
}

export async function deleteChatMessage(
	id: string,
	conversationId?: string,
): Promise<ChatConversationDetail | null> {
	const current = getChatMessage(id)
	if (!current) return null
	if (conversationId && current.conversationId !== conversationId) return null
	assertNoActiveChatRun(current.conversationId)
	const unusedAssets = withTransaction(() => {
		const assets = linkedAssetsForMessage(id)
		// Splice the message out of the tree instead of letting its children fall
		// out of every path. `on delete set null` would turn each child into a new
		// root, so a reader who deleted one turn from the middle of a thread would
		// see everything after it vanish. Adopting them to the deleted message's own
		// parent preserves the reading order on either side of the gap.
		const children = database().prepare(
			"select id from messages where parent_id = ? order by created_at asc, rowid asc",
		).all<{ id: string }>(id)
		const parentId = current.parentId ?? null
		for (const child of children) {
			database().prepare("update messages set parent_id = ? where id = ?").run(parentId, child.id)
		}
		// The vacated active slot goes to the first adopted child, which is the one
		// that was being read through the deleted message.
		const heir = children.length > 0 ? children[0].id : null
		if (parentId === null) {
			const root = database().prepare("select active_root_id from conversations where id = ?")
				.get<{ active_root_id?: string | null }>(current.conversationId)
			if ((root?.active_root_id ?? null) === id) {
				database().prepare("update conversations set active_root_id = ? where id = ?")
					.run(heir, current.conversationId)
			}
		} else {
			const parent = database().prepare("select active_child_id from messages where id = ?")
				.get<{ active_child_id?: string | null }>(parentId)
			if ((parent?.active_child_id ?? null) === id) {
				database().prepare("update messages set active_child_id = ? where id = ?")
					.run(heir, parentId)
			}
		}
		database().prepare("delete from messages where id = ?").run(id)
		touchConversation(current.conversationId)
		const unused = filterUnusedAssets(assets)
		deleteAssetRows(unused)
		return unused
	})
	await deleteAssetFiles(unusedAssets)
	return getChatConversationDetail(current.conversationId)
}

/**
 * Move the conversation to the previous or next variant of `messageId`.
 *
 * `messageId` is the variant currently on the path, and direction steps through
 * its siblings in creation order — the same order the `< 1/3 >` counter numbers
 * them, so "next" always means the higher number. Returns null when there is no
 * sibling in that direction, which the caller reports as a 409 rather than a 404:
 * the message exists, the move does not.
 *
 * Only a pointer is rewritten. Nothing is copied and nothing is deleted, so
 * paging away from a variant and back returns to it unchanged, including the
 * subtree that was being read underneath it — every message below remembers its
 * own active child.
 */
export function switchChatBranch(
	conversationId: string,
	messageId: string,
	direction: "prev" | "next",
): ChatConversationDetail | null | "no_sibling" {
	const target = getChatMessage(messageId)
	if (!target || target.conversationId !== conversationId) return null
	assertNoActiveChatRun(conversationId)
	const { children } = loadMessageTree(conversationId)
	const siblings = children.get(target.parentId ?? null) ?? []
	const at = siblings.findIndex((row) => row.id === messageId)
	if (at < 0) return null
	const next = siblings[direction === "next" ? at + 1 : at - 1]
	if (!next) return "no_sibling"
	withTransaction(() => {
		setActiveChoice(conversationId, target.parentId ?? null, next.id)
		touchConversation(conversationId)
	})
	return getChatConversationDetail(conversationId)
}

/**
 * Add a sibling of `messageId` holding `text`, and read the conversation through
 * it. Used by an edit that needs no new generation — editing an assistant turn
 * records the reader's wording as another variant of that turn.
 */
export function addChatMessageVariant(input: {
	conversationId: string
	messageId: string
	text: string
}): ChatConversationDetail | null {
	const source = getChatMessage(input.messageId)
	if (!source || source.conversationId !== input.conversationId) return null
	assertNoActiveChatRun(input.conversationId)
	withTransaction(() => {
		addChatMessage({
			conversationId: input.conversationId,
			role: source.role,
			content: replaceTextContent(source.content, input.text),
			status: "complete",
			model: source.model,
			metadata: source.metadata,
			parentId: source.parentId ?? null,
		})
	})
	return getChatConversationDetail(input.conversationId)
}

export interface ForkChatConversationOptions {
	sourceConversationId: string
	throughMessageId?: string
	includeThroughMessage?: boolean
	title?: string
	replacementText?: string
}

export function forkChatConversation(
	options: ForkChatConversationOptions,
): ChatConversationDetail | null {
	const source = getChatConversationDetail(options.sourceConversationId)
	if (!source) return null
	assertNoActiveChatRun(options.sourceConversationId)
	const sourceMessages = source.messages
	const throughIdx = options.throughMessageId
		? sourceMessages.findIndex((m) => m.id === options.throughMessageId)
		: sourceMessages.length - 1
	if (throughIdx < 0) return null
	const includeThrough = options.includeThroughMessage !== false
	const copied = sourceMessages.slice(0, includeThrough ? throughIdx + 1 : throughIdx)
	const convId = withTransaction(() => {
		const conv = createChatConversation({
			title: options.title ?? `${source.title} · fork`,
			model: source.model,
			systemPrompt: source.systemPrompt,
			// Carried like every other conversation-level setting. Omitting it reset
			// the fork to the default, so retrying a message from a high-effort
			// conversation silently answered it with less reasoning than the
			// conversation it came from.
			reasoningEffort: source.reasoningEffort,
			mode: source.mode,
			imageModel: source.imageModel,
		})
		for (const original of copied) {
			const isTarget = original.id === options.throughMessageId
			const content = isTarget && options.replacementText !== undefined
				? replaceTextContent(original.content, options.replacementText)
				: original.content
			addChatMessageWithTimestamps({
				conversationId: conv.id,
				role: original.role,
				content,
				status: original.status === "streaming" ? "complete" : original.status,
				model: original.model,
				metadata: original.metadata,
				createdAt: original.createdAt,
				updatedAt: Date.now(),
			})
		}
		return conv.id
	})
	return getChatConversationDetail(convId)
}

function replaceTextContent(content: ChatContentPart[], text: string): ChatContentPart[] {
	const trimmed = text.trim()
	const assets = content.filter((p): p is Extract<ChatContentPart, { type: "asset" }> =>
		p.type === "asset"
	)
	return trimmed ? [{ type: "text", text: trimmed }, ...assets] : assets
}

function linkMessageAssets(message: ChatMessage): void {
	let pos = 0
	for (const part of message.content) {
		if (part.type !== "asset") continue
		database().prepare(`
			insert or ignore into message_assets (message_id, asset_id, position) values (?, ?, ?)
		`).run(message.id, part.assetId, pos++)
	}
}

function linkedAssetsForMessage(messageId: string): ChatAsset[] {
	return database().prepare(`
		select a.* from assets a
		join message_assets ma on ma.asset_id = a.id
		where ma.message_id = ?
	`).all<AssetRow>(messageId).map(assetFromRow)
}

function filterUnusedAssets(assets: ChatAsset[]): ChatAsset[] {
	return assets.filter((asset) =>
		!database().prepare("select 1 from message_assets where asset_id = ? limit 1").get(asset.id)
	)
}

function deleteAssetRows(assets: ChatAsset[]): void {
	for (const asset of assets) database().prepare("delete from assets where id = ?").run(asset.id)
}

async function deleteAssetFiles(assets: ChatAsset[]): Promise<void> {
	for (const asset of assets) await deleteAssetFile(asset).catch(() => {})
}

function touchConversation(id: string): void {
	database().prepare("update conversations set updated_at = ? where id = ?").run(Date.now(), id)
}

/**
 * Extensions permitted for each type the chat product stores, canonical first.
 *
 * Only these types ever reach the store: the upload route verifies bytes against
 * their declared type before calling in, and generated images are downloaded
 * under an equally narrow allowlist.
 */
const ASSET_EXTENSIONS = new Map<string, readonly string[]>([
	["image/png", ["png"]],
	["image/jpeg", ["jpg", "jpeg"]],
	["image/webp", ["webp"]],
	["image/gif", ["gif"]],
])

/**
 * Derive the on-disk extension from the asset's verified type.
 *
 * The mime is authoritative and the upload name may only select among the
 * spellings that type already allows. Taking the extension from the name instead
 * let a caller choose it outright, so the asset directory filled with
 * `.exe`/`.html`/`.php` files that the product cannot serve or send — junk that
 * is merely misleading to anyone inspecting the directory, since the asset route
 * serves everything outside its inline image set as a `nosniff` attachment.
 *
 * A name-derived candidate is still whitelisted to `[a-z0-9]` before comparison
 * so separators (`/`, `\`) and traversal segments can never reach the stored
 * path: `a.b/c` used to yield `.b/c` and silently created a nested directory
 * under filesRoot. An unrecognized mime gets no extension at all rather than one
 * the caller supplied.
 */
function extensionFor(mime: string, name: string): string {
	const allowed = ASSET_EXTENSIONS.get(mime.split(";", 1)[0].trim().toLowerCase())
	if (!allowed) return ""
	const lower = name.toLowerCase()
	const dot = lower.lastIndexOf(".")
	if (dot >= 0 && lower.length - dot <= 8) {
		const candidate = lower.slice(dot + 1)
		if (/^[a-z0-9]+$/.test(candidate) && allowed.includes(candidate)) return `.${candidate}`
	}
	return `.${allowed[0]}`
}

/**
 * Bytes currently held by the asset store.
 *
 * Summed from the metadata rather than walked on disk: the row set is the
 * authority for what is retained, the sum is a single indexed aggregate, and it
 * runs on the upload path where a directory walk over thousands of files would be
 * felt. Files present without a row are reclaimed by orphan reconciliation, so
 * the two converge.
 */
function storedAssetBytes(): number {
	const row = database().prepare("select coalesce(sum(size), 0) as total from assets").get<
		{ total: number }
	>()
	return row?.total ?? 0
}

export async function createChatAsset(input: {
	bytes: Uint8Array
	mime: string
	name?: string
	kind?: ChatAssetKind
	/** For a generated image, the prompt it came from. Bounded by the caller. */
	prompt?: string
}): Promise<ChatAsset> {
	if (input.bytes.byteLength > MAX_CHAT_ASSET_BYTES) {
		throw new Error(`asset exceeds ${MAX_CHAT_ASSET_BYTES} bytes`)
	}
	return await withAssetWriteLock(async () => {
		// Per-asset and per-message limits bound one request; neither bounds the total.
		// Rate limiting bounds the RATE of uploads, not the sum of them, and an asset
		// attached to a message is never reclaimed by age — only unlinked ones are, and
		// only after a day. So without a ceiling here, ordinary sustained use fills the
		// disk, and a full disk takes down the KV store the whole gateway runs on: the
		// proxy stops routing because a chat attachment could not be written.
		//
		// Refusing the write is the only safe response. Evicting somebody's attachment
		// to make room for a new one would silently destroy conversation content, so
		// the operator is told to raise the ceiling or delete conversations instead.
		const storedBytes = storedAssetBytes()
		if (storedBytes + input.bytes.byteLength > storedBytesCeiling) {
			log.warn("chat asset store is full; refusing the write", {
				storedBytes,
				limitBytes: storedBytesCeiling,
				incomingBytes: input.bytes.byteLength,
			})
			throw new ChatStoreFullError(storedBytes, storedBytesCeiling)
		}
		// Digested in place. Copying the bytes into a standalone ArrayBuffer first
		// duplicated the whole asset (up to MAX_CHAT_ASSET_BYTES) purely in order to
		// hash it. `digest` reads any byte view; the annotation only narrows
		// `Uint8Array`'s backing-buffer type parameter, which `BufferSource` pins to
		// `ArrayBuffer`.
		const hash = await crypto.subtle.digest("SHA-256", input.bytes as Uint8Array<ArrayBuffer>)
		const sha256 = [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("")
		const id = newId("asset")
		const name = input.name?.trim() || id
		const ext = extensionFor(input.mime, name)
		const rel = `${sha256.slice(0, 2)}/${id}${ext}`
		const full = `${filesRoot}/${rel}`
		await ensureParent(full)
		await Deno.writeFile(full, input.bytes)
		const now = Date.now()
		const asset: ChatAsset = {
			id,
			kind: input.kind ?? (input.mime.startsWith("image/") ? "image" : "file"),
			mime: input.mime || "application/octet-stream",
			name,
			size: input.bytes.byteLength,
			sha256,
			path: rel,
			url: `/api/chat/assets/${id}`,
			createdAt: now,
			...(input.prompt ? { prompt: input.prompt } : {}),
		}
		try {
			database().prepare(`
				insert into assets (id, kind, mime, name, size, sha256, path, created_at, prompt)
				values (?, ?, ?, ?, ?, ?, ?, ?, ?)
			`).run(
				asset.id,
				asset.kind,
				asset.mime,
				asset.name,
				asset.size,
				asset.sha256,
				asset.path,
				asset.createdAt,
				asset.prompt ?? null,
			)
		} catch (err) {
			await deleteAssetFile(asset).catch(() => {})
			throw err
		}
		return asset
	})
}

export function getChatAsset(id: string): ChatAsset | null {
	const row = database().prepare("select * from assets where id = ?").get<AssetRow>(id)
	return row ? assetFromRow(row) : null
}

export type DeleteChatAssetResult = "deleted" | "not_found" | "in_use"

export async function deleteUnlinkedChatAsset(id: string): Promise<DeleteChatAssetResult> {
	const asset = getChatAsset(id)
	if (!asset) return "not_found"
	const result = withTransaction(() => {
		if (database().prepare("select 1 from message_assets where asset_id = ? limit 1").get(id)) {
			return "in_use" as const
		}
		database().prepare("delete from assets where id = ?").run(id)
		return "deleted" as const
	})
	if (result === "deleted") await deleteAssetFile(asset).catch(() => {})
	return result
}

export async function pruneUnlinkedChatAssets(
	olderThanMs = CHAT_UNLINKED_ASSET_TTL_MS,
): Promise<number> {
	const cutoff = Date.now() - Math.max(0, olderThanMs)
	const assets = withTransaction(() => {
		const unused = database().prepare(`
			select a.* from assets a
			left join message_assets ma on ma.asset_id = a.id
			where ma.asset_id is null and a.created_at <= ?
		`).all<AssetRow>(cutoff).map(assetFromRow)
		deleteAssetRows(unused)
		return unused
	})
	await deleteAssetFiles(assets)
	return assets.length
}

/**
 * Default grace period before a DB-less file under filesRoot is treated as an
 * orphan. Must comfortably exceed the write→insert window in createChatAsset so
 * a concurrent upload in flight is never reclaimed.
 */
export const ORPHAN_ASSET_FILE_MIN_AGE_MS = 60 * 60_000

/**
 * Reconcile the asset directory against the `assets` table and delete files that
 * have no DB row and are older than `minAgeMs`.
 *
 * Covers the leaks pruneUnlinkedChatAssets cannot see, because it only inspects
 * rows that exist:
 *  - createChatAsset crashing between `Deno.writeFile` and the metadata insert;
 *  - delete paths where the row is already committed away and the subsequent
 *    `Deno.remove` fails (the error is intentionally swallowed there).
 *
 * The age gate is what makes this safe to run concurrently with uploads.
 */
export async function reconcileOrphanAssetFiles(
	minAgeMs = ORPHAN_ASSET_FILE_MIN_AGE_MS,
): Promise<number> {
	if (!filesRoot) return 0
	const known = new Set(
		database().prepare("select path from assets").all<{ path: string }>().map((row) => row.path),
	)
	const cutoff = Date.now() - Math.max(0, minAgeMs)
	let removed = 0
	for (const rel of await listAssetFiles(filesRoot)) {
		if (known.has(rel)) continue
		const full = `${filesRoot}/${rel}`
		try {
			const info = await Deno.stat(full)
			// mtime is the signal that matters: it advances while bytes are still
			// being written, which is exactly the in-flight upload we must not
			// reclaim. Fall back to birthtime only when mtime is unavailable.
			const stamp = info.mtime?.getTime() ?? info.birthtime?.getTime()
			// Unknown timestamps are treated as too recent, never as ancient.
			if (stamp === undefined || stamp > cutoff) continue
			await Deno.remove(full)
			removed++
		} catch {
			// Vanished or unreadable: nothing to reclaim.
		}
	}
	await removeEmptyAssetDirs(filesRoot)
	return removed
}

/** Relative paths of every regular file under `root`, using `/` separators. */
async function listAssetFiles(root: string, prefix = ""): Promise<string[]> {
	const found: string[] = []
	let entries: AsyncIterable<Deno.DirEntry>
	try {
		entries = Deno.readDir(root)
	} catch {
		return found
	}
	for await (const entry of entries) {
		const rel = prefix ? `${prefix}/${entry.name}` : entry.name
		if (entry.isDirectory) found.push(...await listAssetFiles(`${root}/${entry.name}`, rel))
		else if (entry.isFile) found.push(rel)
	}
	return found
}

/** Best-effort removal of directories left empty by reclaimed orphans. */
async function removeEmptyAssetDirs(root: string, depth = 0): Promise<boolean> {
	let empty = true
	try {
		for await (const entry of Deno.readDir(root)) {
			if (entry.isDirectory) {
				const gone = await removeEmptyAssetDirs(`${root}/${entry.name}`, depth + 1)
				if (!gone) empty = false
			} else empty = false
		}
	} catch {
		return false
	}
	if (!empty || depth === 0) return false
	try {
		await Deno.remove(root)
		return true
	} catch {
		return false
	}
}

export async function readChatAsset(
	id: string,
): Promise<{ asset: ChatAsset; bytes: Uint8Array } | null> {
	const asset = getChatAsset(id)
	if (!asset) return null
	const bytes = await Deno.readFile(`${filesRoot}/${asset.path}`)
	return { asset, bytes }
}

async function deleteAssetFile(asset: ChatAsset): Promise<void> {
	await Deno.remove(`${filesRoot}/${asset.path}`)
}

/**
 * Encode one stored image for an OpenAI Chat Completions `image_url` part.
 *
 * The data URL is created only while assembling the upstream Chat request. It
 * is never stored in conversation JSON; Responses routes upload the original
 * bytes instead and therefore do not call this helper.
 */
export async function assetDataUrl(assetId: string): Promise<string> {
	const data = await readChatAsset(assetId)
	if (!data) throw new Error(`asset not found: ${assetId}`)
	return `data:${data.asset.mime};base64,${bytesToBase64(data.bytes)}`
}

function bytesToBase64(bytes: Uint8Array): string {
	let binary = ""
	const chunkSize = 0x8000
	for (let i = 0; i < bytes.length; i += chunkSize) {
		const chunk = bytes.subarray(i, i + chunkSize)
		binary += String.fromCharCode(...chunk)
	}
	return btoa(binary)
}

export function createChatRun(
	conversationId: string | undefined,
	model: string | undefined,
): string {
	return withTransaction(() => {
		if (conversationId && hasActiveChatRun(conversationId)) {
			throw new ChatRunConflictError(conversationId)
		}
		const id = newId("run")
		database().prepare(`
			insert into runs (id, conversation_id, status, model, started_at) values (?, ?, 'running', ?, ?)
		`).run(id, conversationId, model, Date.now())
		return id
	})
}

export function startChatTurn(input: {
	conversationId: string
	runModel: string
	userContent: ChatContentPart[]
	userModel: string
	assistantModel: string
	assistantMetadata?: Record<string, unknown>
	/**
	 * Replace this user message rather than appending after it. The new turn is
	 * inserted as its sibling, so the original stays on disk as another variant and
	 * the `< 1/3 >` control can page back to it.
	 */
	editMessageId?: string
}): { runId: string; user: ChatMessage; assistant: ChatMessage } {
	return withTransaction(() => {
		let parentId: string | null | undefined
		if (input.editMessageId !== undefined) {
			const edited = getChatMessage(input.editMessageId)
			if (!edited || edited.conversationId !== input.conversationId) {
				throw new Error("message to edit not found")
			}
			if (edited.role !== "user") throw new Error("only a user message can be edited into a turn")
			// Explicitly the edited message's own parent, including `null` for the
			// first message of the conversation, which branches at the root.
			parentId = edited.parentId ?? null
		}
		const leafId = activeLeafId(input.conversationId)
		const leaf = leafId ? getChatMessage(leafId) : null
		// Only an append has to respect a pending question: an edit branches away
		// from the turn that asked it, so nothing is left waiting for an answer.
		if (
			parentId === undefined && leaf &&
			leaf.content.some((part) => part.type === "ask_user" && part.status === "pending")
		) {
			throw new Error("answer the pending question before sending another message")
		}
		const runId = createChatRun(input.conversationId, input.runModel)
		const user = addChatMessage({
			conversationId: input.conversationId,
			role: "user",
			content: input.userContent,
			model: input.userModel,
			...(parentId === undefined ? {} : { parentId }),
		})
		const assistant = addChatMessage({
			conversationId: input.conversationId,
			role: "assistant",
			content: [],
			status: "streaming",
			model: input.assistantModel,
			metadata: input.assistantMetadata,
		})
		return { runId, user, assistant }
	})
}

/**
 * Begin another answer to a turn that has already been answered.
 *
 * The replaced assistant message is not touched: a new empty `streaming` sibling
 * is inserted beside it and made active, so the reader can page back to the
 * previous answer while this one is still being written. No user message is
 * created — the question is the one already on the path, which is why this
 * returns the existing parent as `user`.
 */
export function startChatRegenerateTurn(input: {
	conversationId: string
	runModel: string
	messageId: string
	assistantModel: string
	assistantMetadata?: Record<string, unknown>
}): { runId: string; user: ChatMessage | null; assistant: ChatMessage } {
	return withTransaction(() => {
		const target = getChatMessage(input.messageId)
		if (!target || target.conversationId !== input.conversationId) {
			throw new Error("message to regenerate not found")
		}
		if (target.role !== "assistant") throw new Error("only an assistant message can be regenerated")
		const parentId = target.parentId ?? null
		const runId = createChatRun(input.conversationId, input.runModel)
		const assistant = addChatMessage({
			conversationId: input.conversationId,
			role: "assistant",
			content: [],
			status: "streaming",
			model: input.assistantModel,
			metadata: input.assistantMetadata,
			parentId,
		})
		return { runId, user: parentId ? getChatMessage(parentId) : null, assistant }
	})
}

/**
 * Re-open the active failed assistant row in place. Unlike regenerate this does
 * not create a sibling: the already-visible prefix is the content being resumed.
 */
export function startChatContinueTurn(input: {
	conversationId: string
	runModel: string
	messageId: string
	assistantModel: string
	assistantMetadata?: Record<string, unknown>
}): { runId: string; user: null; assistant: ChatMessage; resumeContent: ChatContentPart[] } {
	return withTransaction(() => {
		const target = getChatMessage(input.messageId)
		if (!target || target.conversationId !== input.conversationId) {
			throw new Error("message to continue not found")
		}
		if (target.role !== "assistant" || target.status !== "error") {
			throw new Error("only a failed assistant message can be continued")
		}
		if (activeLeafId(input.conversationId) !== target.id) {
			throw new Error("only the latest reply can be continued")
		}
		const terminal = target.content.at(-1)
		if (
			terminal?.type !== "error" ||
			(terminal.code !== "rate_limit" && terminal.code !== "unavailable" &&
				!isRateLimitErrorMessage(terminal.message) && !isTransientErrorMessage(terminal.message))
		) {
			throw new Error("only a transient failed reply can be continued")
		}
		const resumeContent = target.content.slice(0, -1)
		const runId = createChatRun(input.conversationId, input.runModel)
		const assistant = updateChatMessage(target.id, {
			status: "streaming",
			content: resumeContent,
			model: input.assistantModel,
			metadata: { ...(target.metadata ?? {}), ...(input.assistantMetadata ?? {}) },
		})
		if (!assistant) throw new Error("message to continue not found")
		return { runId, user: null, assistant, resumeContent }
	})
}

export function startChatAskResponseTurn(input: {
	conversationId: string
	runModel: string
	requestId: string
	answers: ChatAskUserAnswer[]
	userModel: string
	assistantModel: string
	assistantMetadata?: Record<string, unknown>
}): { runId: string; prompt: ChatMessage; user: ChatMessage; assistant: ChatMessage } {
	return withTransaction(() => {
		if (hasActiveChatRun(input.conversationId)) {
			throw new ChatRunConflictError(input.conversationId)
		}
		// The tail of the active path, not the newest rows in the conversation: a
		// regenerated or edited turn leaves newer messages sitting on other branches,
		// and answering a question must look at the branch the reader is on.
		const path = activePathIds(
			input.conversationId,
			database().prepare("select active_root_id from conversations where id = ?")
				.get<{ active_root_id?: string | null }>(input.conversationId)?.active_root_id ?? null,
		)
		const pendingMessage = path.slice(-2).map((id) => getChatMessage(id)).filter((
			message,
		): message is ChatMessage => message !== null).find((message) =>
			message.role === "assistant" && message.status === "complete" &&
			message.content.some((part) =>
				part.type === "ask_user" && part.requestId === input.requestId &&
				part.status === "pending"
			)
		)
		if (!pendingMessage) throw new Error("ask-user request is missing, stale, or already answered")
		const pendingPart = pendingMessage.content.find((part) =>
			part.type === "ask_user" && part.requestId === input.requestId && part.status === "pending"
		)
		if (!pendingPart || pendingPart.type !== "ask_user") {
			throw new Error("ask-user request is missing, stale, or already answered")
		}
		const expected = pendingPart.questions.map((question) => question.id)
		const received = input.answers.map((answer) => answer.questionId)
		if (
			received.length !== expected.length || new Set(received).size !== received.length ||
			expected.some((id) => !received.includes(id)) ||
			input.answers.some((answer) =>
				!answer.value.trim() || answer.value.length > MAX_ASK_USER_ANSWER_CHARS
			)
		) {
			throw new Error("ask-user answers do not match the pending questions")
		}
		const orderedAnswers = expected.map((questionId) => ({
			questionId,
			value: input.answers.find((answer) => answer.questionId === questionId)!.value.trim(),
		}))
		const content = pendingMessage.content.map((part) =>
			part.type === "ask_user" && part.requestId === input.requestId && part.status === "pending"
				? { ...part, status: "answered" as const, answers: orderedAnswers }
				: part
		)
		const prompt = updateChatMessage(pendingMessage.id, { content })
		if (!prompt) throw new Error("ask-user prompt disappeared")
		const runId = createChatRun(input.conversationId, input.runModel)
		const answerText = pendingPart.questions.map((question) => {
			const answer = orderedAnswers.find((item) => item.questionId === question.id)!.value
			return `${question.header}：${answer}`
		}).join("\n")
		const user = addChatMessage({
			conversationId: input.conversationId,
			role: "user",
			content: [{ type: "text", text: answerText }],
			model: input.userModel,
			metadata: { askUserResponse: { requestId: input.requestId } },
		})
		const assistant = addChatMessage({
			conversationId: input.conversationId,
			role: "assistant",
			content: [],
			status: "streaming",
			model: input.assistantModel,
			metadata: input.assistantMetadata,
		})
		return { runId, prompt, user, assistant }
	})
}

export function hasActiveChatRun(conversationId: string): boolean {
	return Boolean(
		database().prepare(`
		select 1 from runs where conversation_id = ? and status = 'running' limit 1
	`).get(conversationId),
	)
}

function assertNoActiveChatRun(conversationId: string): void {
	if (hasActiveChatRun(conversationId)) throw new ChatRunConflictError(conversationId)
}

export function finishChatRun(id: string, status: "complete" | "error", error?: string): void {
	database().prepare(`
		update runs set status = ?, finished_at = ?, error = ? where id = ?
	`).run(status, Date.now(), error, id)
}

export function recordChatEvent(runId: string, type: string, payload: unknown): void {
	database().prepare(`
		insert into events (id, run_id, type, payload_json, created_at) values (?, ?, ?, ?, ?)
	`).run(newId("evt"), runId, type, JSON.stringify(payload), Date.now())
}

/**
 * How long a finished run and its events are kept.
 *
 * Runs and events are diagnostics: the durable conversation lives in
 * `messages`, while every event payload is a full copy of a message. Without an
 * expiry the pair roughly doubles the on-disk size of all chat history and only
 * ever grows, so this window is deliberately much shorter than stats retention.
 */
export const CHAT_RUN_RETENTION_MS = 14 * 24 * 60 * 60_000

/** Runs removed per sweep, so one pass holds the write lock only briefly. */
export const CHAT_RUN_PRUNE_MAX_DELETES = 500

export interface PruneChatRunsOptions {
	/** Keep runs that finished within this window (default CHAT_RUN_RETENTION_MS). */
	olderThanMs?: number
	/** Maximum runs removed by this call; call again while `done` is false. */
	maxDeletes?: number
}

export interface PruneChatRunsResult {
	deletedRuns: number
	deletedEvents: number
	/** True when no expired run remained within the budget. */
	done: boolean
}

/**
 * Reclaim finished runs older than the retention window, along with their events.
 *
 * Runs whose status is still `running` are never selected, and neither are their
 * events: deleting either would tear the history out from under a generation
 * that is streaming right now. A run with no `finished_at` (interrupted before
 * it could be closed out) is aged by `started_at` instead, so a row that never
 * got a finish timestamp still expires rather than living forever.
 *
 * Bounded by `maxDeletes` per call so a large backlog cannot monopolize the
 * write lock; the caller loops while `done` is false.
 */
export function pruneOldChatRuns(options: PruneChatRunsOptions = {}): PruneChatRunsResult {
	const olderThanMs = Math.max(0, options.olderThanMs ?? CHAT_RUN_RETENTION_MS)
	const budget = Math.max(1, Math.floor(options.maxDeletes ?? CHAT_RUN_PRUNE_MAX_DELETES))
	const cutoff = Date.now() - olderThanMs
	return withTransaction(() => {
		const expired = database().prepare(`
			select id from runs
			where status <> 'running' and coalesce(finished_at, started_at) <= ?
			order by coalesce(finished_at, started_at) asc
			limit ?
		`).all<{ id: string }>(cutoff, budget).map((row) => row.id)
		if (expired.length === 0) return { deletedRuns: 0, deletedEvents: 0, done: true }
		const deleteEvents = database().prepare("delete from events where run_id = ?")
		const deleteRun = database().prepare("delete from runs where id = ?")
		let deletedEvents = 0
		let deletedRuns = 0
		for (const id of expired) {
			deletedEvents += Number(deleteEvents.run(id).changes)
			deletedRuns += Number(deleteRun.run(id).changes)
		}
		// A short page means the expired set drained within this budget.
		return { deletedRuns, deletedEvents, done: expired.length < budget }
	})
}

/** Conversations removed per sweep, so one pass holds the write lock only briefly. */
export const CHAT_CONVERSATION_PRUNE_MAX_DELETES = 50

export interface PruneConversationsOptions {
	/**
	 * Delete conversations untouched for longer than this.
	 *
	 * Required, with no default on purpose. Every other reclamation pass in this
	 * file has one because it removes derived data — statistics, run events, orphan
	 * files — which the operator never authored and can always be recomputed or
	 * lived without. A conversation is the product itself. Choosing a number here
	 * would mean silently deleting someone's history on an upgrade they did not ask
	 * for, so the caller has to say it out loud.
	 */
	olderThanMs: number
	/** Maximum conversations removed by this call; call again while `done` is false. */
	maxDeletes?: number
}

export interface PruneConversationsResult {
	deletedConversations: number
	deletedAssets: number
	/** True when no expired conversation remained within the budget. */
	done: boolean
}

/**
 * Reclaim conversations untouched for longer than the retention window, with
 * their messages, run history, and any assets left unreferenced.
 *
 * This is the pass that keeps chat history from growing without limit. Without
 * it, deletion was only ever manual: the tables grew until the 2 GiB stored-asset
 * ceiling threw `ChatStoreFullError`, and because KV shares the volume, a full
 * disk stopped proxy routing entirely — a chat feature taking down the gateway's
 * actual job.
 *
 * Aged by `updated_at`, which every append and edit touches, so an old thread
 * someone still returns to keeps resetting its own clock. A conversation created
 * and never used again expires from its creation time, since `updated_at` starts
 * equal to `created_at`.
 *
 * A conversation with a `running` run is excluded by the query rather than
 * skipped after selection, matching `deleteChatConversation`'s refusal to tear
 * history out from under a live generation. Excluding it in SQL matters for
 * progress as well as safety: skipping after selection let one streaming
 * conversation occupy the page every round, so a sweep spent its whole budget
 * re-selecting the same row and deleting nothing. It becomes eligible on a later
 * sweep once the run finishes.
 *
 * Assets are deleted only when no surviving message still references them, which
 * is what makes a forked conversation safe: a fork shares its parent's asset rows,
 * so reclaiming one side must not blank images in the other. Files are removed
 * after the transaction commits, and a failed unlink is left for
 * `reconcileOrphanAssetFiles` rather than rolling back a completed deletion.
 */
export async function pruneOldChatConversations(
	options: PruneConversationsOptions,
): Promise<PruneConversationsResult> {
	const olderThanMs = Math.max(0, options.olderThanMs)
	const budget = Math.max(
		1,
		Math.floor(options.maxDeletes ?? CHAT_CONVERSATION_PRUNE_MAX_DELETES),
	)
	const cutoff = Date.now() - olderThanMs
	const unusedAssets = withTransaction(() => {
		// Active runs are excluded in the query rather than skipped after selection.
		// Filtering afterwards let one streaming conversation occupy the page on every
		// round — the same row selected, skipped, and reported as "not drained" — so a
		// sweep burned its whole round budget without deleting anything. Excluding it
		// here means the budget is always spent on rows that can actually go.
		const expired = database().prepare(`
			select c.id from conversations c
			where c.updated_at <= ?
				and not exists (
					select 1 from runs r where r.conversation_id = c.id and r.status = 'running'
				)
			order by c.updated_at asc
			limit ?
		`).all<{ id: string }>(cutoff, budget).map((row) => row.id)
		if (expired.length === 0) return { assets: [] as ChatAsset[], deleted: 0, scanned: 0 }
		const assets: ChatAsset[] = []
		for (const id of expired) {
			const linked = database().prepare(`
				select distinct a.* from assets a
				join message_assets ma on ma.asset_id = a.id
				join messages m on m.id = ma.message_id
				where m.conversation_id = ?
			`).all<AssetRow>(id).map(assetFromRow)
			deleteRunHistoryForConversation(id)
			// Messages and message_assets go with the conversation row through the
			// schema cascade, which is what leaves the asset rows below unreferenced.
			database().prepare("delete from conversations where id = ?").run(id)
			assets.push(...linked)
		}
		const unused = filterUnusedAssets(assets)
		deleteAssetRows(unused)
		return { assets: unused, deleted: expired.length, scanned: expired.length }
	})
	await deleteAssetFiles(unusedAssets.assets)
	return {
		deletedConversations: unusedAssets.deleted,
		deletedAssets: unusedAssets.assets.length,
		// A short page means the eligible set drained within this budget.
		done: unusedAssets.scanned < budget,
	}
}
