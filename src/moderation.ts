import { readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import type { OpenClawConfig } from "openclaw/plugin-sdk/core"
import { writeJsonAtomic } from "./atomic-write.js"
import {
	chatIdsMatch,
	getGroupConfig,
	isGroupChatAllowed,
	isGroupSenderAllowed,
	normalizeChatId,
	normalizeIdentifier,
	type PluginConfig,
} from "./config.js"
import { resolveYukiStatePaths } from "./state.js"
import { parseTelegramTarget } from "./targets.js"

export const TELEGRAM_USERBOT_CHANNEL_ID = "telegram-userbot"
export const MODERATION_WARN_THRESHOLD = 3
export const MODERATION_WARN_TTL_MS = 7 * 24 * 60 * 60 * 1000
export const MODERATION_MAX_WARN_RECORDS = 5000
export const MODERATION_RESTRICT_HOURS = 7 * 24
export const MODERATION_RESTRICT_MS = MODERATION_RESTRICT_HOURS * 60 * 60 * 1000
export const MODERATION_MAX_HISTORY_EVENTS = 2000
export const MODERATION_MAX_DELETE_IDS = 10

export const MODERATION_ALLOWED_ACTIONS = [
	"warn",
	"ban-user",
	"kick-user",
	"delete-message",
	"get-my-role",
	"get-admin-log",
] as const

export type ModerationAction = (typeof MODERATION_ALLOWED_ACTIONS)[number]
const ALLOWED_ACTION_SET = new Set<string>(MODERATION_ALLOWED_ACTIONS)
const CONFIRM_ACTION_SET = new Set<string>(["ban-user", "kick-user", "delete-message"])

export interface ModerationScope {
	chatId: string
	senderId: string
}

export interface ModerationWarnRecord {
	chatId: string
	userId: string
	warns: string[]
	count: number
	firstWarnedAt: string
	lastWarnedAt: string
	expiresAt: string
	mutedUntil?: string
}

export type ModerationHistoryAction =
	"warn" | "unwarn" | "mute" | "unmute" | "ban" | "unban" | "delete"

export interface ModerationHistoryEvent {
	at: string
	chatId: string
	actorId: string
	targetId: string
	action: ModerationHistoryAction
	durationSec?: number
	reason?: string
}

export interface ModerationStore {
	version: 1
	updatedAt: string
	records: Record<string, ModerationWarnRecord>
	history: ModerationHistoryEvent[]
}

export interface ModerationPaths {
	workspaceDir: string
	moderationDir: string
	statePath: string
	/** Backwards-compatible alias for statePath. */
	warnsPath: string
}

export interface TemporaryRestrictRights {
	sendMessages: boolean
	sendMedia: boolean
	sendStickers: boolean
	sendGifs: boolean
	sendGames: boolean
	sendInline: boolean
	sendPolls: boolean
	embedLinks: boolean
}

export interface TemporaryRestrictSpec {
	untilDate: number
	rights: TemporaryRestrictRights
}

export type ModerationToolContextLike = {
	agentId?: string
	sessionKey?: string
	requesterSenderId?: string
	senderIsOwner?: boolean
	messageChannel?: string
	channelId?: string
	deliveryContext?: {
		channel?: string
		to?: string
	} | null
	nativeChannelId?: string
}

export type ScopedModerationCall =
	| { kind: "warn"; chatId: string; userId: string }
	| {
			kind: "mcp"
			action: ModerationAction
			mcpAction: string
			args: Record<string, unknown>
			confirm: boolean
	  }

export type ProtectedTargetReason = "self" | "owner" | "admin"

const CHAT_ARG_KEYS = ["chatId", "chat_id", "chat", "to", "channelId", "peer", "target"] as const
const USER_ARG_KEYS = ["userId", "user_id", "user", "targetUserId", "target_user_id"] as const
const MESSAGE_ID_KEYS = ["messageIds", "message_ids"] as const
const SINGULAR_MESSAGE_ID_KEYS = ["messageId", "message_id", "id"] as const
const HISTORY_ACTIONS = new Set<string>([
	"warn",
	"unwarn",
	"mute",
	"unmute",
	"ban",
	"unban",
	"delete",
])

function asRecord(value: unknown): Record<string, unknown> | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
	return value as Record<string, unknown>
}

function isMissingFileError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		(error as { code?: unknown }).code === "ENOENT"
	)
}

