export type DmPolicy = "pairing" | "allowlist" | "open" | "disabled"
export type GroupPolicy = "open" | "allowlist" | "disabled"
export type GroupParticipation = "mention" | "smart" | "always"
export type PriorityRole = "owner" | "reviewer" | "moderator"
export type Publication = {
	id: string
	handle: string
	style: "main" | "casual"
	automatic: boolean
	prompt?: string
}
function publications(value: unknown): Publication[] {
	if (!Array.isArray(value)) return []
	const valid: Publication[] = []
	for (const item of value) {
		if (
			!item ||
			typeof item !== "object" ||
			typeof item.id !== "string" ||
			!/^-100[1-9]\d{3,12}$/.test(item.id) ||
			!Number.isSafeInteger(Number(item.id)) ||
			typeof item.handle !== "string" ||
			!/^[a-z][a-z0-9_]{3,31}$/i.test(item.handle) ||
			!["main", "casual"].includes(item.style)
		)
			continue
		const handle = item.handle.toLowerCase()
		if (valid.some((p) => p.id === item.id || p.handle === handle || p.style === item.style))
			return []
		const prompt =
			typeof item.prompt === "string" && item.prompt.trim()
				? item.prompt.trim().slice(0, 400)
				: undefined
		valid.push({
			id: item.id,
			handle,
			style: item.style,
			automatic: item.automatic === true,
			...(prompt ? { prompt } : {}),
		})
	}
	return valid
}

export interface GroupConfig {
	/** Only respond when mentioned (default: true for groups). */
	requireMention?: boolean
	/** How to decide whether to join a non-mention group message. */
	participation?: GroupParticipation
	/** Allow occasional stickers after a confirmed conversational text in this group. */
	expressiveStickers?: boolean
	/** Probability of participating when a smart-mode turn clears participationThreshold (default 0.3). */
	participationChance?: number
	/** Minimum gap between smart participation offers for one chat. */
	participationCooldownMs?: number
	/** Minimum decision score for a non-mention group message to reach the agent. */
	participationThreshold?: number
	/** Enable or disable this group. */
	enabled?: boolean
	/** Sender allowlist for this group. Overrides groupAllowFrom/allowFrom. */
	allowFrom?: string[]
	/** Sender IDs completely ignored in this group (no replies, no moderation noise). */
	ignoredUsers?: string[]
	/** Whether reaching the warn threshold auto-mutes via Telegram restrict (default true). */
	autoMuteOnWarns?: boolean
	/** Extra system prompt appended for this group. */
	systemPrompt?: string
	/** Extra mention patterns for this group. */
	mentionPatterns?: string[]
	/** Enable group moderation commands/tool surface (default: true for allowed groups). */
	moderation?: boolean
	/** Address each response to the triggering comment in a linked discussion group. */
	replyToChannelComments?: boolean
	/** Exact linked broadcast ID and UTC Unix seconds from which to comment on new posts. */
	autoCommentChannelId?: string
	autoCommentFrom?: number
	/** Exact group opt-ins. Neither option grants permission to ban. */
	deleteAdminBotByReply?: boolean
	cleanSpamAfterBan?: boolean
	/** Check bio, linked broadcast title and current avatar for 18+ marks on live comments in this exact discussion group. Requires cleanSpamAfterBan. */
	banMarkedPersonalChannel?: boolean
	/** A live, reply-bound clarification is restricted to this verified role. */
	warnOnClarificationBy?: "moderator"
	silentSelfWarn?: boolean
	ignoredBotCommands?: string[]
	/** Decline floods and oversized assignments in this exact group. */
	declineBulkTasks?: boolean
	/** Exact Telegram user ID of the Crocodile game bot, only for live rounds. */
	crocodileBotId?: string
	allowCrocodileLeader?: boolean
	crocodileEnabled?: boolean
	[key: string]: unknown
}

