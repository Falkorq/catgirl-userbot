import { normalizeMentionText } from "./mentions.js"
import {
	buildTemporaryRestrictSpecSeconds,
	type ModerationHistoryAction,
	type TemporaryRestrictSpec,
} from "./moderation.js"

export const GROUP_MODERATION_COMMANDS = [
	"ban",
	"mute",
	"warn",
	"unban",
	"unmute",
	"unwarn",
	"delete",
	"delete-warn",
	"delete-mute",
	"delete-ban",
	"who",
	"history",
] as const

// Some families (learn, plugins, allowlist) gate only individual subcommands.
// Keep the entire family, including aliases, out of shared sessions.
const OWNER_ONLY_GROUP_COMMANDS = new Set([
	"acp",
	"activation",
	"allowlist",
	"approve",
	"bash",
	"commands",
	"compact",
	"config",
	"context",
	"debug",
	"diagnostics",
	"elevated",
	"export",
	"export-session",
	"export-trajectory",
	"learn",
	"loop",
	"mcp",
	"model",
	"models",
	"new",
	"plugin",
	"plugins",
	"reasoning",
	"reset",
	"restart",
	"send",
	"session",
	"sessions",
	"skill",
	"skills",
	"status",
	"stop",
	"subagents",
	"think",
	"thinking",
	"trajectory",
	"tts",
	"update",
	"usage",
	"verbose",
	"whoami",
])

/** The host can remove a leading address before interpreting a command. */
export function isOwnerOnlyGroupCommand(text: string): boolean {
	if (!text.includes("/")) return false
	const match = normalizeMentionText(text)
		.trimStart()
		.match(/^(?:(?:@[a-z0-9_]+|юки|yuki)[\s,:]+)*\/([a-z0-9_-]+)(?=@|\s|:|$)/u)
	// Shared rooms can also contain music bots. A bare audio request is
	// theirs, but an explicit question to Yuki about audio remains ordinary chat.
	return (
		!!match &&
		(OWNER_ONLY_GROUP_COMMANDS.has(match[1]) ||
			(match[1] === "audio" && /^\/audio(?=\s|$)/u.test(normalizeMentionText(text).trimStart())))
	)
}

/** Drop operator guidance as a whole, before any formatting, media or splitting. */
export function isCommandOwnerHint(text?: string | null): boolean {
	return (
		!!text &&
		(/\b(?:commands\.ownerAllowFrom|not authorized to use this owner[ -]?only command|make this sender a command owner)\b/iu.test(
			text,
		) ||
			/^\s*🦞\s*OpenClaw\s+\d+\.\d+\.\d+|^\s*🧵\s*Session:\s*agent:|^\s*🔑\s*Auth:\s*(?:oauth|api[-_ ]?key)|^\s*⚙️?\s*Execution:\s*(?:direct|sandbox)\b/imu.test(
				text,
			))
	)
}

export type GroupModerationCommandName = (typeof GROUP_MODERATION_COMMANDS)[number]

const COMMAND_ALIASES: Record<string, GroupModerationCommandName> = {
	ban: "ban",
	mute: "mute",
	warn: "warn",
	unban: "unban",
	unmute: "unmute",
	unwarn: "unwarn",
	d: "delete",
	dwarn: "delete-warn",
	dmute: "delete-mute",
	dban: "delete-ban",
	who: "who",
	history: "history",
}

export type GroupCommandTarget =
	| { kind: "userId"; userId: string; fromReply: boolean }
	| { kind: "username"; username: string; fromReply: false }

export interface GroupCommandPlan {
	command: GroupModerationCommandName
	target?: GroupCommandTarget
	durationSec?: number
	reason?: string
	deleteReplied: boolean
}

export type GroupCommandParseResult =
	| { kind: "plan"; plan: GroupCommandPlan }
	| { kind: "error"; command: GroupModerationCommandName; message: string }

export interface ParseGroupModerationCommandParams {
	text: string
	replyMessageId?: number
	replySenderId?: string
}