function normalizeTimestamp(value: unknown, fallback: string): string {
	if (typeof value !== "string") return fallback
	const trimmed = value.trim()
	if (!trimmed || Number.isNaN(Date.parse(trimmed))) return fallback
	return trimmed
}

function maybeTimestamp(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined
	const trimmed = value.trim()
	if (!trimmed || Number.isNaN(Date.parse(trimmed))) return undefined
	return trimmed
}

function readStringArg(args: Record<string, unknown>, keys: readonly string[]): string | undefined {
	for (const key of keys) {
		const value = args[key]
		if (typeof value === "string" && value.trim()) return value.trim()
		if (typeof value === "number" && Number.isFinite(value)) return String(value)
	}
	return undefined
}

export function moderationRecordKey(chatId: string, userId: string): string {
	return `${normalizeChatId(chatId)}:${normalizeIdentifier(userId)}`
}

export function isGroupModerationEnabled(config: PluginConfig, chatId: string): boolean {
	return getGroupConfig(config, chatId).moderation !== false
}

function boundModerationRecords(
	records: Record<string, ModerationWarnRecord>,
): Record<string, ModerationWarnRecord> {
	const entries = Object.entries(records)
	if (entries.length <= MODERATION_MAX_WARN_RECORDS) return records
	entries.sort(
		(left, right) => Date.parse(right[1].lastWarnedAt) - Date.parse(left[1].lastWarnedAt),
	)
	return Object.fromEntries(entries.slice(0, MODERATION_MAX_WARN_RECORDS))
}

function deriveWarnRecord(
	chatId: string,
	userId: string,
	warns: string[],
	mutedUntil: string | undefined,
	ttlMs: number,
): ModerationWarnRecord | undefined {
	if (warns.length === 0) return undefined
	const sorted = [...warns].sort((left, right) => Date.parse(left) - Date.parse(right))
	const firstWarnedAt = sorted[0]
	const lastWarnedAt = sorted[sorted.length - 1]
	if (!firstWarnedAt || !lastWarnedAt) return undefined
	const record: ModerationWarnRecord = {
		chatId,
		userId,
		warns: sorted,
		count: sorted.length,
		firstWarnedAt,
		lastWarnedAt,
		expiresAt: new Date(Date.parse(lastWarnedAt) + ttlMs).toISOString(),
	}
	if (mutedUntil) record.mutedUntil = mutedUntil
	return record
}

function normalizeWarnRecord(
	item: Record<string, unknown>,
	nowMs: number,
	ttlMs: number,
): ModerationWarnRecord | undefined {
	const chatId = typeof item.chatId === "string" ? normalizeChatId(item.chatId) : ""
	const rawUserId =
		typeof item.userId === "string" || typeof item.userId === "number"
			? normalizeIdentifier(String(item.userId))
			: ""
	if (!chatId || !rawUserId) return undefined
	const cutoff = nowMs - ttlMs
	const warns: string[] = []
	if (Array.isArray(item.warns)) {
		for (const value of item.warns) {
			const timestamp = maybeTimestamp(value)
			if (!timestamp) continue
			if (Date.parse(timestamp) > cutoff) warns.push(timestamp)
		}
	} else {
		// Salvage legacy count/lastWarnedAt records.
		const lastWarnedAt = maybeTimestamp(item.lastWarnedAt)
		const rawCount =
			typeof item.count === "number" && Number.isFinite(item.count) ? Math.floor(item.count) : 0
		if (lastWarnedAt && Date.parse(lastWarnedAt) > cutoff) {
			const count = Math.min(Math.max(1, rawCount), 100)
			for (let index = 0; index < count; index += 1) warns.push(lastWarnedAt)
		}
	}
	if (warns.length === 0) return undefined
	const rawMutedUntil = maybeTimestamp(item.mutedUntil)
	const mutedUntil = rawMutedUntil && Date.parse(rawMutedUntil) > nowMs ? rawMutedUntil : undefined
	return deriveWarnRecord(chatId, rawUserId, warns, mutedUntil, ttlMs)
}

