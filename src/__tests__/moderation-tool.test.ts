import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it, type TestContext } from "node:test"
import bigInt from "big-integer"
import { Api, type TelegramClient } from "telegram"
import { resolveConfig } from "../config.js"
import { GROUP_MODERATION_REFUSALS } from "../group-commands.js"
import { createTelegramUserbotTool, handleGroupModerationCommand } from "../index.js"
import {
	appendModerationHistory,
	loadModerationStore,
	resolveModerationPaths,
	updateModerationStore,
} from "../moderation.js"
import { moderationTurn } from "../moderation-turn.js"

const channel = "telegram-userbot"
const room = "-10042001"
const owner = "7"
const selfId = "99"
const at = Math.floor(Date.now() / 1000)
let accountCounter = 0

type FakeRole = "member" | "restricted" | "banned" | "left"
type FakeUser = {
	id: string
	role: FakeRole
	username?: string
	until?: number
}
type FakeMessage = {
	id: number
	out?: boolean
	senderId?: string
	text?: string
}

async function setup(
	t: TestContext,
	options: {
		users?: FakeUser[]
		commandAllowFrom?: string[]
		messages?: Map<number, FakeMessage>
		groupConfig?: Record<string, unknown>
	} = {},
) {
	const workspace = await mkdtemp(join(tmpdir(), "yuki-moderation-tool-"))
	t.after(() => rm(workspace, { recursive: true, force: true }))
	const accountId = `moderation-tool-${++accountCounter}`
	const groupConfig = {
		moderation: true,
		allowFrom: ["*"],
		...(options.groupConfig ?? {}),
	}
	const channelConfig = {
		apiId: 1,
		apiHash: "fixture",
		sessionString: "fixture",
		groups: { [room]: groupConfig },
		prioritySenders: { owner },
		fullAccessFrom: ["8"],
		allowFrom: [owner, "8"],
	}
	const cfg = {
		agents: { entries: { userbot: { workspace } } },
		commands: { allowFrom: { [channel]: options.commandAllowFrom ?? [owner, "8"] } },
		channels: { [channel]: channelConfig },
	}
	const config = resolveConfig(channelConfig)
	const users = new Map<string, FakeUser>()
	const byUsername = new Map<string, FakeUser>()
	const addUser = (user: FakeUser) => {
		users.set(user.id, user)
		if (user.username) byUsername.set(user.username.toLowerCase(), user)
	}
	for (const user of options.users ?? []) addUser(user)
	const writes: Api.ChatBannedRights[] = []
	const replies: string[] = []
	const deletions: { peer: unknown; ids: number[] }[] = []
	let nextId = 500
	const toUserEntity = (user: FakeUser) =>
		new Api.User({
			id: bigInt(user.id),
			accessHash: bigInt(1),
			username: user.username,
		})
	const client = {
		connected: true,
		getDialogs: async () => [],
		getMe: async () => new Api.User({ id: bigInt(selfId), self: true }),
		getInputEntity: async (peer: unknown) => {
			if (peer instanceof Api.PeerUser)
				return new Api.InputPeerUser({ userId: peer.userId, accessHash: bigInt(1) })
			if (peer instanceof Api.User)
				return new Api.InputPeerUser({ userId: peer.id, accessHash: bigInt(1) })
			if (peer instanceof Api.Channel)
				return new Api.InputPeerChannel({ channelId: peer.id, accessHash: bigInt(5) })
			const value = String(peer)
			if (value.startsWith("-"))
				return new Api.InputPeerChannel({ channelId: bigInt(42001), accessHash: bigInt(5) })
			return new Api.InputPeerUser({ userId: bigInt(value), accessHash: bigInt(1) })
		},
		getEntity: async (peer: unknown) => {
			if (peer instanceof Api.PeerUser) {
				const user = users.get(String(peer.userId)) ?? { id: String(peer.userId), role: "member" }
				return toUserEntity(user)
			}
			const value = String(peer).trim()
			if (value === room || value === "-10042001")
				return new Api.Channel({
					id: bigInt(42001),
					accessHash: bigInt(5),
					title: "fixture",
					megagroup: true,
					photo: new Api.ChatPhotoEmpty(),
					date: at,
				})
			if (value.startsWith("@")) {
				const user = byUsername.get(value.slice(1).toLowerCase())
				if (!user) throw new Error("USERNAME_NOT_OCCUPIED")
				return toUserEntity(user)
			}
			const user = users.get(value)
			if (!user) throw new Error("USER_ID_INVALID")
			return toUserEntity(user)
		},
		invoke: async (rpc: unknown) => {
			if (rpc instanceof Api.channels.GetParticipant) {
				if (rpc.participant instanceof Api.InputPeerSelf) {
					return {
						participant: new Api.ChannelParticipantCreator({
							userId: bigInt(selfId),
							adminRights: new Api.ChatAdminRights({
								banUsers: true,
								deleteMessages: true,
							}),
						}),
					}
				}
				assert.ok(rpc.participant instanceof Api.InputPeerUser)
				const id = String(rpc.participant.userId)
				const user = users.get(id) ?? { id, role: "member" }
				if (user.role === "left") throw new Error("USER_NOT_PARTICIPANT")
				if (user.role === "banned" || user.role === "restricted") {
					return {
						participant: new Api.ChannelParticipantBanned({
							peer: new Api.PeerUser({ userId: bigInt(id) }),
							date: at,
							kickedBy: bigInt(selfId),
							bannedRights: new Api.ChatBannedRights({
								viewMessages: user.role === "banned",
								sendMessages: user.role === "restricted",
								untilDate: user.until ?? 0,
							}),
						}),
					}
				}
				return {
					participant: new Api.ChannelParticipant({ userId: bigInt(id), date: at }),
				}
			}
			if (rpc instanceof Api.channels.EditBanned) {
				writes.push(rpc.bannedRights)
				return {}
			}
			return {}
		},
		getMessages: async (_peer: unknown, query: { ids?: number[] }) => {
			const rows: Api.Message[] = []
			for (const id of query.ids ?? []) {
				const row = options.messages?.get(id)
				if (!row) continue
				rows.push(
					new Api.Message({
						id: row.id,
						date: at,
						peerId: new Api.PeerUser({ userId: bigInt("555") }),
						out: row.out === true,
						fromId: row.senderId ? new Api.PeerUser({ userId: bigInt(row.senderId) }) : undefined,
						message: row.text ?? "message",
					}),
				)
			}
			return rows
		},
		deleteMessages: async (peer: unknown, ids: number[], _options: unknown) => {
			deletions.push({ peer, ids: [...ids] })
			return []
		},
		sendMessage: async (_peer: unknown, send: { message: string; replyTo?: number }) => {
			replies.push(send.message)
			return { id: ++nextId, message: send.message }
		},
	} as unknown as TelegramClient

	const tool = (options: { staffRoom?: string; sender?: string; sessionKey?: string } = {}) =>
		createTelegramUserbotTool(
			{
				cfg: cfg as never,
				accountId,
				context: {
					requesterSenderId: options.sender ?? owner,
					sessionKey: options.sessionKey ?? `agent:userbot:telegram-userbot:group:${room}`,
				},
				...(options.staffRoom ? { staffRoom: options.staffRoom } : {}),
			},
			async ({ run }) =>
				run(client, { accountId, enabled: true, configured: true, config } as never, config),
		)

	const command = async (text: string, senderId = owner, messageId = 100) => {
		await handleGroupModerationCommand({
			client,
			cfg: cfg as never,
			accountId,
			config,
			chatId: room,
			senderId,
			message: {
				id: messageId,
				chatId: room,
				senderId,
				message: text,
			} as unknown as Api.Message,
			text,
		})
	}

	const store = () =>
		loadModerationStore(resolveModerationPaths(cfg as never).statePath, new Date())
	const seedHistory = async (targetId: string, reason: string) => {
		const now = new Date()
		await updateModerationStore(resolveModerationPaths(cfg as never).statePath, now, (current) => ({
			store: appendModerationHistory(
				current,
				{ chatId: room, actorId: owner, targetId, action: "warn", reason },
				now,
			),
			result: null,
		}))
	}
	return {
		cfg,
		config,
		client,
		accountId,
		writes,
		replies,
		deletions,
		tool,
		command,
		store,
		seedHistory,
	}
}