const MIN_MUTE_SECONDS = 30
const MAX_MUTE_SECONDS = 365 * 24 * 60 * 60
const DURATION_PATTERN = /^(\d+)([smhdсчмд])$/iu
const DURATION_LIKE_PATTERN = /^\d+[\p{L}]+$/u
const USERNAME_PATTERN = /^[A-Za-z0-9_]{2,64}$/

export const GROUP_MODERATION_REFUSALS = {
	unauthorized: "нельзя: нужны права администратора",
	protectedTarget: "не могу, этот участник под защитой",
	notFound: "не нашла такого участника в чате",
	noRights: "не могу: у Юки нет прав банить в этом чате",
	missingTarget: "нужен ответ на сообщение или @username / ID",
	invalidDuration: "неверная длительность (пример: 30m, 2h, 7d)",
	replyRequired: "нужен ответ на сообщение",
	extraArgs: "лишние аргументы",
	invalidUsername: "неверный username",
	invalidUserId: "неверный ID пользователя",
	unmuteBanned: "нельзя: участник забанен, используй /unban",
	unbanRestricted: "нельзя: участник в муте, используй /unmute",
	failed: "не получилось выполнить действие",
} as const

/** A suffix is an explicit addressee. Unknown identity must never match it. */
export function isCommandForAnotherAccount(text: string, username?: string): boolean {
	const command = text.trimStart().match(/^\/[^@\s]+@([^\s]*)/u)
	if (!command) return false
	return !username || command[1].toLowerCase() !== username.replace(/^@/, "").toLowerCase()
}

function parseCommandToken(text: string): { raw: string; rest: string } | null {
	const trimmed = text.trim()
	if (!trimmed.startsWith("/")) return null
	const match = trimmed.match(/^(\S+)(?:\s+([\s\S]*))?$/)
	if (!match) return null
	const rawToken = (match[1] ?? "").slice(1)
	const raw = rawToken.split("@")[0]?.toLowerCase() ?? ""
	if (!raw) return null
	return { raw, rest: (match[2] ?? "").trim() }
}

export function getModerationCommandName(text: string): GroupModerationCommandName | null {
	const parsed = parseCommandToken(text)
	if (!parsed) return null
	return Object.hasOwn(COMMAND_ALIASES, parsed.raw) ? COMMAND_ALIASES[parsed.raw] : null
}

export type InboundQueueDecision = "command" | "group-turn" | "direct-turn"

/**
 * Direct moderation commands bypass the coalescing group-turn queue so they
 * are always processed, even while a slow model turn is running or a newer
 * pending group turn would replace stale ones.
 */
export function classifyInboundQueueDecision(params: {
	isGroup: boolean
	text: string
	groupModerationEnabled?: boolean
}): InboundQueueDecision {
	if (
		params.isGroup &&
		params.groupModerationEnabled !== false &&
		getModerationCommandName(params.text) !== null
	) {
		return "command"
	}
	return params.isGroup ? "group-turn" : "direct-turn"
}

export function parseDurationSeconds(token: string): number | null {
	const match = token.trim().match(DURATION_PATTERN)
	if (!match) return null
	const amount = Number(match[1])
	if (!Number.isSafeInteger(amount) || amount <= 0) return null
	const unit = (match[2] ?? "").toLowerCase()
	const multiplier =
		unit === "s" || unit === "с"
			? 1
			: unit === "m" || unit === "м"
				? 60
				: unit === "h" || unit === "ч"
					? 3600
					: unit === "d" || unit === "д"
						? 86400
						: 0
	if (multiplier === 0) return null
	const seconds = amount * multiplier
	if (!Number.isSafeInteger(seconds) || seconds < MIN_MUTE_SECONDS || seconds > MAX_MUTE_SECONDS)
		return null
	return seconds
}