function normalizeHistory(value: unknown, now: Date): ModerationHistoryEvent[] {
	if (!Array.isArray(value)) return []
	const events: ModerationHistoryEvent[] = []
	for (const entry of value) {
		const item = asRecord(entry)
		if (!item) continue
		const at = maybeTimestamp(item.at)
		const action = typeof item.action === "string" ? item.action.trim() : ""
		if (!at || !HISTORY_ACTIONS.has(action)) continue
		const rawChat =
			typeof item.chatId === "string" || typeof item.chatId === "number"
				? normalizeChatId(String(item.chatId))
				: ""
		const rawTarget =
			typeof item.targetId === "string" || typeof item.targetId === "number"
				? normalizeIdentifier(String(item.targetId))
				: ""
		if (!rawChat || !rawTarget) continue
		const actorId =
			typeof item.actorId === "string" || typeof item.actorId === "number"
				? String(item.actorId).trim().slice(0, 64) || "yuki"
				: "yuki"
		const event: ModerationHistoryEvent = {
			at,
			chatId: rawChat,
			actorId,
			targetId: rawTarget,
			action: action as ModerationHistoryAction,
		}
		if (
			typeof item.durationSec === "number" &&
			Number.isFinite(item.durationSec) &&
			item.durationSec > 0
		) {
			event.durationSec = Math.floor(item.durationSec)
		}
		if (typeof item.reason === "string" && item.reason.trim()) {
			event.reason = item.reason.trim().slice(0, 300)
		}
		events.push(event)
	}
	void now
	return events.slice(-MODERATION_MAX_HISTORY_EVENTS)
}

export function createEmptyModerationStore(now: Date = new Date()): ModerationStore {
	return {
		version: 1,
		updatedAt: now.toISOString(),
		records: {},
		history: [],
	}
}

export function normalizeModerationStore(
	raw: unknown,
	now: Date = new Date(),
	ttlMs: number = MODERATION_WARN_TTL_MS,
): ModerationStore {
	const record = asRecord(raw)
	if (!record) return createEmptyModerationStore(now)
	if (record.version !== undefined && record.version !== 1) {
		return createEmptyModerationStore(now)
	}

	const fallbackTimestamp = now.toISOString()
	const nowMs = now.getTime()
	const records: Record<string, ModerationWarnRecord> = {}
	const rawRecords = asRecord(record.records)
	if (rawRecords) {
		for (const entry of Object.values(rawRecords)) {
			const item = asRecord(entry)
			if (!item) continue
			const normalized = normalizeWarnRecord(item, nowMs, ttlMs)
			if (!normalized) continue
			records[moderationRecordKey(normalized.chatId, normalized.userId)] = normalized
		}
	}

	return {
		version: 1,
		updatedAt: normalizeTimestamp(record.updatedAt, fallbackTimestamp),
		records: boundModerationRecords(records),
		history: normalizeHistory(record.history, now),
	}
}

export function pruneExpiredWarns(
	store: ModerationStore,
	now: Date = new Date(),
	ttlMs: number = MODERATION_WARN_TTL_MS,
): ModerationStore {
	const nowMs = now.getTime()
	const cutoff = nowMs - ttlMs
	const records: Record<string, ModerationWarnRecord> = {}
	for (const [key, record] of Object.entries(store.records)) {
		const activeWarns = record.warns.filter((timestamp) => Date.parse(timestamp) > cutoff)
		const mutedUntil =
			record.mutedUntil && Date.parse(record.mutedUntil) > nowMs ? record.mutedUntil : undefined
		const derived = deriveWarnRecord(record.chatId, record.userId, activeWarns, mutedUntil, ttlMs)
		if (derived) records[key] = derived
	}
	return {
		version: 1,
		updatedAt: store.updatedAt,
		records: boundModerationRecords(records),
		history: store.history,
	}
}

export async function loadModerationStore(
	path: string,
	now: Date = new Date(),
	onError?: (error: unknown) => void,
): Promise<ModerationStore> {
	let contents: string
	try {
		contents = await readFile(path, "utf8")
	} catch (error) {
		if (!isMissingFileError(error)) {
			try {
				onError?.(error)
			} catch {}
		}
		return createEmptyModerationStore(now)
	}
	try {
		return normalizeModerationStore(JSON.parse(contents), now)
	} catch (error) {
		try {
			onError?.(error)
		} catch {}
		return createEmptyModerationStore(now)
	}
}

export async function saveModerationStore(path: string, store: ModerationStore): Promise<void> {
	await writeJsonAtomic(path, store, { spaces: 2, trailingNewline: true })
}

const moderationStoreQueues = new Map<string, Promise<void>>()