it("uses stored history for /history when the user has left the group", async (t) => {
	const f = await setup(t, {
		users: [{ id: "777", role: "left", username: "left_user" }],
	})
	await f.seedHistory("777", "старый спам")
	await f.command("/history @left_user")
	assert.equal(f.replies.length, 1)
	assert.match(f.replies[0], /777/u)
	assert.match(f.replies[0], /варн/u)
	assert.match(f.replies[0], /старый спам/u)
	assert.doesNotMatch(f.replies[0], /не нашла/u)
	await f.command("/history 777")
	assert.equal(f.replies.length, 2)
	assert.match(f.replies[1], /старый спам/u)
	await f.command("/history 778")
	assert.equal(f.replies[2], "история пуста")
})

it("refuses /unmute on a banned user and /unban on a restricted user with the right command", async (t) => {
	const f = await setup(t, {
		users: [
			{ id: "888", role: "banned", username: "banned_user" },
			{ id: "889", role: "restricted", username: "muted_user", until: at + 30 * 86400 },
		],
	})
	await f.command("/unmute @banned_user")
	assert.equal(f.replies.at(-1), GROUP_MODERATION_REFUSALS.unmuteBanned)
	assert.match(f.replies.at(-1) ?? "", /\/unban/u)
	await f.command("/unban @muted_user")
	assert.equal(f.replies.at(-1), GROUP_MODERATION_REFUSALS.unbanRestricted)
	assert.match(f.replies.at(-1) ?? "", /\/unmute/u)
	assert.equal(f.writes.length, 0)
	assert.deepEqual((await f.store()).history, [])

	await f.command("/unmute @muted_user")
	assert.equal(f.replies.at(-1), "мут снят")
	assert.equal(f.writes.length, 1)
	assert.equal(f.writes[0].untilDate, 0)
	assert.notEqual(f.writes[0].sendMessages, true)
	await f.command("/unban @banned_user")
	assert.equal(f.replies.at(-1), "разбанен")
	assert.equal(f.writes.length, 2)
	assert.equal(f.writes[1].untilDate, 0)
})

