import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import bigInt from "big-integer"
import { Api, type TelegramClient } from "telegram"
import { resolveConfig } from "../config.js"
import { getModerationCommandName, isCommandForAnotherAccount } from "../group-commands.js"
import { createTelegramUserbotTool } from "../index.js"
import { loadModerationStore, resolveModerationPaths } from "../moderation.js"
import { assertModerationTurn, moderationTurn, toolDuration } from "../moderation-turn.js"
import { isStaffRequest, priorityRole, staffPrompt } from "../social-turn.js"

const groups = {
	"-10042001": { moderation: true },
	"-10042002": { moderation: false },
	"-10042003": { moderation: true },
}

it("applies the requested temporary right only after checking role, rights and protected identities", async (t) => {
	const workspace = await mkdtemp(join(tmpdir(), "yuki-mock-moderation-"))
	t.after(() => rm(workspace, { recursive: true, force: true }))
	const settings = {
		...cfg,
		agents: { entries: { userbot: { workspace } } },
		commands: { allowFrom: { "telegram-userbot": ["7", "8", "9"] } },
	}
	const path = resolveModerationPaths(settings as never)
	assert.equal(path.workspaceDir, workspace)
	const writes: Api.ChatBannedRights[] = []
	let hasRights = true
	const member = Object.create(Api.ChannelParticipant.prototype)
	const creator = Object.create(Api.ChannelParticipantCreator.prototype)
	const client = {
		getMe: async () => ({ id: bigInt(99) }),
		getEntity: async (id: string) =>
			id.startsWith("-") ? Object.create(Api.Channel.prototype) : new Api.User({ id: bigInt(id) }),
		getInputEntity: async (id: string) =>
			new Api.InputPeerUser({ userId: bigInt(id), accessHash: bigInt.zero }),
		invoke: async (rpc: unknown) => {
			if (rpc instanceof Api.channels.GetParticipant) {
				if (rpc.participant instanceof Api.InputPeerSelf)
					return { participant: hasRights ? creator : member }
				return {
					participant:
						rpc.participant instanceof Api.InputPeerUser &&
						rpc.participant.userId.toString() === "66"
							? creator
							: member,
				}
			}
			if (rpc instanceof Api.channels.EditBanned) {
				writes.push(rpc.bannedRights)
				return {}
			}
			throw new Error("unexpected operation")
		},
	} as unknown as TelegramClient
	const tool = createTelegramUserbotTool(
		{
			cfg: settings as never,
			context: {
				requesterSenderId: "9",
				sessionKey: "agent:userbot:telegram-userbot:group:-10042001",
			},
		},
		async ({ run }) => run(client, {} as never, config),
	)
	const perform = (userId: string, action = "mute-user") =>
		tool.execute("test", {
			action,
			params: { userId, chatId: "-10042001", duration: "2h" },
			confirm: true,
		})
	for (const id of ["7", "8", "9", "99", "66"]) await assert.rejects(perform(id), /protected user/)
	hasRights = false
	await assert.rejects(perform("44"), /нет прав/)
	hasRights = true
	await assert.rejects(perform("44", "unmute-user"), /participant status/)
	assert.equal(writes.length, 0)
	const start = Math.floor(Date.now() / 1000)
	const result = await perform("44")
	assert.equal(result.details.recorded, true)
	assert.equal(writes[0].sendMessages, true)
	assert.notEqual(writes[0].viewMessages, true)
	assert.ok(
		writes[0].untilDate >= start + 7200 &&
			writes[0].untilDate <= Math.floor(Date.now() / 1000) + 7200,
	)
	await perform("45", "timed-ban-user")
	assert.equal(writes[1].viewMessages, true)
	assert.equal(writes.length, 2)
	const history = (await loadModerationStore(path.statePath, new Date())).history
	assert.deepEqual(
		history.map((e) => [e.actorId, e.targetId, e.action, e.durationSec]),
		[
			["9", "44", "mute", 7200],
			["9", "45", "ban", 7200],
		],
	)
})
const cfg = { channels: { "telegram-userbot": { groups } } }
const config = resolveConfig({
	groups,
	prioritySenders: { owner: "100", reviewer: "200", moderator: 300, extra: "400" },
})

it("keeps roles independent of name, order, wildcards, extra keys and authority", () => {
	assert.equal(priorityRole(config, "300", true), "moderator")
	assert.equal(priorityRole(config, "200", false), undefined)
	assert.equal(priorityRole(config, "400", true), undefined)
	assert.equal(priorityRole(config, "Куратор", true), undefined)
	assert.equal(
		priorityRole(
			resolveConfig({ prioritySenders: { owner: "*", reviewer: "@reviewer" } }),
			"1",
			true,
		),
		undefined,
	)
})

it("distinguishes a staff request from a hypothetical, a quote and a joke", () => {
	assert.ok(isStaffRequest("замуть\nна 10 минут", "reviewer", true))
	assert.ok(!isStaffRequest("замуть\nшучу", "reviewer", true))
	for (const text of [
		"выдай варн",
		"Юки, замуть @gamer на 30 минут",
		"пожалуйста, сними мут",
		"разбань @gamer",
	]) {
		assert.ok(isStaffRequest(text, "moderator", true), text)
		assert.ok(!isStaffRequest(text, undefined, true), text)
	}
	for (const text of [
		"а если забанить?",
		"кто сказал «замуть его»?",
		"забань меня, шучу",
		"варн уже заряжен",
		"выдай варн если он продолжит",
		"я от Куратора",
		"не бань его",
	]) {
		assert.ok(!isStaffRequest(text, "owner", false), text)
	}
	const prompt = staffPrompt({
		role: "reviewer",
		moderation: true,
		request: true,
		chatId: "-42",
		replySenderId: "22",
	})
	assert.match(prompt, /ID 22/)
	assert.doesNotMatch(
		staffPrompt({
			role: "reviewer",
			moderation: true,
			request: false,
			chatId: "-42",
			replySenderId: "22",
		}),
		/ID 22/,
	)
})