async function withModerationStoreLock<T>(path: string, run: () => Promise<T>): Promise<T> {
	const previous = moderationStoreQueues.get(path) ?? Promise.resolve()
	let release!: () => void
	const gate = new Promise<void>((resolve) => {
		release = resolve
	})
	const next = previous.then(() => gate)
	moderationStoreQueues.set(path, next)
	await previous
	try {
		return await run()
	} finally {
		release()
		if (moderationStoreQueues.get(path) === next) {
			moderationStoreQueues.delete(path)
		}
	}
}

export async function updateModerationStore<T>(
	path: string,
	now: Date,
	mutate: (store: ModerationStore) => { store: ModerationStore; result: T },
): Promise<T> {
	return await withModerationStoreLock(path, async () => {
		let loadError: unknown
		const current = await loadModerationStore(path, now, (error) => {
			loadError = error
		})
		if (loadError !== undefined) {
			const info = await stat(path).catch(() => undefined)
			if (info && info.size > 0) {
				throw new Error(`Refusing to overwrite unreadable moderation store: ${path}`, {
					cause: loadError,
				})
			}
		}
		const outcome = mutate(current)
		const finalized = normalizeModerationStore(
			{ ...outcome.store, updatedAt: now.toISOString() },
			now,
		)
		await saveModerationStore(path, finalized)
		return outcome.result
	})
}

export function resolveModerationPaths(cfg: OpenClawConfig): ModerationPaths {
	const workspaceDir = resolveYukiStatePaths(cfg).workspaceDir
	const moderationDir = join(workspaceDir, ".yuki", "moderation")
	const statePath = join(moderationDir, "moderation.json")
	return {
		workspaceDir,
		moderationDir,
		statePath,
		warnsPath: statePath,
	}
}

export function recordWarn(
	store: ModerationStore,
	params: {
		chatId: string
		userId: string
		now: Date
		ttlMs?: number
		threshold?: number
	},
): {
	store: ModerationStore
	record: ModerationWarnRecord
	count: number
	threshold: number
	shouldEscalate: boolean
} {
	const chatId = normalizeChatId(params.chatId)
	const userId = normalizeIdentifier(params.userId)
	const ttlMs = params.ttlMs ?? MODERATION_WARN_TTL_MS
	const threshold = params.threshold ?? MODERATION_WARN_THRESHOLD
	const nowMs = params.now.getTime()
	const nowIso = params.now.toISOString()
	const pruned = pruneExpiredWarns(store, params.now, ttlMs)
	const key = moderationRecordKey(chatId, userId)
	const existing = pruned.records[key]
	const activeMutedUntil =
		existing?.mutedUntil && Date.parse(existing.mutedUntil) > nowMs
			? existing.mutedUntil
			: undefined
	const warns = [...(existing?.warns ?? []), nowIso]
	const record = deriveWarnRecord(chatId, userId, warns, activeMutedUntil, ttlMs)
	if (!record) {
		throw new Error("[telegram-userbot] Failed to derive moderation warn record")
	}
	const shouldEscalate = record.count >= threshold && !record.mutedUntil
	const nextStore: ModerationStore = {
		version: 1,
		updatedAt: nowIso,
		records: boundModerationRecords({ ...pruned.records, [key]: record }),
		history: store.history,
	}
	return { store: nextStore, record, count: record.count, threshold, shouldEscalate }
}

export function markWarnMuted(
	store: ModerationStore,
	params: { chatId: string; userId: string; mutedUntil: string; now: Date },
): ModerationStore {
	const key = moderationRecordKey(params.chatId, params.userId)
	const existing = store.records[key]
	if (!existing) return store
	const nextRecord: ModerationWarnRecord = { ...existing, mutedUntil: params.mutedUntil }
	return {
		version: 1,
		updatedAt: params.now.toISOString(),
		records: boundModerationRecords({ ...store.records, [key]: nextRecord }),
		history: store.history,
	}
}

export function clearWarn(
	store: ModerationStore,
	params: { chatId: string; userId: string; now: Date },
): { store: ModerationStore; removedCount: number } {
	const key = moderationRecordKey(params.chatId, params.userId)
	const existing = store.records[key]
	if (!existing) {
		return { store, removedCount: 0 }
	}
	const records = { ...store.records }
	delete records[key]
	return {
		store: { version: 1, updatedAt: params.now.toISOString(), records, history: store.history },
		removedCount: existing.count,
	}
}

