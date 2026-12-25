import { AsyncLocalStorage } from "node:async_hooks"
import type { createBanNotice } from "./ban-term.js"
import { chatIdsMatch, isGroupChatAllowed, type PluginConfig } from "./config.js"
import { parseDurationSeconds } from "./group-commands.js"
import type { GroupOperation } from "./group-operations.js"
import type { LinkedReply } from "./link-receipt.js"
import {
	isGroupModerationEnabled,
	type ModerationToolContextLike,
	readModerationChatArg,
} from "./moderation.js"
import type { CleanupResult } from "./spam-cleanup.js"
import { parseTelegramTarget } from "./targets.js"

// Keep live dispatch metadata separate from model-provided tool arguments and message text.
export const moderationTurn = new AsyncLocalStorage<{
	chatId?: string
	senderId: string
	disabled: boolean
	chatOnly?: boolean
	noResearch?: boolean
	maxSpawns?: number
	spawnCount?: number
	requestedVideo?: boolean
	acknowledgment?: boolean
	groupOperation?: GroupOperation
	stickerIntent?: "requested" | "unclear" | "model"
	commentReplyId?: number
	accountId?: string
	linkedReply?: LinkedReply
	banNotice?: ReturnType<typeof createBanNotice>
	afterBan?: (target: string, fresh: boolean) => Promise<CleanupResult | undefined>
}>()

/** Telegram message IDs are local to their peer. Never carry a comment into a DM or a relay. */
export function commentReplyFor(chatId: string, accountId?: string | null): number | undefined {
	const turn = moderationTurn.getStore()
	if (!turn?.commentReplyId || !turn.chatId || !chatId.startsWith("-")) return
	if (accountId && turn.accountId !== accountId) return
	if (chatId === turn.chatId) return turn.commentReplyId
}

// An acknowledgment can continue a lookup. It never authorizes a Telegram write.
export function guardAcknowledgment(action: string) {
	if (!moderationTurn.getStore()?.acknowledgment) return
	if (
		/^(?:help|read|search|search-messages|channel-list|channel-info|emoji-list|reactions|sticker-search|get-(?:user|user-info|user-profile|chat|chat-info|messages|message|history|my-role|admin-log|profile)|resolve-username)$/.test(
			action,
		)
	)
		return
	throw new Error(
		"A short acknowledgment cannot authorize a Telegram write. Reply in the current conversation.",
	)
}

const writes = new Set([
	"warn",
	"clear-warn",
	"ban-user",
	"timed-ban-user",
	"unban-user",
	"kick-user",
	"mute-user",
	"unmute-user",
	"delete-message",
])

export function assertModerationTurn(
	config: PluginConfig,
	action: string,
	args: Record<string, unknown>,
	context?: ModerationToolContextLike,
): void {
	if (!writes.has(action)) return
	const live = moderationTurn.getStore()
	if (live?.disabled) throw new Error("Moderation disabled for this turn.")
	const target = parseTelegramTarget(readModerationChatArg(args) ?? "")
	const sourceGroups = [
		live?.chatId,
		context?.sessionKey?.match(/(?:^|:)group:(-\d+)(?=:|$)/i)?.[1],
	]
	for (const source of [
		context?.deliveryContext?.to,
		context?.nativeChannelId,
		context?.channelId,
	]) {
		const parsed = source && parseTelegramTarget(source)
		if (parsed && parsed.chatType === "group" && /^-\d+$/.test(parsed.chatId))
			sourceGroups.push(parsed.chatId)
	}
	if (
		action === "delete-message" &&
		!sourceGroups.some(Boolean) &&
		target?.chatType === "direct" &&
		/^\d+$/.test(target.chatId)
	)
		return
	if (target?.chatType !== "group" || !/^-\d+$/.test(target.chatId))
		throw new Error("Moderation requires a numeric group chatId.")
	const allowed = (id: string) =>
		isGroupChatAllowed(config, id) && isGroupModerationEnabled(config, id)
	if (!allowed(target.chatId)) throw new Error("Moderation disabled in the requested group.")
	for (const id of sourceGroups) {
		if (id && (!allowed(id) || !chatIdsMatch(id, target.chatId)))
			throw new Error("Moderation is limited to the current enabled group.")
	}
}

/** Free-form timeouts never silently become permanent. */
export function toolDuration(args: Record<string, unknown>): number {
	const duration = typeof args.duration === "string" ? parseDurationSeconds(args.duration) : null
	if (
		!duration ||
		duration < 60 ||
		duration > 365 * 86400 ||
		[
			"untilDate",
			"until",
			"durationSec",
			"durationSeconds",
			"seconds",
			"minutes",
			"hours",
			"days",
		].some((key) => key in args)
	) {
		throw new Error(
			"Specify a single duration between 1m and 365d, for example duration=2h. Clarify an ambiguous duration.",
		)
	}
	return duration
}

export const restrictionHelp =
	"Staff only, confirm=true. mute-user or timed-ban-user requires numeric chatId and userId, and duration such as 30m, 2h, 7d (1m–365d). unmute-user takes chatId and userId only. Never substitute a ban for a mute or a permanent ban for a timed one."
