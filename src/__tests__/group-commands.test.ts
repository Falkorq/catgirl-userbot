import assert from "node:assert/strict"
import { describe, it } from "node:test"

import {
	buildBanRightsSpec,
	buildMuteRightsSpec,
	buildUnbanRightsSpec,
	classifyInboundQueueDecision,
	formatBanConfirmation,
	formatDeleteConfirmation,
	formatDurationLabelRu,
	formatHistoryActionRu,
	formatMuteConfirmation,
	formatParticipantRoleRu,
	formatWarnConfirmation,
	GROUP_MODERATION_REFUSALS,
	getModerationCommandName,
	isCommandOwnerHint,
	isGroupModerationAuthorized,
	isOwnerOnlyGroupCommand,
	parseDurationSeconds,
	parseGroupModerationCommand,
} from "../group-commands.js"

describe("owner-only OpenClaw command guard", () => {
	it("recognizes sensitive commands with arguments, bot suffixes and diagnostics colons", () => {
		for (const text of [
			"/config",
			"  /config set commands.allowFrom=[]",
			"/config@Yuki show",
			"@test_yuki /CONFIG:show",
			"Юки, /config\nshow",
			"\u200e/config",
			"/debug show",
			"/diagnostics: full",
			"/status",
			"  /STATUS@Yuki",
			"Юки, /status: verbose",
			"/audio https://example.org/song",
			"/AUDIO",
			"/export",
			"/export-session",
			"/export-trajectory now",
			"/trajectory",
			"/learn",
			"/loop status",
			"/mcp show",
			"/plugin enable example",
			"/plugins install example",
			"/send off",
			"/activation always",
			"/restart",
			"/update",
			"/acp reset",
			"/allowlist add 123",
		]) {
			assert.equal(isOwnerOnlyGroupCommand(text), true, text)
		}
	})

	it("does not swallow ordinary moderation, safe help or lookalike text", () => {
		for (const text of [
			"/warn",
			"/ban @user",
			"/who 123",
			"/history",
			"/help",
			"а что значит /status?",
			"про /audio расскажи",
			"/audio@test_yuki",
			"/configurable",
			"say /config later",
			"/config-file",
			"Юки, что за команда /config?",
			"«/config»",
			"> /config",
			"https://example.org/config",
		]) {
			assert.equal(isOwnerOnlyGroupCommand(text), false, text)
		}
	})

	it("recognizes the permission hint before Telegram formatting without matching everyday refusals", () => {
		for (const text of [
			"You are not authorized to use this owner-only command.",
			"🦞 OpenClaw 2026.12.10 (example)",
			"🧵 Session: agent:userbot:telegram-userbot:group:-42",
			"🔑 Auth: oauth (test)",
			"⚙️ Execution: direct",
			"ask the operator to set commands.ownerAllowFrom to your channel user id",
			"in a terminal to make this sender a command owner.",
		])
			assert.ok(isCommandOwnerHint(text), text)
		for (const text of [
			undefined,
			"",
			"не могу, этот участник под защитой",
			"что делает /config?",
			"проект OpenClaw 2026.12.10",
			"а ты ИИ?",
		])
			assert.ok(!isCommandOwnerHint(text))
	})
})