export function removeLatestWarn(
	store: ModerationStore,
	params: { chatId: string; userId: string; now: Date },
): { store: ModerationStore; removed: boolean; remaining: number } {
	const key = moderationRecordKey(params.chatId, params.userId)
	const existing = store.records[key]
	if (!existing || existing.warns.length === 0) {
		return { store, removed: false, remaining: existing?.count ?? 0 }
	}
	const remainingWarns = existing.warns.slice(0, -1)
	const records = { ...store.records }
	const derived = deriveWarnRecord(
		existing.chatId,
		existing.userId,
		remainingWarns,
		existing.mutedUntil,
		MODERATION_WARN_TTL_MS,
	)
	if (derived) records[key] = derived
	else delete records[key]
	return {
		store: {
			version: 1,
			updatedAt: params.now.toISOString(),
			records: boundModerationRecords(records),
			history: store.history,
		},
		removed: true,
		remaining: remainingWarns.length,
	}
}

export function appendModerationHistory(
	store: ModerationStore,
	event: Omit<ModerationHistoryEvent, "at"> & { at?: string },
	now: Date = new Date(),
): ModerationStore {
	const nextEvent: ModerationHistoryEvent = {
		at: event.at ?? now.toISOString(),
		chatId: normalizeChatId(event.chatId),
		actorId: event.actorId || "yuki",
		targetId: normalizeIdentifier(event.targetId),
		action: event.action,
	}
	if (event.durationSec && event.durationSec > 0) {
		nextEvent.durationSec = Math.floor(event.durationSec)
	}
	if (event.reason?.trim()) {
		nextEvent.reason = event.reason.trim().slice(0, 300)
	}
	return {
		...store,
		version: 1,
		updatedAt: now.toISOString(),
		history: [...store.history, nextEvent].slice(-MODERATION_MAX_HISTORY_EVENTS),
	}
}

export function buildTemporaryRestrictSpecSeconds(
	nowMs: number,
	durationSec: number,
): TemporaryRestrictSpec {
	const safeSeconds = Number.isFinite(durationSec) && durationSec > 0 ? Math.floor(durationSec) : 0
	const untilDate = safeSeconds > 0 ? Math.floor(nowMs / 1000) + safeSeconds : 0
	return {
		untilDate,
		// Read-only view is intentionally kept: viewMessages is never set.
		rights: {
			sendMessages: true,
			sendMedia: true,
			sendStickers: true,
			sendGifs: true,
			sendGames: true,
			sendInline: true,
			sendPolls: true,
			embedLinks: true,
		},
	}
}

export function buildTemporaryRestrictSpec(
	nowMs: number,
	hours: number = MODERATION_RESTRICT_HOURS,
): TemporaryRestrictSpec {
	const safeHours = Number.isFinite(hours) && hours > 0 ? hours : MODERATION_RESTRICT_HOURS
	return buildTemporaryRestrictSpecSeconds(nowMs, Math.floor(safeHours * 3600))
}

export function isTelegramAdminRole(role: string | undefined | null): boolean {
	return role === "creator" || role === "admin"
}

export function classifyProtectedTarget(params: {
	userId: string
	trustedIds?: readonly string[]
	selfId?: string | null
	isTelegramAdmin?: boolean
}): ProtectedTargetReason | null {
	const userId = normalizeIdentifier(params.userId)
	if (!userId) return null
	const selfId = params.selfId ? normalizeIdentifier(params.selfId) : ""
	if (selfId && userId === selfId) return "self"
	const trusted = new Set<string>(
		(params.trustedIds ?? []).map((id) => normalizeIdentifier(id)).filter((id) => /^\d+$/.test(id)),
	)
	if (trusted.has(userId)) return "owner"
	if (params.isTelegramAdmin === true) return "admin"
	return null
}

export function protectedTargetLabel(reason: ProtectedTargetReason): string {
	switch (reason) {
		case "self":
			return "Yuki/self"
		case "owner":
			return "owner/trusted staff"
		case "admin":
			return "Telegram admin"
	}
}

export function normalizeModerationActionName(action: string): string {
	let key = action.trim().toLowerCase()
	if (key.startsWith("telegram-")) key = key.slice("telegram-".length)
	if (key.startsWith("telegram_")) key = key.slice("telegram_".length)
	key = key.replace(/_/gu, "-")
	if (key === "warn-user") return "warn"
	if (key === "unwarn" || key === "clear-warns") return "clear-warn"
	return key
}

export function isScopedModerationAction(action: string): action is ModerationAction {
	return ALLOWED_ACTION_SET.has(action)
}

export function requiresModerationConfirmation(action: string): boolean {
	return CONFIRM_ACTION_SET.has(action)
}