it("accepts /warn @user 3 раза as a reason, records one warn and keeps command rights for extra command IDs", async (t) => {
	const f = await setup(t, {
		users: [{ id: "555", role: "member", username: "spammer" }],
		commandAllowFrom: [owner, "6640457762"],
	})
	await f.command("/warn @spammer 3 раза", "6640457762")
	assert.equal(f.replies.length, 1)
	assert.equal(f.replies[0], "варн 1/3")
	const store = await f.store()
	assert.equal(store.records[`${room}:555`]?.count, 1)
	assert.equal(store.history.length, 1)
	assert.equal(store.history[0]?.targetId, "555")
	assert.equal(store.history[0]?.actorId, "6640457762")
	assert.equal(store.history[0]?.reason, "3 раза")
})

it("resolves @username in the current group for staff moderation without a reply", async (t) => {
	const f = await setup(t, {
		users: [
			{ id: "555", role: "member", username: "spammer" },
			{ id: "556", role: "restricted", username: "muted_user", until: at + 3600 },
		],
	})
	const staff = f.tool({ staffRoom: room })

	const muted = await staff.execute("1", {
		action: "mute-user",
		params: { chatId: room, userId: "@spammer", duration: "1h" },
		confirm: true,
	})
	assert.equal(muted.details.action, "mute")
	assert.equal(muted.details.userId, "555")
	assert.equal(muted.details.durationSec, 3600)
	assert.equal(f.writes.length, 1)
	assert.equal(f.writes[0].sendMessages, true)
	assert.ok((f.writes[0].untilDate ?? 0) >= at + 3500)

	const timed = await staff.execute("2", {
		action: "timed-ban-user",
		params: { chatId: room, userId: "@spammer", duration: "2h", reason: "спам" },
		confirm: true,
	})
	assert.equal(timed.details.action, "ban")
	assert.equal(f.writes.length, 2)
	assert.equal(f.writes[1].viewMessages, true)
	assert.ok((f.writes[1].untilDate ?? 0) >= at + 7100)

	await staff.execute("3", { action: "warn", params: { chatId: room, userId: "@spammer" } })
	assert.equal((await f.store()).records[`${room}:555`]?.count, 1)
	await staff.execute("4", { action: "clear-warn", params: { chatId: room, userId: "@spammer" } })
	assert.equal((await f.store()).records[`${room}:555`], undefined)

	const unmuted = await staff.execute("5", {
		action: "unmute-user",
		params: { chatId: room, userId: "@muted_user" },
		confirm: true,
	})
	assert.equal(unmuted.details.action, "unmute")
	assert.equal(unmuted.details.userId, "556")
	assert.equal(f.writes.length, 3)
	assert.equal(f.writes[2].untilDate, 0)

	const banned = await staff.execute("6", {
		action: "ban-user",
		params: { chatId: room, userId: "@spammer" },
		confirm: true,
	})
	assert.equal(banned.details.action, "ban-user")
	assert.equal(f.writes.length, 4)
	assert.equal(f.writes[3].viewMessages, true)

	const kicked = await staff.execute("7", {
		action: "kick-user",
		params: { chatId: room, userId: "@spammer" },
		confirm: true,
	})
	assert.equal(kicked.details.action, "kick-user")
	assert.equal(f.writes.length, 6)

	const unbanned = await staff.execute("8", {
		action: "unban-user",
		params: { chatId: room, userId: "@spammer" },
		confirm: true,
	})
	assert.equal(unbanned.details.action, "unban-user")
	assert.equal(f.writes.length, 7)
	assert.equal(f.writes[6].untilDate, 0)

	await assert.rejects(
		staff.execute("9", {
			action: "mute-user",
			params: { chatId: room, userId: "@missing_user", duration: "1h" },
			confirm: true,
		}),
		/Could not find Telegram user @missing_user/,
	)
	await assert.rejects(
		staff.execute("10", { action: "warn", params: { chatId: room, userId: "@no_such_user" } }),
		/Could not find Telegram user @no_such_user/,
	)
	await assert.rejects(
		staff.execute("11", {
			action: "unban-user",
			params: { chatId: room, userId: "@spammer" },
		}),
		/current group/,
	)
})