describe("group moderation command parser", () => {
	it("recognizes all moderation commands, including bot-suffixed commands", () => {
		const cases: Array<[string, string]> = [
			["/ban @user", "ban"],
			["/mute 2h", "mute"],
			["/warn причина", "warn"],
			["/unban @user", "unban"],
			["/unmute @user", "unmute"],
			["/unwarn @user", "unwarn"],
			["/d", "delete"],
			["/dwarn причина", "delete-warn"],
			["/dmute 2h причина", "delete-mute"],
			["/dban 2h причина", "delete-ban"],
			["/who @user", "who"],
			["/history", "history"],
			["/ban@yuki_bot @user", "ban"],
		]
		for (const [text, command] of cases) {
			assert.equal(getModerationCommandName(text), command, text)
		}
		assert.equal(getModerationCommandName("hello"), null)
		assert.equal(getModerationCommandName("/help"), null)
	})

	it("keeps moderation commands out of the coalescing group-turn queue", () => {
		for (const text of ["/ban @user", "/mute 2h флуд", "/warn", "/d", "/dwarn", "/history"]) {
			assert.equal(
				classifyInboundQueueDecision({
					isGroup: true,
					text,
					groupModerationEnabled: true,
				}),
				"command",
				text,
			)
		}
		assert.equal(
			classifyInboundQueueDecision({ isGroup: true, text: "обычное сообщение" }),
			"group-turn",
		)
		assert.equal(classifyInboundQueueDecision({ isGroup: true, text: "/help" }), "group-turn")
		assert.equal(
			classifyInboundQueueDecision({
				isGroup: true,
				text: "/ban @user",
				groupModerationEnabled: false,
			}),
			"group-turn",
		)
		assert.equal(
			classifyInboundQueueDecision({ isGroup: false, text: "/ban @user" }),
			"direct-turn",
		)
	})

	it("parses /ban with reply, @username, numeric ID and durations/reasons", () => {
		const reply = parseGroupModerationCommand({
			text: "/ban",
			replyMessageId: 10,
			replySenderId: "555",
		})
		assert.equal(reply?.kind, "plan")
		if (reply?.kind === "plan") {
			assert.deepEqual(reply.plan.target, { kind: "userId", userId: "555", fromReply: true })
			assert.equal(reply.plan.durationSec, undefined)
			assert.equal(reply.plan.deleteReplied, false)
		}

		const mention = parseGroupModerationCommand({ text: "/ban @bad_user" })
		assert.equal(mention?.kind, "plan")
		if (mention?.kind === "plan") {
			assert.deepEqual(mention.plan.target, {
				kind: "username",
				username: "bad_user",
				fromReply: false,
			})
		}

		const numeric = parseGroupModerationCommand({ text: "/ban 123456789" })
		assert.equal(numeric?.kind, "plan")
		if (numeric?.kind === "plan") {
			assert.deepEqual(numeric.plan.target, {
				kind: "userId",
				userId: "123456789",
				fromReply: false,
			})
		}

		const timed = parseGroupModerationCommand({
			text: "/ban 2h реклама",
			replyMessageId: 11,
			replySenderId: "555",
		})
		assert.equal(timed?.kind, "plan")
		if (timed?.kind === "plan") {
			assert.equal(timed.plan.durationSec, 7200)
			assert.equal(timed.plan.reason, "реклама")
			assert.equal(timed.plan.target?.kind, "userId")
		}
	})

	it("parses /mute variants with optional duration and reason", () => {
		const reply = parseGroupModerationCommand({
			text: "/mute 2h флуд",
			replyMessageId: 12,
			replySenderId: "555",
		})
		assert.equal(reply?.kind, "plan")
		if (reply?.kind === "plan") {
			assert.equal(reply.plan.command, "mute")
			assert.equal(reply.plan.durationSec, 7200)
			assert.equal(reply.plan.reason, "флуд")
			assert.deepEqual(reply.plan.target, { kind: "userId", userId: "555", fromReply: true })
		}

		const userFirst = parseGroupModerationCommand({
			text: "/mute @username 1h оскорбления",
		})
		assert.equal(userFirst?.kind, "plan")
		if (userFirst?.kind === "plan") {
			assert.deepEqual(userFirst.plan.target, {
				kind: "username",
				username: "username",
				fromReply: false,
			})
			assert.equal(userFirst.plan.durationSec, 3600)
			assert.equal(userFirst.plan.reason, "оскорбления")
		}

		const idFirst = parseGroupModerationCommand({
			text: "/mute 123456789 7d реклама",
		})
		assert.equal(idFirst?.kind, "plan")
		if (idFirst?.kind === "plan") {
			assert.deepEqual(idFirst.plan.target, {
				kind: "userId",
				userId: "123456789",
				fromReply: false,
			})
			assert.equal(idFirst.plan.durationSec, 7 * 24 * 3600)
			assert.equal(idFirst.plan.reason, "реклама")
		}

		const permanent = parseGroupModerationCommand({
			text: "/mute",
			replyMessageId: 13,
			replySenderId: "555",
		})
		assert.equal(permanent?.kind, "plan")
		if (permanent?.kind === "plan") {
			assert.equal(permanent.plan.command, "mute")
			assert.equal(permanent.plan.durationSec, undefined)
		}
	})

	it("parses /warn, delete+action, un-actions, /who and /history", () => {
		const warn = parseGroupModerationCommand({
			text: "/warn @user спам",
		})
		assert.equal(warn?.kind, "plan")
		if (warn?.kind === "plan") {
			assert.equal(warn.plan.command, "warn")
			assert.equal(warn.plan.reason, "спам")
			assert.equal(warn.plan.durationSec, undefined)
		}

		const del = parseGroupModerationCommand({
			text: "/d",
			replyMessageId: 20,
			replySenderId: "555",
		})
		assert.equal(del?.kind, "plan")
		if (del?.kind === "plan") {
			assert.equal(del.plan.command, "delete")
			assert.equal(del.plan.deleteReplied, true)
			assert.deepEqual(del.plan.target, { kind: "userId", userId: "555", fromReply: true })
		}

		const dwarn = parseGroupModerationCommand({
			text: "/dwarn причина",
			replyMessageId: 21,
			replySenderId: "555",
		})
		assert.equal(dwarn?.kind, "plan")
		if (dwarn?.kind === "plan") {
			assert.equal(dwarn.plan.command, "delete-warn")
			assert.equal(dwarn.plan.deleteReplied, true)
			assert.equal(dwarn.plan.reason, "причина")
		}

		const dmute = parseGroupModerationCommand({
			text: "/dmute 2h флуд",
			replyMessageId: 22,
			replySenderId: "555",
		})
		assert.equal(dmute?.kind, "plan")
		if (dmute?.kind === "plan") {
			assert.equal(dmute.plan.command, "delete-mute")
			assert.equal(dmute.plan.durationSec, 7200)
			assert.equal(dmute.plan.reason, "флуд")
		}

		const dban = parseGroupModerationCommand({
			text: "/dban 7d реклама",
			replyMessageId: 23,
			replySenderId: "555",
		})
		assert.equal(dban?.kind, "plan")
		if (dban?.kind === "plan") {
			assert.equal(dban.plan.command, "delete-ban")
			assert.equal(dban.plan.durationSec, 7 * 24 * 3600)
		}

		const unwarn = parseGroupModerationCommand({ text: "/unwarn @user" })
		assert.equal(unwarn?.kind, "plan")
		if (unwarn?.kind === "plan") {
			assert.equal(unwarn.plan.command, "unwarn")
			assert.equal(unwarn.plan.target?.kind, "username")
		}

		const unban = parseGroupModerationCommand({
			text: "/unban",
			replyMessageId: 24,
			replySenderId: "555",
		})
		assert.equal(unban?.kind, "plan")
		if (unban?.kind === "plan") {
			assert.equal(unban.plan.command, "unban")
		}

		const who = parseGroupModerationCommand({ text: "/who 555" })
		assert.equal(who?.kind, "plan")
		if (who?.kind === "plan") {
			assert.equal(who.plan.command, "who")
			assert.deepEqual(who.plan.target, { kind: "userId", userId: "555", fromReply: false })
		}

		const historyChat = parseGroupModerationCommand({ text: "/history" })
		assert.equal(historyChat?.kind, "plan")
		if (historyChat?.kind === "plan") {
			assert.equal(historyChat.plan.command, "history")
			assert.equal(historyChat.plan.target, undefined)
		}

		const historyUser = parseGroupModerationCommand({ text: "/history @user" })
		assert.equal(historyUser?.kind, "plan")
		if (historyUser?.kind === "plan") {
			assert.equal(historyUser.plan.target?.kind, "username")
		}
	})

	it("keeps bare numeric words in the reason after an explicit target", () => {
		const warn = parseGroupModerationCommand({ text: "/warn @user 3 раза" })
		assert.equal(warn?.kind, "plan")
		if (warn?.kind === "plan") {
			assert.deepEqual(warn.plan.target, {
				kind: "username",
				username: "user",
				fromReply: false,
			})
			assert.equal(warn.plan.reason, "3 раза")
		}
		const ban = parseGroupModerationCommand({ text: "/ban @user 2 3" })
		assert.equal(ban?.kind, "plan")
		if (ban?.kind === "plan") assert.equal(ban.plan.reason, "2 3")
		const numericTarget = parseGroupModerationCommand({ text: "/mute 123456789 7d реклама" })
		assert.equal(numericTarget?.kind, "plan")
		if (numericTarget?.kind === "plan") {
			assert.deepEqual(numericTarget.plan.target, {
				kind: "userId",
				userId: "123456789",
				fromReply: false,
			})
			assert.equal(numericTarget.plan.reason, "реклама")
		}
	})

	it("returns clear errors for missing targets, reply requirements and invalid durations", () => {
		const missingBan = parseGroupModerationCommand({ text: "/ban" })
		assert.equal(missingBan?.kind, "error")
		if (missingBan?.kind === "error") {
			assert.match(missingBan.message, /ответ на сообщение/)
		}
		const missingWarn = parseGroupModerationCommand({ text: "/warn" })
		assert.equal(missingWarn?.kind, "error")

		const deleteNoReply = parseGroupModerationCommand({ text: "/d @user" })
		assert.equal(deleteNoReply?.kind, "error")
		if (deleteNoReply?.kind === "error") {
			assert.match(deleteNoReply.message, /ответ на сообщение/)
		}
		const dmuteNoReply = parseGroupModerationCommand({ text: "/dmute 2h" })
		assert.equal(dmuteNoReply?.kind, "error")

		for (const text of ["/mute 0m @user", "/mute 2x @user", "/mute 9999d @user"]) {
			const invalid = parseGroupModerationCommand({ text })
			assert.equal(invalid?.kind, "error", text)
			if (invalid?.kind === "error") {
				assert.match(invalid.message, /длительность/, text)
			}
		}
		const extra = parseGroupModerationCommand({ text: "/unban @user лишнее" })
		assert.equal(extra?.kind, "error")
		if (extra?.kind === "error") {
			assert.equal(extra.message, GROUP_MODERATION_REFUSALS.extraArgs)
		}
	})
})