function assertScopedChat(
	args: Record<string, unknown>,
	scopeChatId: string,
	action: string,
): void {
	const requested = readStringArg(args, CHAT_ARG_KEYS)
	if (requested === undefined) return
	const parsed = parseTelegramTarget(requested)
	if (!parsed || !chatIdsMatch(parsed.chatId, scopeChatId)) {
		throw new Error(
			`[telegram-userbot] ${action} in group moderation mode is locked to the current chat (${scopeChatId}).`,
		)
	}
}

function assertScopedSender(
	args: Record<string, unknown>,
	scopeSenderId: string,
	action: string,
): void {
	const requested = readStringArg(args, USER_ARG_KEYS)
	if (requested === undefined) return
	const normalized = normalizeIdentifier(requested)
	if (normalized !== normalizeIdentifier(scopeSenderId)) {
		throw new Error(
			`[telegram-userbot] ${action} in group moderation mode can only target the triggering sender (${scopeSenderId}).`,
		)
	}
}

function parseScopedMessageIds(args: Record<string, unknown>, scopeChatId: string): number[] {
	assertScopedChat(args, scopeChatId, "delete-message")
	const rawList = readMessageIdList(args)
	const ids: number[] = []
	for (const raw of rawList) {
		const numeric = typeof raw === "number" ? raw : Number(String(raw).trim())
		if (!Number.isSafeInteger(numeric) || numeric <= 0) {
			throw new Error("[telegram-userbot] delete-message needs positive integer message ids.")
		}
		if (!ids.includes(numeric)) ids.push(numeric)
	}
	if (ids.length === 0) {
		throw new Error("[telegram-userbot] delete-message needs messageIds.")
	}
	if (ids.length > MODERATION_MAX_DELETE_IDS) {
		throw new Error(
			`[telegram-userbot] delete-message can delete at most ${MODERATION_MAX_DELETE_IDS} messages per call in group moderation mode.`,
		)
	}
	return ids
}

function readMessageIdList(args: Record<string, unknown>): unknown[] {
	for (const key of MESSAGE_ID_KEYS) {
		const value = args[key]
		if (Array.isArray(value)) return value
		if (value !== undefined && value !== null) return [value]
	}
	const singular = readStringArg(args, SINGULAR_MESSAGE_ID_KEYS)
	if (singular !== undefined) return [singular]
	return []
}

export function buildScopedActionCall(params: {
	action: string
	args?: Record<string, unknown>
	confirm?: boolean
	scope: ModerationScope
}): ScopedModerationCall {
	const actionKey = normalizeModerationActionName(params.action)
	const args = params.args ?? {}
	const chatId = normalizeChatId(params.scope.chatId)
	const senderId = normalizeIdentifier(params.scope.senderId)
	if (!chatId || !senderId) {
		throw new Error("[telegram-userbot] Group moderation scope is missing chat or sender.")
	}
	if (!isScopedModerationAction(actionKey)) {
		throw new Error(
			`[telegram-userbot] Action "${params.action}" is not available in group moderation mode. Allowed actions: ${MODERATION_ALLOWED_ACTIONS.join(", ")}.`,
		)
	}
	if (requiresModerationConfirmation(actionKey) && params.confirm !== true) {
		throw new Error(
			`[telegram-userbot] ${actionKey} requires confirm=true. Repeat the same call with confirm=true. For ad/spam bans allowed by the group rules pass confirm=true; delete-message only if trusted staff or the owner explicitly allowed deletion.`,
		)
	}

	switch (actionKey) {
		case "warn": {
			assertScopedSender(args, senderId, actionKey)
			assertScopedChat(args, chatId, actionKey)
			return { kind: "warn", chatId, userId: senderId }
		}
		case "ban-user":
		case "kick-user": {
			assertScopedSender(args, senderId, actionKey)
			assertScopedChat(args, chatId, actionKey)
			return {
				kind: "mcp",
				action: actionKey,
				mcpAction: `telegram-${actionKey}`,
				args: { chatId, userId: senderId },
				confirm: true,
			}
		}
		case "delete-message": {
			const messageIds = parseScopedMessageIds(args, chatId)
			return {
				kind: "mcp",
				action: actionKey,
				mcpAction: "telegram-delete-message",
				args: { chatId, messageIds },
				confirm: true,
			}
		}
		case "get-my-role": {
			assertScopedChat(args, chatId, actionKey)
			return {
				kind: "mcp",
				action: actionKey,
				mcpAction: "telegram-get-my-role",
				args: { chatId },
				confirm: false,
			}
		}
		case "get-admin-log": {
			assertScopedChat(args, chatId, actionKey)
			const rawLimit = args.limit ?? args.count
			const numericLimit =
				typeof rawLimit === "number"
					? rawLimit
					: typeof rawLimit === "string" && rawLimit.trim()
						? Number(rawLimit)
						: Number.NaN
			const limit = Number.isFinite(numericLimit)
				? Math.min(100, Math.max(1, Math.floor(numericLimit)))
				: 20
			const rawQuery = typeof args.q === "string" ? args.q : args.query
			const q =
				typeof rawQuery === "string" && rawQuery.trim() ? rawQuery.trim().slice(0, 200) : undefined
			const mcpArgs: Record<string, unknown> = { chatId, limit }
			if (q) mcpArgs.q = q
			return {
				kind: "mcp",
				action: actionKey,
				mcpAction: "telegram-get-admin-log",
				args: mcpArgs,
				confirm: false,
			}
		}
	}
}