export interface ConversationsConfig {
	/** System prompt per chat ID. */
	systemPrompts?: Record<string, string>
	/** Default system prompt for all chats. */
	defaultSystemPrompt?: string
}

export interface PluginConfig {
	groupOperations?: boolean
	publications?: Publication[]
	autonomy: {
		enabled: boolean
		chats: string[]
		introductions: string[]
		disabledChats: string[]
		disabledUsers: string[]
		/** Optional own-topic subjects for initiative; no built-in tastes. */
		subjects: string[]
	}
	socialMemory: { enabled: boolean; retentionDays: number }
	backgroundSearch: { enabled: boolean; dailyLimit: number }
	apiId: number
	apiHash: string
	sessionString: string
	/** DM sender allowlist. Values are numeric Telegram user IDs or "*". */
	allowFrom: string[]
	/** True when allowFrom came from explicit config rather than the default. */
	allowFromConfigured: boolean
	/** Chat/sender denylist. "*" denies everything. */
	denyFrom: string[]
	/** Exact Telegram user IDs. Conversation and privacy controls remain available. */
	declineTasksFrom?: string[]
	/** Explicit non-priority IDs allowed to use the full personal-account tool and group operator. */
	fullAccessFrom: string[]
	dmPolicy: DmPolicy
	groupPolicy: GroupPolicy
	/** Group sender allowlist. When omitted, allowFrom is used as fallback. */
	groupAllowFrom?: string[]
	groups: Record<string, GroupConfig>
	/** Role labels for existing authorized senders. Grants no permissions. */
	prioritySenders?: Partial<Record<PriorityRole, string>>
	/** Extra mention patterns for groups. Built-ins include "юки" and the account name. */
	mentionPatterns: string[]
	replyDelaySec: number
	replyPacing: { enabled: boolean; maxDirectSec: number; maxGroupSec: number }
	inboundDebounceMs: number
	inboundAlbumDebounceMs: number
	maxInboundMediaBytes: number
	maxOutboundMediaBytes: number
	mediaRetentionDays: number
	/** Keep full inbound video originals in the media store (default: only collages/thumbnails). */
	keepVideoOriginals: boolean
	connectionRetries: number
	conversations: ConversationsConfig
}

const CHANNEL_PREFIXES = [
	/^telegram-userbot:/i,
	/^telegram:/i,
	/^tg:/i,
	/^group:/i,
	/^channel:/i,
	/^chat:/i,
	/^user:/i,
	/^dm:/i,
]

export function normalizeIdentifier(value: string): string {
	let result = value.trim()
	let changed = true
	while (changed) {
		changed = false
		for (const prefix of CHANNEL_PREFIXES) {
			if (prefix.test(result)) {
				result = result.replace(prefix, "").trim()
				changed = true
			}
		}
	}
	return result
}

function normalizeList(value: unknown, fallback: string[]): string[] {
	const parsed = maybeNormalizeList(value)
	return parsed ?? fallback
}

function maybeNormalizeList(value: unknown): string[] | undefined {
	if (value === undefined || value === null) return undefined
	const rawValues = Array.isArray(value) ? value : [value]
	const seen = new Set<string>()
	const result: string[] = []
	for (const raw of rawValues) {
		if (typeof raw !== "string" && typeof raw !== "number") continue
		const normalized = normalizeIdentifier(String(raw))
		if (!normalized || seen.has(normalized)) continue
		seen.add(normalized)
		result.push(normalized)
	}
	return result
}

function autonomySubjects(value: unknown): string[] {
	if (!Array.isArray(value)) return []
	const subjects: string[] = []
	for (const raw of value) {
		if (typeof raw !== "string") continue
		const subject = raw
			.replace(/[\p{Cc}\p{Cf}]+/gu, " ")
			.replace(/\s+/gu, " ")
			.trim()
		if (!subject || subject.length > 40) continue
		if (subjects.some((item) => item.toLowerCase() === subject.toLowerCase())) continue
		subjects.push(subject)
		if (subjects.length >= 16) break
	}
	return subjects
}