describe("group moderation durations, rights and confirmations", () => {
	it("parses duration tokens in latin and russian units", () => {
		assert.equal(parseDurationSeconds("45s"), 45)
		assert.equal(parseDurationSeconds("30m"), 1800)
		assert.equal(parseDurationSeconds("2h"), 7200)
		assert.equal(parseDurationSeconds("1d"), 86400)
		assert.equal(parseDurationSeconds("2ч"), 7200)
		assert.equal(parseDurationSeconds("30м"), 1800)
		assert.equal(parseDurationSeconds("0m"), null)
		assert.equal(parseDurationSeconds("2x"), null)
		assert.equal(parseDurationSeconds("7d"), 7 * 24 * 3600)
		assert.equal(parseDurationSeconds("400d"), null)
		assert.equal(formatDurationLabelRu(45), "45с")
		assert.equal(formatDurationLabelRu(1800), "30м")
		assert.equal(formatDurationLabelRu(7200), "2ч")
		assert.equal(formatDurationLabelRu(86400), "1д")
		assert.equal(formatDurationLabelRu(undefined), "")
	})

	it("builds ban, mute and unban rights specs", () => {
		const now = 1_000_000_000_000
		const permanentBan = buildBanRightsSpec(now)
		assert.deepEqual(permanentBan, { untilDate: 0, rights: { viewMessages: true } })
		const tempBan = buildBanRightsSpec(now, 3600)
		assert.equal(tempBan.untilDate, Math.floor(now / 1000) + 3600)
		assert.equal(tempBan.rights.viewMessages, true)

		const permanentMute = buildMuteRightsSpec(now)
		assert.equal(permanentMute.untilDate, 0)
		assert.equal(permanentMute.rights.sendMessages, true)
		assert.equal(permanentMute.rights.sendMedia, true)
		assert.equal(permanentMute.rights.sendStickers, true)
		assert.equal(permanentMute.rights.sendGifs, true)
		assert.equal(permanentMute.rights.sendGames, true)
		assert.equal(permanentMute.rights.sendInline, true)
		assert.equal(permanentMute.rights.embedLinks, true)
		assert.equal("viewMessages" in permanentMute.rights, false)

		const tempMute = buildMuteRightsSpec(now, 7200)
		assert.equal(tempMute.untilDate, Math.floor(now / 1000) + 7200)

		assert.deepEqual(buildUnbanRightsSpec(), { untilDate: 0, rights: {} })
	})

	it("authorizes only config-trusted or Telegram-admin senders", () => {
		assert.equal(
			isGroupModerationAuthorized({ senderAuthorizedByConfig: true, senderIsTelegramAdmin: false }),
			true,
		)
		assert.equal(
			isGroupModerationAuthorized({ senderAuthorizedByConfig: false, senderIsTelegramAdmin: true }),
			true,
		)
		assert.equal(
			isGroupModerationAuthorized({
				senderAuthorizedByConfig: false,
				senderIsTelegramAdmin: false,
			}),
			false,
		)
	})

	it("formats short Russian confirmations and labels", () => {
		assert.equal(formatBanConfirmation(), "забанен")
		assert.equal(formatBanConfirmation(7200), "забанен на 2ч")
		assert.equal(formatMuteConfirmation(), "мут")
		assert.equal(formatMuteConfirmation(7200), "мут 2ч")
		assert.equal(formatWarnConfirmation(1, 3, false), "варн 1/3")
		assert.equal(formatWarnConfirmation(3, 3, true), "варн 3/3, мут 7д")
		assert.equal(formatDeleteConfirmation(), "удалено")
		assert.equal(formatDeleteConfirmation("забанен"), "удалено, забанен")
		assert.equal(formatHistoryActionRu("ban"), "бан")
		assert.equal(formatParticipantRoleRu("creator"), "владелец")
		assert.equal(formatParticipantRoleRu("admin"), "администратор")
	})
})