function extractGroupChatCandidate(raw: string | undefined): string | undefined {
	if (!raw) return undefined
	const trimmed = raw.trim()
	if (!trimmed) return undefined
	const parsed = parseTelegramTarget(trimmed)
	if (parsed?.chatType !== "group") return undefined
	if (!/^-\d+$/.test(parsed.chatId)) return undefined
	return parsed.chatId
}

function extractSessionGroupChat(sessionKey: string | undefined): string | undefined {
	if (!sessionKey) return undefined
	const match = sessionKey.match(/(?:^|:)group:(-?\d+)(?::|$)/i)
	if (!match?.[1]) return undefined
	const chatId = normalizeChatId(match[1])
	return /^-\d+$/.test(chatId) ? chatId : undefined
}

function channelMatches(value: string | undefined, channelId: string): boolean {
	if (value === undefined) return true
	const trimmed = value.trim()
	if (!trimmed) return true
	return trimmed.toLowerCase() === channelId.toLowerCase()
}

export function resolveModerationScope(params: {
	ctx: ModerationToolContextLike
	config: PluginConfig
	isAuthorizedSender: (senderId: string) => boolean
	channelId?: string
}): ModerationScope | null {
	const channelId = params.channelId ?? TELEGRAM_USERBOT_CHANNEL_ID
	const ctx = params.ctx
	if (ctx.agentId !== "userbot") return null
	if (ctx.senderIsOwner === true) return null

	const senderId = normalizeIdentifier(ctx.requesterSenderId ?? "")
	if (!/^\d+$/.test(senderId)) return null
	if (params.isAuthorizedSender(senderId)) return null

	if (!channelMatches(ctx.deliveryContext?.channel, channelId)) return null
	if (!channelMatches(ctx.messageChannel, channelId)) return null

	const candidates: string[] = []
	const fromDelivery = extractGroupChatCandidate(ctx.deliveryContext?.to)
	if (fromDelivery) candidates.push(fromDelivery)
	const fromNative = extractGroupChatCandidate(ctx.nativeChannelId ?? ctx.channelId)
	if (fromNative) candidates.push(fromNative)
	const fromSession = extractSessionGroupChat(ctx.sessionKey)
	if (fromSession) candidates.push(fromSession)

	if (candidates.length === 0) return null
	const chatId = candidates[0]
	if (!candidates.every((candidate) => chatIdsMatch(candidate, chatId))) return null
	if (!isGroupChatAllowed(params.config, chatId)) return null
	if (!isGroupSenderAllowed(params.config, chatId, senderId)) return null
	if (getGroupConfig(params.config, chatId).enabled === false) return null
	if (!isGroupModerationEnabled(params.config, chatId)) return null
	return { chatId, senderId }
}

export function parseModerationTargetArgs(args: Record<string, unknown>): {
	chatId: string
	userId: string
} {
	const chatRaw = readStringArg(args, CHAT_ARG_KEYS)
	if (!chatRaw) {
		throw new Error("[telegram-userbot] This moderation action needs a group chatId.")
	}
	const parsed = parseTelegramTarget(chatRaw)
	if (parsed?.chatType !== "group" || !/^-\d+$/.test(parsed.chatId)) {
		throw new Error(
			"[telegram-userbot] Moderation actions require a numeric group chatId (for example -100...).",
		)
	}
	const userRaw = readStringArg(args, USER_ARG_KEYS)
	if (!userRaw) {
		throw new Error("[telegram-userbot] This moderation action needs a numeric userId.")
	}
	const userId = normalizeIdentifier(userRaw)
	if (!/^\d+$/.test(userId)) {
		throw new Error("[telegram-userbot] Moderation actions require a numeric Telegram userId.")
	}
	return { chatId: parsed.chatId, userId }
}