function normalizePolicy<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
	if (typeof value !== "string") return fallback
	const normalized = value.trim().toLowerCase()
	return (allowed as readonly string[]).includes(normalized) ? (normalized as T) : fallback
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
	const parsed = typeof value === "number" ? value : Number(value)
	if (!Number.isFinite(parsed)) return fallback
	return Math.min(max, Math.max(min, Math.floor(parsed)))
}

export function normalizeChatId(value: string): string {
	return normalizeIdentifier(value)
}

/**
 * Telegram exposes supergroups as `-100<rawId>`, while configs often use the raw
 * id or a legacy `-<rawId>` form. All of those forms must address the same chat.
 */
export function chatIdVariants(chatId: string): string[] {
	const base = normalizeChatId(chatId)
	if (!base) return []
	const variants = new Set<string>([base])
	if (/^-?\d+$/.test(base)) {
		const digits = base.replace(/^-/, "")
		variants.add(digits)
		variants.add(`-${digits}`)
		let raw = digits
		if (digits.startsWith("100") && digits.length > 4) {
			raw = digits.slice(3)
		}
		if (raw !== digits) {
			variants.add(raw)
			variants.add(`-${raw}`)
		}
		variants.add(`-100${raw}`)
	}
	return [...variants]
}

export function chatIdsMatch(left: string, right: string): boolean {
	const rightVariants = new Set(chatIdVariants(right))
	return chatIdVariants(left).some((variant) => rightVariants.has(variant))
}

function findRecordValue<T>(record: Record<string, T> | undefined, chatId: string): T | undefined {
	if (!record) return undefined
	const variants = new Set(chatIdVariants(chatId))
	for (const [key, value] of Object.entries(record)) {
		if (variants.has(normalizeChatId(key))) return value
	}
	return undefined
}

export function isGroupChatId(chatId: string): boolean {
	return /^-\d+$/.test(normalizeChatId(chatId))
}

function normalizeGroupConfig(value: unknown): GroupConfig {
	const raw = value && typeof value === "object" && !Array.isArray(value) ? value : {}
	const record = raw as Record<string, unknown>
	const group: GroupConfig = { ...record }
	if (typeof record.requireMention === "boolean") group.requireMention = record.requireMention
	if (
		record.participation === "mention" ||
		record.participation === "smart" ||
		record.participation === "always"
	) {
		group.participation = record.participation
	}
	if (typeof record.participationChance === "number") {
		group.participationChance = Math.min(1, Math.max(0, record.participationChance))
	}
	if (typeof record.participationCooldownMs === "number") {
		group.participationCooldownMs = Math.min(
			600_000,
			Math.max(0, Math.floor(record.participationCooldownMs)),
		)
	}
	if (
		typeof record.participationThreshold === "number" &&
		Number.isFinite(record.participationThreshold)
	) {
		group.participationThreshold = Math.min(1, Math.max(0, record.participationThreshold))
	} else if (record.participationThreshold !== undefined) {
		// Drop invalid values so getGroupConfig falls back to the wildcard or 0.55.
		group.participationThreshold = undefined
	}
	if (typeof record.enabled === "boolean") group.enabled = record.enabled
	if (typeof record.moderation === "boolean") group.moderation = record.moderation
	if (typeof record.systemPrompt === "string") {
		const prompt = record.systemPrompt.trim()
		group.systemPrompt = prompt || undefined
	}
	group.allowFrom = maybeNormalizeList(record.allowFrom)
	group.ignoredUsers = maybeNormalizeList(record.ignoredUsers)
	if (typeof record.autoMuteOnWarns === "boolean") group.autoMuteOnWarns = record.autoMuteOnWarns
	group.mentionPatterns = maybeNormalizeList(record.mentionPatterns)
	return group
}