export function formatDurationLabelRu(seconds: number | undefined): string {
	if (seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return ""
	const value = Math.floor(seconds)
	if (value % 86400 === 0) return `${value / 86400}д`
	if (value % 3600 === 0) return `${value / 3600}ч`
	if (value % 60 === 0) return `${value / 60}м`
	return `${value}с`
}

function parseTargetToken(token: string):
	| {
			ok: true
			target: { kind: "userId"; userId: string } | { kind: "username"; username: string }
	  }
	| { ok: false; message: string } {
	if (token.startsWith("@")) {
		const username = token.slice(1)
		if (!USERNAME_PATTERN.test(username)) {
			return { ok: false, message: GROUP_MODERATION_REFUSALS.invalidUsername }
		}
		return { ok: true, target: { kind: "username", username } }
	}
	if (!/^\d+$/.test(token)) {
		return { ok: false, message: GROUP_MODERATION_REFUSALS.invalidUserId }
	}
	const numeric = Number(token)
	if (!Number.isSafeInteger(numeric) || numeric <= 0) {
		return { ok: false, message: GROUP_MODERATION_REFUSALS.invalidUserId }
	}
	return { ok: true, target: { kind: "userId", userId: String(numeric) } }
}

interface ParsedArgs {
	targetToken?: { kind: "userId"; userId: string } | { kind: "username"; username: string }
	durationSec?: number
	reason?: string
}

function parseArgs(
	tokens: string[],
	options: {
		allowDuration: boolean
		allowReason: boolean
		allowExplicitTarget: boolean
	},
): ParsedArgs | { error: string } {
	const parsed: ParsedArgs = {}
	let durationSpecified = false
	const reasonTokens: string[] = []

	for (const token of tokens) {
		if (reasonTokens.length > 0 && options.allowReason) {
			reasonTokens.push(token)
			continue
		}
		if (options.allowExplicitTarget && token.startsWith("@")) {
			const target = parseTargetToken(token)
			if (!target.ok) return { error: target.message }
			if (parsed.targetToken) return { error: GROUP_MODERATION_REFUSALS.extraArgs }
			parsed.targetToken = target.target
			continue
		}
		if (options.allowExplicitTarget && /^\d+$/.test(token)) {
			if (parsed.targetToken) {
				if (options.allowReason) {
					reasonTokens.push(token)
					continue
				}
				return { error: GROUP_MODERATION_REFUSALS.extraArgs }
			}
			const target = parseTargetToken(token)
			if (!target.ok) return { error: target.message }
			if (target.target.kind !== "userId") {
				return { error: GROUP_MODERATION_REFUSALS.invalidUserId }
			}
			parsed.targetToken = target.target
			continue
		}
		if (DURATION_LIKE_PATTERN.test(token)) {
			if (options.allowDuration) {
				const seconds = parseDurationSeconds(token)
				if (seconds === null) return { error: GROUP_MODERATION_REFUSALS.invalidDuration }
				if (durationSpecified) return { error: GROUP_MODERATION_REFUSALS.extraArgs }
				durationSpecified = true
				parsed.durationSec = seconds
				continue
			}
			if (options.allowReason) {
				reasonTokens.push(token)
				continue
			}
			return { error: GROUP_MODERATION_REFUSALS.extraArgs }
		}
		if (token.startsWith("@") || /^\d+$/.test(token)) {
			if (options.allowReason) {
				reasonTokens.push(token)
				continue
			}
			return { error: GROUP_MODERATION_REFUSALS.extraArgs }
		}
		if (options.allowReason) {
			reasonTokens.push(token)
			continue
		}
		return { error: GROUP_MODERATION_REFUSALS.extraArgs }
	}

	const reason = reasonTokens.join(" ").trim()
	if (reason) parsed.reason = reason.slice(0, 300)
	return parsed
}

function resolveTarget(
	parsed: ParsedArgs,
	replySenderId: string | undefined,
): GroupCommandTarget | undefined {
	if (parsed.targetToken) {
		if (parsed.targetToken.kind === "username") {
			return { kind: "username", username: parsed.targetToken.username, fromReply: false }
		}
		return { kind: "userId", userId: parsed.targetToken.userId, fromReply: false }
	}
	const replyId = replySenderId ? replySenderId.trim() : ""
	if (/^\d+$/.test(replyId)) {
		return { kind: "userId", userId: replyId, fromReply: true }
	}
	return undefined
}

export function parseGroupModerationCommand(
	params: ParseGroupModerationCommandParams,
): GroupCommandParseResult | null {
	const parsedToken = parseCommandToken(params.text)
	if (!parsedToken) return null
	const command = getModerationCommandName(params.text)
	if (!command) return null
	const tokens = parsedToken.rest ? parsedToken.rest.split(/\s+/).filter(Boolean) : []
	const hasReply =
		typeof params.replyMessageId === "number" &&
		Number.isSafeInteger(params.replyMessageId) &&
		params.replyMessageId > 0

	const fail = (message: string): GroupCommandParseResult => ({
		kind: "error",
		command,
		message,
	})

	switch (command) {
		case "ban":
		case "mute": {
			const parsed = parseArgs(tokens, {
				allowDuration: true,
				allowReason: true,
				allowExplicitTarget: true,
			})
			if ("error" in parsed) return fail(parsed.error)
			const target = resolveTarget(parsed, hasReply ? params.replySenderId : undefined)
			if (!target) return fail(GROUP_MODERATION_REFUSALS.missingTarget)
			return {
				kind: "plan",
				plan: {
					command,
					target,
					...(parsed.durationSec !== undefined ? { durationSec: parsed.durationSec } : {}),
					...(parsed.reason ? { reason: parsed.reason } : {}),
					deleteReplied: false,
				},
			}
		}
		case "warn": {
			const parsed = parseArgs(tokens, {
				allowDuration: false,
				allowReason: true,
				allowExplicitTarget: true,
			})
			if ("error" in parsed) return fail(parsed.error)
			const target = resolveTarget(parsed, hasReply ? params.replySenderId : undefined)
			if (!target) return fail(GROUP_MODERATION_REFUSALS.missingTarget)
			return {
				kind: "plan",
				plan: {
					command,
					target,
					...(parsed.reason ? { reason: parsed.reason } : {}),
					deleteReplied: false,
				},
			}
		}
		case "unban":
		case "unmute":
		case "unwarn": {
			const parsed = parseArgs(tokens, {
				allowDuration: false,
				allowReason: false,
				allowExplicitTarget: true,
			})
			if ("error" in parsed) return fail(parsed.error)
			const target = resolveTarget(parsed, hasReply ? params.replySenderId : undefined)
			if (!target) return fail(GROUP_MODERATION_REFUSALS.missingTarget)
			return { kind: "plan", plan: { command, target, deleteReplied: false } }
		}
		case "who": {
			const parsed = parseArgs(tokens, {
				allowDuration: false,
				allowReason: false,
				allowExplicitTarget: true,
			})
			if ("error" in parsed) return fail(parsed.error)
			const target = resolveTarget(parsed, hasReply ? params.replySenderId : undefined)
			if (!target) return fail(GROUP_MODERATION_REFUSALS.missingTarget)
			return { kind: "plan", plan: { command, target, deleteReplied: false } }
		}
		case "history": {
			const parsed = parseArgs(tokens, {
				allowDuration: false,
				allowReason: false,
				allowExplicitTarget: true,
			})
			if ("error" in parsed) return fail(parsed.error)
			const target = resolveTarget(parsed, hasReply ? params.replySenderId : undefined)
			return {
				kind: "plan",
				plan: { command, ...(target ? { target } : {}), deleteReplied: false },
			}
		}
		case "delete": {
			if (!hasReply) return fail(GROUP_MODERATION_REFUSALS.replyRequired)
			if (tokens.length > 0) return fail(GROUP_MODERATION_REFUSALS.extraArgs)
			const target = resolveTarget({}, params.replySenderId)
			return {
				kind: "plan",
				plan: {
					command,
					...(target ? { target } : {}),
					deleteReplied: true,
				},
			}
		}
		case "delete-warn": {
			if (!hasReply) return fail(GROUP_MODERATION_REFUSALS.replyRequired)
			const parsed = parseArgs(tokens, {
				allowDuration: false,
				allowReason: true,
				allowExplicitTarget: false,
			})
			if ("error" in parsed) return fail(parsed.error)
			const target = resolveTarget({}, params.replySenderId)
			if (!target) return fail(GROUP_MODERATION_REFUSALS.missingTarget)
			return {
				kind: "plan",
				plan: {
					command,
					target,
					...(parsed.reason ? { reason: parsed.reason } : {}),
					deleteReplied: true,
				},
			}
		}
		case "delete-mute":
		case "delete-ban": {
			if (!hasReply) return fail(GROUP_MODERATION_REFUSALS.replyRequired)
			const parsed = parseArgs(tokens, {
				allowDuration: true,
				allowReason: true,
				allowExplicitTarget: false,
			})
			if ("error" in parsed) return fail(parsed.error)
			const target = resolveTarget({}, params.replySenderId)
			if (!target) return fail(GROUP_MODERATION_REFUSALS.missingTarget)
			return {
				kind: "plan",
				plan: {
					command,
					target,
					...(parsed.durationSec !== undefined ? { durationSec: parsed.durationSec } : {}),
					...(parsed.reason ? { reason: parsed.reason } : {}),
					deleteReplied: true,
				},
			}
		}
	}
}

export interface BanRightsSpec {
	untilDate: number
	rights: { viewMessages: true }
}

export function buildBanRightsSpec(nowMs: number, durationSec?: number): BanRightsSpec {
	const untilDate =
		durationSec !== undefined && Number.isFinite(durationSec) && durationSec > 0
			? Math.floor(nowMs / 1000) + Math.floor(durationSec)
			: 0
	return { untilDate, rights: { viewMessages: true } }
}

export function buildMuteRightsSpec(nowMs: number, durationSec?: number): TemporaryRestrictSpec {
	const seconds =
		durationSec !== undefined && Number.isFinite(durationSec) && durationSec > 0
			? Math.floor(durationSec)
			: 0
	return buildTemporaryRestrictSpecSeconds(nowMs, seconds)
}

export function buildUnbanRightsSpec(): { untilDate: 0; rights: Record<string, never> } {
	return { untilDate: 0, rights: {} }
}

export function formatBanConfirmation(durationSec?: number): string {
	const label = formatDurationLabelRu(durationSec)
	return label ? `забанен на ${label}` : "забанен"
}

export function formatMuteConfirmation(durationSec?: number): string {
	const label = formatDurationLabelRu(durationSec)
	return label ? `мут ${label}` : "мут"
}

export function formatWarnConfirmation(
	count: number,
	threshold: number,
	autoMuted: boolean,
): string {
	return autoMuted ? `варн ${count}/${threshold}, мут 7д` : `варн ${count}/${threshold}`
}

export function formatDeleteConfirmation(actionText?: string): string {
	return actionText ? `удалено, ${actionText}` : "удалено"
}

export function isGroupModerationAuthorized(params: {
	senderAuthorizedByConfig: boolean
	senderIsTelegramAdmin: boolean
}): boolean {
	return params.senderAuthorizedByConfig || params.senderIsTelegramAdmin
}

export function formatHistoryActionRu(action: ModerationHistoryAction): string {
	switch (action) {
		case "warn":
			return "варн"
		case "unwarn":
			return "снят варн"
		case "mute":
			return "мут"
		case "unmute":
			return "снят мут"
		case "ban":
			return "бан"
		case "unban":
			return "разбан"
		case "delete":
			return "удаление"
	}
}

export function formatParticipantRoleRu(role: string | undefined): string {
	switch (role) {
		case "creator":
			return "владелец"
		case "admin":
			return "администратор"
		case "member":
			return "участник"
		case "restricted":
			return "ограничен"
		case "banned":
			return "забанен"
		case "left":
			return "покинул чат"
		case "not_participant":
			return "не в чате"
		default:
			return "неизвестно"
	}
}