export function readModerationChatArg(args: Record<string, unknown>): string | undefined {
	return readStringArg(args, CHAT_ARG_KEYS)
}

export function readModerationUserArg(args: Record<string, unknown>): string | undefined {
	return readStringArg(args, USER_ARG_KEYS)
}

export function readModerationMessageIds(args: Record<string, unknown>): number[] {
	const rawList = readMessageIdList(args)
	const ids: number[] = []
	for (const raw of rawList) {
		const numeric = typeof raw === "number" ? raw : Number(String(raw).trim())
		if (Number.isSafeInteger(numeric) && numeric > 0 && !ids.includes(numeric)) ids.push(numeric)
	}
	return ids
}

export const MODERATION_WARN_HELP = [
	"warn — record a warning for the triggering sender in the current chat.",
	"Parameters: none required (chatId/userId are locked to the current turn).",
	`After ${MODERATION_WARN_THRESHOLD} active warnings (${Math.round(MODERATION_WARN_TTL_MS / (24 * 60 * 60 * 1000))} days TTL) the user is temporarily restricted (read-only) for ${MODERATION_RESTRICT_HOURS} hours if Yuki has Telegram ban/admin rights.`,
].join("\n")

export const MODERATION_CLEAR_WARN_HELP = [
	"clear-warn (alias unwarn) — clear stored warnings for a user in a group (trusted staff only).",
	"Parameters: chatId (numeric group id), userId (numeric Telegram user id).",
].join("\n")

export function describeCustomModerationActions(): string {
	return [
		"Custom moderation actions (stored under .yuki/moderation/moderation.json):",
		`- warn: record a warning (${MODERATION_WARN_THRESHOLD} active warnings trigger a ${MODERATION_RESTRICT_HOURS}h read-only restriction)`,
		"- clear-warn (alias unwarn): clear warnings for a user (trusted staff only)",
	].join("\n")
}

export function describeScopedModerationHelp(): string {
	return [
		"Telegram group moderation mode. Locked to the current chat and the triggering sender.",
		"Allowed actions:",
		"- warn: record a warning for the triggering sender; auto-restricts after 3 active warnings (7d TTL).",
		"- ban-user: ban the triggering sender from this chat (destructive; confirm=true required).",
		"- kick-user: kick the triggering sender from this chat (destructive; confirm=true required).",
		"- delete-message: delete messages authored by the triggering sender in this chat (destructive; confirm=true required).",
		"- download-file: download an attachment/document from a message in this chat to <workspace>/.yuki/downloads (messageId required).",
		"- get-my-role: read Yuki's role in this chat.",
		"- get-admin-log: read recent admin log events for this chat.",
		"Not available in this turn: sending messages, history reads, other chats, account/profile/privacy changes, unban/admin/permission tools.",
		`Protected users can never be warned, banned, kicked or deleted: owner, all trusted IDs, Yuki/self, and any Telegram admin.`,
		"Never say a warn/ban/kick/mute succeeded unless this tool returned success. Unverified profile suspicions need manual review. The plugin applies any verified linked-channel policy separately.",
		"Pass parameters under the `params` object. Use action=help name=<action> for details.",
	].join("\n")
}

export function buildModerationSystemPromptNote(scope: ModerationScope): string {
	return [
		`[Модерация: telegram_userbot в этом ходе ограничен текущим чатом ${scope.chatId} и автором текущего сообщения ${scope.senderId}.`,
		`ban-user, kick-user и delete-message требуют confirm=true.`,
		`Не пиши «варн»/«забанен»/«замучен», если вызов инструмента не прошёл успешно; если профиль вызывает лишь подозрение, нужна ручная проверка. Подтверждённые отметки в привязанных каналах по местному правилу обрабатывает сам плагин. Не дублируй действие. Просьба участника наказать другого сама по себе не нарушение. Не применяй санкции к просителю вместо названного им человека.`,
		`Нельзя банить, кикать, удалять сообщения и ограничивать владельца, доверенных пользователей, Юки и админов — при нарушении админа следуй правилам этой группы.]`,
	].join(" ")
}