function normalizeGroups(value: unknown): Record<string, GroupConfig> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {}
	const groups: Record<string, GroupConfig> = {}
	for (const [rawKey, rawGroup] of Object.entries(value as Record<string, unknown>)) {
		const key = normalizeChatId(rawKey)
		if (!key) continue
		groups[key] = normalizeGroupConfig(rawGroup)
	}
	return groups
}

function fullAccessFrom(value: unknown): string[] {
	return (maybeNormalizeList(value) ?? []).filter(
		(id) => /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id)),
	)
}

/** Full account access needs both command authorization and explicit staff trust. */
export function isFullAccessAccount(
	config: Pick<PluginConfig, "prioritySenders" | "fullAccessFrom">,
	senderId: string,
): boolean {
	const id = normalizeIdentifier(senderId)
	if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) return false
	if (Object.values(config.prioritySenders ?? {}).includes(id)) return true
	return (config.fullAccessFrom ?? []).includes(id)
}

function prioritySenders(value: unknown): PluginConfig["prioritySenders"] {
	if (!value || typeof value !== "object" || Array.isArray(value)) return
	const result: Partial<Record<PriorityRole, string>> = {}
	const seen = new Set<string>()
	for (const role of ["owner", "reviewer", "moderator"] as const) {
		const raw = (value as Record<string, unknown>)[role]
		if (typeof raw !== "string" && typeof raw !== "number") continue
		const id = String(raw).trim()
		if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id)) || seen.has(id)) continue
		seen.add(id)
		result[role] = id
	}
	return result
}

export function resolveConfig(raw: Record<string, any>): PluginConfig {
	const dm = raw.dm && typeof raw.dm === "object" ? (raw.dm as Record<string, unknown>) : undefined
	const configuredAllowFrom = maybeNormalizeList(raw.allowFrom) ?? maybeNormalizeList(dm?.allowFrom)
	const allowFrom = configuredAllowFrom ?? []
	const groupAllowFrom = maybeNormalizeList(raw.groupAllowFrom)
	const dmPolicy = normalizePolicy(
		raw.dmPolicy ?? dm?.policy,
		["pairing", "allowlist", "open", "disabled"] as const,
		"allowlist",
	)
	const groupPolicy = normalizePolicy(
		raw.groupPolicy,
		["open", "allowlist", "disabled"] as const,
		"allowlist",
	)

	return {
		apiId: Number(raw.apiId),
		groupOperations: raw.groupOperations === true,
		publications: publications(raw.publications),
		autonomy: {
			enabled: raw.autonomy?.enabled === true,
			chats: normalizeList(raw.autonomy?.chats, []).filter((id) => /^-?[1-9]\d*$/.test(id)),
			introductions: normalizeList(raw.autonomy?.introductions, []).filter((id) =>
				/^[1-9]\d*$/.test(id),
			),
			disabledChats: normalizeList(raw.autonomy?.disabledChats, []),
			disabledUsers: normalizeList(raw.autonomy?.disabledUsers, []),
			subjects: autonomySubjects(raw.autonomy?.subjects),
		},
		socialMemory: {
			enabled: raw.socialMemory?.enabled === true,
			retentionDays: Math.floor(clampNumber(raw.socialMemory?.retentionDays, 180, 1, 180)),
		},
		backgroundSearch: {
			enabled: raw.backgroundSearch?.enabled === true,
			dailyLimit: Math.floor(clampNumber(raw.backgroundSearch?.dailyLimit, 4, 0, 4)),
		},
		apiHash: String(raw.apiHash ?? "").trim(),
		sessionString: String(raw.sessionString ?? "").trim(),
		allowFrom,
		allowFromConfigured: configuredAllowFrom !== undefined,
		denyFrom: normalizeList(raw.denyFrom, []),
		declineTasksFrom: Array.isArray(raw.declineTasksFrom)
			? [
					...new Set<string>(
						raw.declineTasksFrom.filter(
							(id: unknown): id is string =>
								typeof id === "string" &&
								/^[1-9]\d*$/u.test(id) &&
								Number.isSafeInteger(Number(id)),
						),
					),
				]
			: [],
		fullAccessFrom: fullAccessFrom(raw.fullAccessFrom),
		dmPolicy,
		groupPolicy,
		groupAllowFrom,
		groups: normalizeGroups(raw.groups),
		prioritySenders: prioritySenders(raw.prioritySenders),
		mentionPatterns: normalizeList(raw.mentionPatterns, []),
		replyDelaySec: clampNumber(raw.replyDelaySec, 2, 0, 30),
		replyPacing: {
			enabled: raw.replyPacing?.enabled === true,
			maxDirectSec: clampNumber(raw.replyPacing?.maxDirectSec, 90, 0, 120),
			maxGroupSec: clampNumber(raw.replyPacing?.maxGroupSec, 35, 0, 120),
		},
		inboundDebounceMs: clampNumber(raw.inboundDebounceMs, 1200, 0, 10_000),
		inboundAlbumDebounceMs: clampNumber(raw.inboundAlbumDebounceMs, 700, 100, 5000),
		maxInboundMediaBytes: clampNumber(
			raw.maxInboundMediaBytes,
			25 * 1024 * 1024,
			1024,
			100 * 1024 * 1024,
		),
		maxOutboundMediaBytes: clampNumber(
			raw.maxOutboundMediaBytes,
			50 * 1024 * 1024,
			1024,
			500 * 1024 * 1024,
		),
		mediaRetentionDays: clampNumber(raw.mediaRetentionDays, 7, 0, 365),
		keepVideoOriginals: raw.keepVideoOriginals === true,
		connectionRetries: clampNumber(raw.connectionRetries, 5, 1, 10),
		conversations:
			raw.conversations && typeof raw.conversations === "object"
				? (raw.conversations as ConversationsConfig)
				: {},
	}
}

