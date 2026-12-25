import {
	GROUP_MODERATION_REFUSALS,
	getModerationCommandName,
	isCommandForAnotherAccount,
	parseGroupModerationCommand,
} from "./group-commands.js"

type RoomCommand = {
	text: string
	/** The exact group's policy, without merged wildcard or alias settings. */
	policy?: { silentSelfWarn?: boolean; ignoredBotCommands?: readonly string[] }
	selfId?: string
	selfUsername?: string
	/** Only use the verified local parent, never a quoted name or a forwarded header. */
	replySenderId?: string
	replyOut?: boolean
	replyMessageId?: number
}

/** Routing only. A false result still goes through all normal command and permission checks. */
export function ignoreRoomCommand(input: RoomCommand): boolean {
	const { text, policy, selfId, selfUsername, replySenderId, replyMessageId, replyOut } = input
	const defaultIgnored = new Set(["status", "audio"])
	if (!policy) return false
	const token = /^\/([a-z0-9_]{1,32})(?:@([a-z0-9_]+))?(?=\s|$)/iu.exec(text.trimStart())
	if (!token) return false
	const name = token[1].toLowerCase()
	if (name !== "warn") {
		// An explicit addressee is handled independently by the gateway. A
		// room's list of third-party commands must not disable moderation.
		return (
			!token[2] &&
			!getModerationCommandName(text) &&
			(defaultIgnored.has(name) ||
				(Array.isArray(policy.ignoredBotCommands) &&
					policy.ignoredBotCommands.some((c) => typeof c === "string" && c.toLowerCase() === name)))
		)
	}
	if (policy.silentSelfWarn !== true || isCommandForAnotherAccount(text, selfUsername)) return false
	const parsed = parseGroupModerationCommand({ text, replyMessageId, replySenderId })
	if (!parsed) return false
	const verifiedId = !!selfId && /^[1-9]\d*$/u.test(selfId)
	if (parsed.kind === "plan") {
		const target = parsed.plan.target
		if (!target) return false
		if (target.kind === "username")
			return target.username.toLowerCase() === selfUsername?.replace(/^@/, "").toLowerCase()
		if (!target.fromReply) return verifiedId && target.userId === selfId
	} else if (parsed.message !== GROUP_MODERATION_REFUSALS.missingTarget) return false
	// An outgoing message may have no sender ID. Never let this fallback
	// override an explicit target or a known different author.
	if (replySenderId && verifiedId) return replySenderId === selfId
	return replyOut === true && (!replySenderId || /^[1-9]\d*$/u.test(replySenderId))
}

export const OPENCLAW_INTERNAL_COMMANDS = new Set([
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
	"help",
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

export function isBlockedOpenClawCommand(input: {
	text: string
	isGroup: boolean
	isOwner: boolean
	selfUsername?: string
}): boolean {
	const token =
		/^(?:(?:@[a-z0-9_]+|юки|yuki)[\s,:]+)*\/([a-z0-9_-]{1,32})(?:@([a-z0-9_]+))?(?=@|\s|:|$)/iu.exec(
			input.text.trimStart(),
		)
	if (!token) return false
	if (getModerationCommandName(input.text)) return false
	if (token[2]) {
		const self = input.selfUsername?.replace(/^@/, "").toLowerCase()
		if (!self || token[2].toLowerCase() !== self) return false
	}
	const name = token[1].toLowerCase()
	if (!OPENCLAW_INTERNAL_COMMANDS.has(name)) return false
	return input.isGroup ? true : !input.isOwner
}

// A reply about the layout of our previous warning is not a new offense.
// Never emit an Iris trigger against the person suggesting the edit.
export function isWarnFormattingRequest(text: string, ownReply?: string) {
	if (!ownReply || !/^(?:[!/.+]?варн|\/warn)(?=$|\s)/iu.test(ownReply.trim())) return false
	const s = text.toLowerCase().replace(/ё/gu, "е").replace(/\s+/gu, " ").trim()
	return (
		s.length <= 180 &&
		!/@|https?:|\/(?:warn|mute|ban)|(?:другому|следующему|еще один|новый варн)/u.test(s) &&
		/(?:с (?:новой|другой) строк|на (?:новой|отдельной|второй|следующей) строк|перенос строк|причин\p{L}*.{0,30}(?:ниже|строк|отдельно)|(?:поменяй|исправь|поправь|измени|переделай).{0,20}(?:формат|оформление|разметку)|^(?:давай )?(?:заново|повтори|переделай)[!. ]*$)/u.test(
			s,
		)
	)
}