it("verifies that a resolved @username belongs to the current group", async (t) => {
	const f = await setup(t, {
		users: [{ id: "777", role: "left", username: "left_user" }],
	})
	const staff = f.tool({ staffRoom: room })
	for (const [index, call] of [
		{ action: "warn", params: { chatId: room, userId: "@left_user" } },
		{
			action: "mute-user",
			params: { chatId: room, userId: "@left_user", duration: "1h" },
			confirm: true,
		},
		{ action: "ban-user", params: { chatId: room, userId: "@left_user" }, confirm: true },
		{ action: "kick-user", params: { chatId: room, userId: "@left_user" }, confirm: true },
		{ action: "unban-user", params: { chatId: room, userId: "@left_user" }, confirm: true },
	].entries()) {
		await assert.rejects(
			staff.execute(`left-${index}`, call),
			/is not a participant of this group/,
			call.action,
		)
	}
	assert.equal(f.writes.length, 0)
})

it("auto-mute on warn escalation never shortens a longer manual restriction", async (t) => {
	const f = await setup(t, {
		users: [
			{ id: "44", role: "restricted", username: "long_mute", until: at + 30 * 86400 },
			{ id: "45", role: "restricted", username: "short_mute", until: at + 2 * 86400 },
		],
	})
	const tool = f.tool()
	const warn = (userId: string) =>
		tool.execute(`warn-${userId}-${f.replies.length}`, {
			action: "warn",
			params: { chatId: room, userId },
		})
	for (let i = 0; i < 3; i += 1) await warn("44")
	assert.equal(f.writes.length, 0)
	let store = await f.store()
	assert.equal(store.records[`${room}:44`]?.count, 3)
	assert.equal(store.history.filter((event) => event.action === "mute").length, 0)
	assert.equal(store.history.filter((event) => event.action === "warn").length, 3)
	const preserved = await warn("44")
	const preservedText = preserved.content[0]
	assert.equal(preservedText?.type, "text")
	assert.match(
		preservedText?.type === "text" ? preservedText.text : "",
		/already restricted until|longer restriction/u,
	)
	assert.equal(preserved.details.restricted, false)
	assert.equal(f.writes.length, 0)

	for (let i = 0; i < 3; i += 1) await warn("45")
	store = await f.store()
	assert.equal(store.records[`${room}:45`]?.count, 3)
	assert.equal(f.writes.length, 1)
	assert.equal(f.writes[0].sendMessages, true)
	assert.notEqual(f.writes[0].viewMessages, true)
	assert.ok((f.writes[0].untilDate ?? 0) >= at + 7 * 86400 - 60)
	const autoMute = store.history.filter((event) => event.action === "mute")
	assert.equal(autoMute.length, 1)
	assert.equal(autoMute[0]?.targetId, "45")
	assert.match(autoMute[0]?.reason ?? "", /active warns \(auto\)/u)
})

it("deletes a DM peer message through delete-message but still refuses self and trusted authors", async (t) => {
	const messages = new Map<number, FakeMessage>([
		[10, { id: 10, senderId: "555", text: "peer message" }],
		[11, { id: 11, out: true, senderId: selfId, text: "own message" }],
		[12, { id: 12, senderId: "8", text: "trusted message" }],
	])
	const f = await setup(t, { messages })
	const tool = f.tool({
		sessionKey: `agent:userbot:telegram-userbot:direct:${owner}`,
	})
	const call = (params: Record<string, unknown>, action = "delete-message") =>
		tool.execute("dm", {
			action,
			params: { chatId: "555", ...params },
			confirm: true,
		})

	await assert.rejects(call({ messageIds: [11] }), /use the message tool delete action/)
	await assert.rejects(call({ messageIds: [12] }), /protected user/)
	const result = await call({ messageIds: ["10"] })
	assert.equal(result.details.action, "delete-message")
	assert.deepEqual(
		f.deletions.map((entry) => entry.ids),
		[[10]],
	)
	await assert.rejects(
		moderationTurn.run(
			{ senderId: owner, chatId: room, accountId: f.accountId, disabled: false },
			() => call({ messageIds: [10] }),
		),
		/numeric group chatId|current enabled group/,
	)
})