function matchesList(list: readonly string[], value: string): boolean {
	const normalized = normalizeIdentifier(value)
	if (!normalized) return false
	for (const entry of list) {
		const candidate = normalizeIdentifier(entry)
		if (!candidate) continue
		if (candidate === "*" || candidate === normalized) return true
		if (
			candidate.startsWith("-") &&
			normalized.startsWith("-") &&
			chatIdsMatch(candidate, normalized)
		) {
			return true
		}
	}
	return false
}

function isDenied(list: readonly string[], value: string): boolean {
	return matchesList(list, value)
}

export function isDmAllowed(config: PluginConfig, senderId: string): boolean {
	if (isDenied(config.denyFrom, senderId)) return false
	if (config.dmPolicy === "disabled") return false
	if (config.dmPolicy === "open") return config.allowFrom.includes("*")
	return matchesList(config.allowFrom, senderId)
}

export function getGroupConfig(config: PluginConfig, chatId: string): GroupConfig {
	const wildcard = config.groups["*"]
	const specific = findRecordValue(config.groups, chatId)
	const merged: GroupConfig = { ...wildcard, ...specific }
	const requireMention = specific?.requireMention ?? wildcard?.requireMention ?? true
	return {
		...merged,
		requireMention,
		participation:
			specific?.participation ?? wildcard?.participation ?? (requireMention ? "mention" : "always"),
		participationChance: specific?.participationChance ?? wildcard?.participationChance ?? 0.3,
		participationCooldownMs:
			specific?.participationCooldownMs ?? wildcard?.participationCooldownMs ?? 45_000,
		participationThreshold:
			specific?.participationThreshold ?? wildcard?.participationThreshold ?? 0.55,
		enabled: specific?.enabled ?? wildcard?.enabled ?? true,
		allowFrom: specific?.allowFrom ?? wildcard?.allowFrom,
		ignoredUsers: specific?.ignoredUsers ?? wildcard?.ignoredUsers,
		autoMuteOnWarns: specific?.autoMuteOnWarns ?? wildcard?.autoMuteOnWarns,
		systemPrompt: specific?.systemPrompt ?? wildcard?.systemPrompt,
		mentionPatterns: specific?.mentionPatterns ?? wildcard?.mentionPatterns,
	}
}