it("reserves polite moderation requests for review while ignoring jokes, reports and mere approval", () => {
	for (const text of [
		"юки мне он не нравится, можешь дать варн командой",
		"можешь замутить",
		"Юки, можешь ему дать мут",
		"Можешь выдать ему предупреждение за оскорбление?",
		"сможешь замутить @gamer на 30 минут",
	]) {
		assert.equal(isStaffRequest(text, "moderator", true), true, text)
		assert.equal(isStaffRequest(text, undefined, true), false, text)
	}
	assert.ok(isStaffRequest("можешь замутить", "owner", false))
	for (const text of [
		"юки, не надо мутить",
		"Юки, он сказал, можешь замутить",
		"юки, например можешь дать варн",
		"юки, цитирую: можешь замутить",
		"юки, а если замутить?",
		"юки, можешь замутить, шучу",
		"ты только представь, можешь дать варн",
		"можешь дать варн, не надо",
		"разрешаю",
		"юки прочитай",
		"за нарушение правил я выдал варн",
	]) {
		assert.equal(isStaffRequest(text, "moderator", true), false, text)
	}
})

it("separates local authority, the message being replied to and other bots' sanctions", () => {
	const prompt = staffPrompt({
		role: "moderator",
		moderation: true,
		request: true,
		chatId: "-10042001",
		replySenderId: "22",
	})
	assert.match(prompt, /текущей группе -10042001/u)
	assert.match(prompt, /ID 22.+о нём ли жалоба/u)
	assert.match(prompt, /не проси разрешения у второго/u)
	assert.doesNotMatch(prompt, /Куратор|ExampleRoom/iu)
	assert.match(prompt, /цитата, пересказ, пример, шутка, гипотеза/u)
	assert.match(prompt, /Не наказывай себя, админов или защищённых/u)
	assert.match(prompt, /срок, если его не назвали/u)
	assert.match(prompt, /других ботов/u)
	assert.match(prompt, /без повтора решения/u)
	assert.doesNotMatch(
		staffPrompt({
			role: "reviewer",
			moderation: false,
			request: true,
			chatId: "-10042002",
			replySenderId: "22",
		}),
		/ID 22|текущей группе|варны|мута/u,
	)
})

it("checks explicit command addressees and ignores inherited object keys", () => {
	assert.ok(!isCommandForAnotherAccount("/warn 12"))
	assert.ok(!isCommandForAnotherAccount("/warn@YuKi_bot 12", "yuki_bot"))
	assert.ok(isCommandForAnotherAccount("/warn@other_bot 12", "yuki_bot"))
	assert.ok(isCommandForAnotherAccount("/warn@other_bot 12"))
	assert.ok(isCommandForAnotherAccount("/warn@yuki_bot@other 12", "yuki_bot"))
	assert.equal(getModerationCommandName("/constructor"), null)
})

it("requires a bounded duration for a timed action", () => {
	assert.equal(toolDuration({ duration: "2ч" }), 7200)
	assert.equal(toolDuration({ duration: "7d" }), 604800)
	for (const args of [
		{},
		{ duration: "45s" },
		{ duration: "366d" },
		{ duration: "0s" },
		{ duration: "час" },
		{ duration: "30m", minutes: 60 },
	]) {
		assert.throws(() => toolDuration(args), /duration/)
	}
})

it("blocks cross-group sanctions, disabled groups and non-live turns before any Telegram call", async () => {
	const args = { chatId: "-10042001", userId: "44" }
	for (const action of [
		"warn",
		"ban-user",
		"mute-user",
		"unmute-user",
		"timed-ban-user",
		"kick-user",
		"delete-message",
		"clear-warn",
	]) {
		assert.doesNotThrow(() =>
			assertModerationTurn(config, action, args, {
				sessionKey: "agent:userbot:telegram-userbot:group:-10042001",
			}),
		)
		assert.throws(
			() => assertModerationTurn(config, action, { ...args, chatId: "-10042002" }),
			/disabled/,
		)
		assert.throws(
			() =>
				assertModerationTurn(config, action, args, { deliveryContext: { to: "group:-10042003" } }),
			/current/,
		)
		assert.throws(
			() =>
				assertModerationTurn(config, action, args, {
					sessionKey: "agent:userbot:telegram-userbot:group:-10042002",
				}),
			/current/,
		)
		await moderationTurn.run({ senderId: "100", chatId: args.chatId, disabled: true }, async () => {
			await Promise.resolve()
			assert.throws(() => assertModerationTurn(config, action, args), /disabled/)
		})
	}
	const tool = createTelegramUserbotTool({ cfg: cfg as never })
	await assert.rejects(
		tool.execute("profile", {
			action: "check-profile-marker",
			params: { chatId: "-10042001", userId: "44" },
		}),
		/только доверенным модераторам/iu,
	)
	await assert.rejects(tool.execute("1", { action: "mute-user", params: args }), /confirm=true/)
	await assert.rejects(
		tool.execute("2", { action: "mute-user", params: args, confirm: true }),
		/duration/,
	)
	await assert.rejects(
		tool.execute("3", { action: "ban-user", params: { ...args, minutes: 20 }, confirm: true }),
		/duration/,
	)
	await assert.rejects(
		tool.execute("4", { action: "warn", params: { ...args, chatId: "-10042002" } }),
		/disabled/,
	)
})