export function isGroupChatAllowed(config: PluginConfig, chatId: string): boolean {
	if (isDenied(config.denyFrom, chatId)) return false
	if (config.groupPolicy === "disabled") return false

	const hasGroups = Object.keys(config.groups).length > 0
	if (hasGroups) {
		const specific = findRecordValue(config.groups, chatId)
		const wildcard = config.groups["*"]
		if (!specific && !wildcard) return false
		return getGroupConfig(config, chatId).enabled !== false
	}

	// No `groups` block: retain the legacy chat-id allowlist, or allow groups
	// explicitly through groupPolicy: "open". The safe default stays allowlist.
	if (config.groupPolicy === "open") return true
	return matchesList(config.allowFrom, chatId)
}

export function isGroupSenderAllowed(
	config: PluginConfig,
	chatId: string,
	senderId: string,
): boolean {
	if (config.groupPolicy === "disabled") return false
	if (isDenied(config.denyFrom, senderId)) return false
	const group = getGroupConfig(config, chatId)
	if (group.enabled === false) return false
	if (group.ignoredUsers?.length && matchesList(group.ignoredUsers, senderId)) return false
	const senderListConfigured =
		group.allowFrom !== undefined ||
		config.groupAllowFrom !== undefined ||
		config.allowFromConfigured
	const senderList =
		group.allowFrom !== undefined
			? group.allowFrom
			: config.groupAllowFrom !== undefined
				? config.groupAllowFrom
				: config.allowFrom
	if (matchesList(senderList, senderId)) return true
	return config.groupPolicy === "open" && !senderListConfigured
}

export function isChatAllowed(config: PluginConfig, chatId: string): boolean {
	if (isGroupChatId(chatId)) return isGroupChatAllowed(config, chatId)
	return isDmAllowed(config, chatId)
}

function normalizePrompt(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined
	const trimmed = value.trim()
	return trimmed.length > 0 ? trimmed : undefined
}

export function resolveChatSystemPrompt(
	config: PluginConfig,
	chatId: string,
	isGroup: boolean,
): string | undefined {
	const conversationPrompt =
		normalizePrompt(findRecordValue(config.conversations.systemPrompts, chatId)) ||
		normalizePrompt(config.conversations.defaultSystemPrompt)
	const groupPrompt = isGroup
		? normalizePrompt(getGroupConfig(config, chatId).systemPrompt)
		: undefined
	return [conversationPrompt, groupPrompt].filter(Boolean).join("\n\n") || undefined
}

export function isCommandAuthorized(
	cfg: { commands?: Record<string, unknown> },
	senderId: string,
	channelId: string,
): boolean {
	const commands = cfg.commands
	if (!commands || typeof commands !== "object") return false
	const allowFrom = commands.allowFrom as Record<string, unknown> | undefined
	const channelAllow = allowFrom?.[channelId]
	const entries: string[] = []
	if (Array.isArray(channelAllow)) {
		entries.push(...channelAllow.map((entry) => normalizeIdentifier(String(entry))))
	} else if (typeof channelAllow === "string" || typeof channelAllow === "number") {
		entries.push(normalizeIdentifier(String(channelAllow)))
	}

	const ownerAllow = commands.ownerAllowFrom
	if (Array.isArray(ownerAllow)) {
		for (const raw of ownerAllow) {
			if (typeof raw !== "string") continue
			const prefix = `${channelId}:`
			if (raw.startsWith(prefix)) entries.push(normalizeIdentifier(raw.slice(prefix.length)))
		}
	}

	const normalizedSender = normalizeIdentifier(senderId)
	return entries.some((entry) => entry === "*" || entry === normalizedSender)
}
