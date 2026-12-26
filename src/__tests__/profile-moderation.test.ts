import assert from "node:assert/strict"
import { it, type TestContext } from "node:test"
import bigInt from "big-integer"
import { Api, type TelegramClient } from "telegram"
import { resolveConfig } from "../config.js"
import { peerCache } from "../peer-cache.js"
import { createProfileModerator, profilePolicy } from "../profile-moderation.js"
import type { SpamBotProfileInput } from "../spam-bots.js"
import { createSpamCleanup } from "../spam-cleanup.js"

const start = Date.UTC(2026, 0, 1)
const chatId = "-1001234567890"
const linkedId = bigInt(9000000102)
const rpcError = (code: number, errorMessage: string) =>
	Object.assign(Error(`${code}: ${errorMessage}`), { code, errorMessage })
const userNotParticipant = () => rpcError(400, "USER_NOT_PARTICIPANT")
type Review = Parameters<ReturnType<typeof createProfileModerator>>[0]
type Patch = Partial<ConstructorParameters<typeof Api.Message>[0]>
type RPC =
	| Api.users.GetFullUser
	| Api.channels.GetChannels
	| Api.channels.GetFullChannel
	| Api.channels.GetParticipant
	| Api.channels.EditBanned
	| Api.channels.GetMessages

function fixture(t: TestContext) {
	peerCache.clear(t.name)
	t.after(() => peerCache.clear(t.name))
	const current = new Map<number, Api.Message>()
	const calls: string[] = []
	const bans: Api.channels.EditBanned[] = []
	const deletes: [string, number[], boolean][] = []
	const records: [string, number][] = []
	const sources: (string | undefined)[] = []
	const banned = new Set<string>()
	const state = {
		now: start,
		title: "фото 18+",
		about: "",
		linked: true,
		photo: undefined as Api.UserProfilePhoto | undefined,
		firstName: "",
		lastName: "",
		username: "",
		commonChatsCount: 1,
		premium: false,
		channelAbout: "",
		channelDetailsError: undefined as Error | undefined,
		channelPost: undefined as Api.Message | undefined,
		channelPostError: undefined as Error | undefined,
		personalChannelMessage: undefined as number | undefined,
		enabled: true,
		admin: false,
		beforeProfile: async () => {},
		beforeParticipant: () => {},
		participantError: undefined as Error | undefined,
		banError: undefined as Error | undefined,
		rights: async () => {},
		onBan: () => {},
		onDelete: () => {},
	}
	const now = () => state.now
	const spam = createSpamCleanup(now)
	const review = createProfileModerator(now)
	const channel = () =>
		new Api.Channel({
			id: linkedId,
			broadcast: true,
			accessHash: bigInt.one,
			title: state.title,
			photo: new Api.ChatPhotoEmpty(),
			date: 1,
		})
	function participant(userId: bigInt.BigInteger) {
		if (banned.has(String(userId)))
			return new Api.ChannelParticipantBanned({
				peer: new Api.PeerUser({ userId }),
				date: 1,
				kickedBy: bigInt.one,
				bannedRights: new Api.ChatBannedRights({ viewMessages: true, untilDate: 0 }),
			})
		if (state.admin)
			return new Api.ChannelParticipantAdmin({
				userId,
				promotedBy: bigInt.one,
				date: 1,
				adminRights: new Api.ChatAdminRights({}),
			})
		return new Api.ChannelParticipant({ userId, date: 1 })
	}
	const client = {
		getInputEntity: async (peer: Api.TypePeer) => {
			calls.push("resolve")
			if (peer instanceof Api.PeerUser)
				return new Api.InputPeerUser({ userId: peer.userId, accessHash: bigInt.one })
			if (peer instanceof Api.PeerChannel)
				return new Api.InputPeerChannel({ channelId: peer.channelId, accessHash: bigInt.one })
			throw Error("unexpected peer")
		},
		invoke: async (rpc: RPC) => {
			calls.push(rpc.className)
			if (rpc instanceof Api.users.GetFullUser) {
				await state.beforeProfile()
				assert.ok(rpc.id instanceof Api.InputUser)
				const id = rpc.id.userId
				const fullUser = new Api.UserFull({
					id,
					personalChannelId: state.linked ? linkedId : undefined,
					about: state.about,
					commonChatsCount: state.commonChatsCount,
					...(state.personalChannelMessage !== undefined
						? { personalChannelMessage: state.personalChannelMessage }
						: {}),
					settings: new Api.PeerSettings({}),
					notifySettings: new Api.PeerNotifySettings({}),
				})
				// A missing optional field is null on the wire in GramJS, unlike a
				// manually constructed TL object where omitted values are undefined.
				Object.assign(fullUser, { personalPhoto: null })
				return new Api.users.UserFull({
					fullUser,
					users: [
						new Api.User({
							id,
							photo: state.photo,
							firstName: state.firstName || undefined,
							lastName: state.lastName || undefined,
							username: state.username || undefined,
							premium: state.premium,
						}),
					],
					chats: state.linked ? [channel()] : [],
				})
			}
			if (rpc instanceof Api.channels.GetFullChannel) {
				if (state.channelDetailsError) throw state.channelDetailsError
				assert.ok(rpc.channel instanceof Api.InputChannel)
				assert.ok(rpc.channel.channelId.equals(linkedId))
				return new Api.messages.ChatFull({
					fullChat: new Api.ChannelFull({
						id: linkedId,
						about: state.channelAbout,
					} as never),
					chats: [],
					users: [],
				})
			}
			if (rpc instanceof Api.channels.GetChannels) return { chats: [channel()] }
			if (rpc instanceof Api.channels.GetMessages)
				return {
					messages: rpc.id.map((x) => {
						assert.ok(x instanceof Api.InputMessageID)
						return current.get(x.id) ?? new Api.MessageEmpty({ id: x.id })
					}),
				}
			assert.ok(rpc.participant instanceof Api.InputPeerUser)
			const id = rpc.participant.userId
			if (rpc instanceof Api.channels.GetParticipant) {
				state.beforeParticipant()
				if (state.participantError) throw state.participantError
				return { participant: participant(id), users: [new Api.User({ id })] }
			}
			if (state.banError) throw state.banError
			bans.push(rpc)
			state.onBan()
			banned.add(String(id))
			return {}
		},
		getMessages: async (peer: Api.InputPeerChannel, { ids }: { ids: number[] }) => {
			if (String(peer.channelId) === String(linkedId)) {
				calls.push("read-post")
				if (state.channelPostError) throw state.channelPostError
				return ids.map((id) => (state.channelPost?.id === id ? state.channelPost : undefined))
			}
			calls.push("read")
			assert.equal(String(peer.channelId), chatId.slice(4))
			return ids.map((id) => current.get(id))
		},
		deleteMessages: async (
			peer: Api.InputPeerChannel,
			ids: number[],
			options: { revoke: boolean },
		) => {
			calls.push("delete")
			deletes.push([String(peer.channelId), [...ids], options.revoke])
			state.onDelete()
			for (const id of ids) current.delete(id)
			return [new Api.messages.AffectedMessages({ pts: 1, ptsCount: ids.length })]
		},
	} as unknown as TelegramClient
	function message(id: number, senderId: string, patch: Patch = {}) {
		return new Api.Message({
			id,
			date: Math.floor(now() / 1000),
			message: "интересный пост",
			fromId: new Api.PeerUser({ userId: bigInt(senderId) }),
			peerId: new Api.PeerChannel({ channelId: bigInt(chatId.slice(4)) }),
			replyTo: new Api.MessageReplyHeader({ replyToMsgId: 70, replyToTopId: 60 }),
			...patch,
		})
	}
	function input(id = 101, senderId = "17", patch: Patch = {}): Review {
		const m = message(id, senderId, patch)
		current.set(id, m)
		spam.observe(chatId, senderId, m)
		return {
			accountId: t.name,
			chatId,
			client,
			senderId,
			selfId: "99",
			trustedIds: ["7", "8", "9"],
			message: m,
			spam,
			allowed: () => state.enabled,
			rights: () => state.rights(),
			record: async (action, mid, source) => {
				records.push([action, mid])
				if (action === "ban") sources.push(source)
			},
		}
	}
	const profiles = () => calls.filter((x) => x === "users.GetFullUser").length
	return {
		state,
		input,
		message,
		current,
		review,
		calls,
		bans,
		deletes,
		records,
		profiles,
		sources,
	}
}

it("requires an explicitly opted-in discussion, moderation, cleanup and an allowed sender", () => {
	const group = {
		allowFrom: ["17"],
		moderation: true,
		cleanSpamAfterBan: true,
		replyToChannelComments: true,
		banMarkedPersonalChannel: true,
	}
	const cfg = resolveConfig({ groups: { [chatId]: group } })
	assert.equal(profilePolicy(cfg, chatId, "17"), true)
	assert.equal(profilePolicy(cfg, chatId, "18"), false)
	assert.equal(profilePolicy(cfg, "-1001234567891", "17"), false)
	assert.equal(profilePolicy(resolveConfig({ groups: { "*": group } }), chatId, "17"), false)
	for (const flag of [
		"enabled",
		"moderation",
		"cleanSpamAfterBan",
		"replyToChannelComments",
		"banMarkedPersonalChannel",
	]) {
		const changed = resolveConfig({ groups: { [chatId]: { ...group, [flag]: false } } })
		assert.equal(profilePolicy(changed, chatId, "17"), false, flag)
	}
})

it("skips stale, future, edited, unsigned, protected and non-comment messages before any RPC", async (t) => {
	const { input, review, calls, state } = fixture(t)
	for (const p of [
		input(101, "17", { date: start / 1000 - 90 }),
		input(102, "17", { date: start / 1000 + 16 }),
		input(103, "17", { editDate: start / 1000 }),
		input(104, "17", { fromId: undefined }),
		input(105, "17", { replyTo: undefined }),
		input(106, "17", {
			replyTo: new Api.MessageReplyHeader({ replyToMsgId: 70, replyToTopId: 60, forumTopic: true }),
		}),
		input(107, "99"),
		input(108, "7"),
		input(109, "8"),
		input(110, "9"),
		{ ...input(111), selfId: "" },
	])
		assert.equal(await review(p), false)
	state.enabled = false
	assert.equal(await review(input(112)), false)
	assert.deepEqual(calls, [])
})

it("bans the exact ordinary author, rechecks Telegram and deletes only the verified comment", async (t) => {
	const f = fixture(t)
	f.input(100)
	f.input(102, "19")
	const p = f.input()
	assert.equal(await f.review(p), true)
	assert.equal(f.bans.length, 1)
	const ban = f.bans[0]
	assert.ok(
		ban.channel instanceof Api.InputPeerChannel &&
			String(ban.channel.channelId) === chatId.slice(4),
	)
	assert.ok(ban.participant instanceof Api.InputPeerUser && String(ban.participant.userId) === "17")
	assert.equal(ban.bannedRights.viewMessages, true)
	assert.equal(ban.bannedRights.untilDate, 0)
	assert.deepEqual(
		f.calls.filter((c) => c !== "resolve"),
		[
			"users.GetFullUser",
			"channels.GetChannels",
			"read",
			"channels.GetParticipant",
			"channels.EditBanned",
			"channels.GetParticipant",
			"read",
			"delete",
			"channels.GetMessages",
		],
	)
	assert.deepEqual(f.deletes, [[chatId.slice(4), [101], true]])
	assert.deepEqual(f.records, [
		["ban", 101],
		["delete", 101],
	])
	assert.deepEqual([...f.current.keys()], [100, 102])
	assert.deepEqual(f.sources, ["channel"])
})

it("bans and cleans a marked non-participant commenter when GetParticipant rejects with USER_NOT_PARTICIPANT", async (t) => {
	const f = fixture(t)
	f.state.participantError = userNotParticipant()
	f.state.onBan = () => {
		f.state.participantError = undefined
	}
	const p = f.input()
	const diagnostics: string[] = []
	p.diagnose = (code) => diagnostics.push(code)
	assert.equal(await f.review(p), true)
	assert.equal(f.bans.length, 1)
	assert.deepEqual(
		f.calls.filter((c) => c !== "resolve"),
		[
			"users.GetFullUser",
			"channels.GetChannels",
			"read",
			"channels.GetParticipant",
			"channels.EditBanned",
			"channels.GetParticipant",
			"read",
			"delete",
			"channels.GetMessages",
		],
	)
	assert.deepEqual(f.deletes, [[chatId.slice(4), [101], true]])
	assert.deepEqual(f.records, [
		["ban", 101],
		["delete", 101],
	])
	assert.deepEqual(f.sources, ["channel"])
	assert.deepEqual(diagnostics, ["ban-confirmed"])
	assert.equal(f.current.has(101), false)
})

it("deletes a non-participant comment without recording a ban when EditBanned also rejects it", async (t) => {
	const f = fixture(t)
	f.state.participantError = userNotParticipant()
	f.state.banError = userNotParticipant()
	const p = f.input()
	const diagnostics: string[] = []
	p.diagnose = (code) => diagnostics.push(code)
	assert.equal(await f.review(p), true)
	assert.deepEqual(f.bans, [])
	assert.deepEqual(f.deletes, [[chatId.slice(4), [101], true]])
	assert.deepEqual(f.records, [["delete", 101]])
	assert.deepEqual(f.sources, [])
	assert.deepEqual([...f.current.keys()], [])
	assert.equal(diagnostics.includes("ban-confirmed"), false)
	assert.equal(f.calls.filter((c) => c === "channels.EditBanned").length, 1)
	assert.equal(await f.review(p), true)
	assert.equal(f.calls.filter((c) => c === "channels.EditBanned").length, 1)
	assert.deepEqual(f.deletes, [[chatId.slice(4), [101], true]])
	assert.deepEqual(f.records, [["delete", 101]])
	const later = f.input(102, "17", { message: "второй спам" })
	assert.equal(await f.review(later), true)
	assert.equal(f.calls.filter((c) => c === "channels.EditBanned").length, 2)
	assert.deepEqual(f.records, [
		["delete", 101],
		["delete", 102],
	])
})

it("reviews a second non-participant comment while the first delete-only review is in flight", async (t) => {
	const f = fixture(t)
	f.state.participantError = userNotParticipant()
	f.state.banError = userNotParticipant()
	const entered = Promise.withResolvers<void>()
	const gate = Promise.withResolvers<void>()
	let first = true
	f.state.beforeProfile = async () => {
		if (!first) return
		first = false
		entered.resolve()
		await gate.promise
	}
	const firstComment = f.input(101)
	const secondComment = f.input(102, "17", { message: "второй спам" })
	const firstRun = f.review(firstComment)
	await entered.promise
	const secondRun = f.review(secondComment)
	gate.resolve()
	assert.deepEqual(await Promise.all([firstRun, secondRun]), [true, true])
	assert.equal(f.profiles(), 2)
	assert.equal(f.calls.filter((c) => c === "channels.EditBanned").length, 2)
	assert.deepEqual(f.deletes, [
		[chatId.slice(4), [101], true],
		[chatId.slice(4), [102], true],
	])
	assert.deepEqual(f.records, [
		["delete", 101],
		["delete", 102],
	])
	assert.deepEqual([...f.current.keys()], [])
})

it("does not repeat an uncertain delete or claim a ban when banning a non-participant was rejected", async (t) => {
	const f = fixture(t)
	f.state.participantError = userNotParticipant()
	f.state.banError = userNotParticipant()
	f.state.onDelete = () => {
		throw Error("lost acknowledgement")
	}
	const p = f.input()
	const diagnostics: string[] = []
	p.diagnose = (code) => diagnostics.push(code)
	assert.equal(await f.review(p), false)
	assert.deepEqual(f.bans, [])
	assert.equal(f.deletes.length, 1)
	assert.deepEqual(f.records, [])
	assert.equal(diagnostics.includes("ban-confirmed"), false)
	const writes = () => f.calls.filter((c) => c === "channels.EditBanned" || c === "delete").length
	assert.equal(writes(), 2)
	assert.equal(await f.review(p), false)
	assert.equal(await f.review(p), false)
	assert.equal(writes(), 2)
	assert.equal(f.profiles(), 1)
})

it("keeps unrelated participant lookup failures for marked comments as failures", async (t) => {
	for (const [label, error, expected] of [
		["network", Error("network"), "participant-failed"],
		["flood", Object.assign(Error("FLOOD_WAIT_10"), { seconds: 10 }), "rate-limit"],
		["missing code", Error("USER_NOT_PARTICIPANT"), "participant-failed"],
		["missing code prefix", Error("400: USER_NOT_PARTICIPANT"), "participant-failed"],
		["wrong code", rpcError(403, "USER_NOT_PARTICIPANT"), "participant-failed"],
		["other RPC", rpcError(400, "USER_NOT_FOUND"), "participant-failed"],
	] as const) {
		const f = fixture(t)
		f.state.participantError = error
		const p = f.input()
		const diagnostics: string[] = []
		p.diagnose = (code) => diagnostics.push(code)
		assert.equal(await f.review(p), false, label)
		assert.deepEqual(diagnostics, [expected], label)
		assert.deepEqual(f.bans, [], label)
		assert.deepEqual(f.deletes, [], label)
		assert.deepEqual(f.records, [], label)
		assert.equal(f.calls.includes("channels.EditBanned"), false, label)
		assert.ok(f.current.has(101), label)
	}
})

it("still requires a marked unchanged non-protected comment before non-participant enforcement", async (t) => {
	{
		const f = fixture(t)
		f.state.title = "Мой канал"
		f.state.about = ""
		f.state.firstName = "Полина"
		f.state.commonChatsCount = 1
		f.state.premium = false
		f.state.participantError = userNotParticipant()
		assert.equal(await f.review(f.input(101, "17", { message: "Классный постер" })), false)
		assert.deepEqual([f.bans, f.deletes, f.records], [[], [], []])
		assert.equal(f.calls.includes("channels.GetParticipant"), false)
		assert.ok(f.current.has(101))
	}
	{
		const f = fixture(t)
		f.state.participantError = userNotParticipant()
		const p = f.input()
		f.current.set(101, f.message(101, "17", { message: "изменено" }))
		assert.equal(await f.review(p), true)
		assert.deepEqual([f.bans, f.deletes, f.records], [[], [], []])
		assert.equal(f.calls.includes("channels.EditBanned"), false)
	}
	for (const [senderId, selfId, trustedIds] of [
		["17", "17", ["7"]],
		["7", "99", ["7", "8", "9"]],
	] as const) {
		const f = fixture(t)
		f.state.participantError = userNotParticipant()
		const p = { ...f.input(101, senderId), selfId, trustedIds: [...trustedIds] }
		assert.equal(await f.review(p), false)
		assert.deepEqual([f.bans, f.deletes, f.records], [[], [], []])
		assert.deepEqual(f.calls, [])
	}
})

it("acts once on a confirmed bio or avatar without a linked channel and cleans only that comment", async (t) => {
	for (const source of ["bio", "avatar"]) {
		const f = fixture(t)
		f.state.linked = false
		f.state.about = source === "bio" ? "фото 🔞" : "личный блог"
		f.state.photo = new Api.UserProfilePhoto({ photoId: bigInt(77), dcId: 1 })
		const checked: string[] = []
		const p = f.input()
		p.avatarMarker = async (user) => {
			checked.push(String(user.id))
			return "marked"
		}
		f.input(102, "18")
		assert.deepEqual(await Promise.all([f.review(p), f.review(p)]), [true, true], source)
		assert.deepEqual(checked, source === "bio" ? [] : ["17"], source)
		assert.equal(f.profiles(), 2, source)
		assert.equal(f.calls.includes("channels.GetChannels"), false, source)
		assert.equal(f.bans.length, 1, source)
		const target = f.bans[0].participant
		assert.ok(target instanceof Api.InputPeerUser && String(target.userId) === "17")
		assert.deepEqual(f.deletes, [[chatId.slice(4), [101], true]], source)
		assert.deepEqual(
			f.records,
			[
				["ban", 101],
				["delete", 101],
			],
			source,
		)
		assert.deepEqual([...f.current.keys()], [102], source)
		assert.deepEqual(f.sources, [source])
	}
})

it("never bans on a replaced avatar, changed bio, personal photo or inconclusive image check", async (t) => {
	for (const scenario of [
		"changed avatar",
		"changed bio",
		"personal",
		"unknown",
		"clear",
		"error",
	]) {
		const f = fixture(t)
		f.state.title = "личный блог"
		f.state.photo = new Api.UserProfilePhoto({
			photoId: bigInt(77),
			dcId: 1,
			personal: scenario === "personal",
		})
		if (scenario === "changed bio") {
			f.state.about = "фото 🔞"
			f.state.photo = undefined
			f.state.beforeProfile = async () => {
				if (f.profiles() === 2) f.state.about = "другой текст 🔞"
			}
		}
		const p = f.input()
		let checked = 0
		p.avatarMarker = async () => {
			checked++
			if (scenario === "error") throw Error("unavailable")
			if (scenario === "changed avatar")
				f.state.photo = new Api.UserProfilePhoto({ photoId: bigInt(78), dcId: 1 })
			if (scenario === "unknown" || scenario === "clear") return scenario
			return "marked"
		}
		assert.equal(await f.review(p), false, scenario)
		assert.equal(checked, scenario === "personal" || scenario === "changed bio" ? 0 : 1, scenario)
		assert.equal(f.profiles(), scenario.startsWith("changed") ? 2 : 1, scenario)
		assert.deepEqual(f.bans, [], scenario)
		assert.deepEqual(f.deletes, [], scenario)
		assert.deepEqual(f.records, [], scenario)
		assert.ok(f.current.has(101))
	}
})

it("stops before a ban on changed authority, membership, rights or age during review", async (t) => {
	// Protected admins stay handled; expired/failed reviews return false so the
	// comment still gets a normal turn instead of being swallowed.
	for (const [reason, expected] of [
		["disabled", false],
		["admin", true],
		["rights", false],
		["stale", false],
	] as const) {
		const f = fixture(t)
		f.state.beforeParticipant = () => {
			if (reason === "disabled") f.state.enabled = false
			if (reason === "admin") f.state.admin = true
			if (reason === "stale") f.state.now += 90_000
		}
		if (reason === "rights")
			f.state.rights = async () => {
				throw Error("missing rights")
			}
		assert.equal(await f.review(f.input()), expected, reason)
		assert.equal(f.profiles(), 1)
		assert.deepEqual(f.bans, [], reason)
		assert.deepEqual(f.deletes, [], reason)
	}
})

it("does not ban on a vanished, edited, switched or rethreaded original", async (t) => {
	for (const patch of [
		undefined,
		{ editDate: start / 1000 },
		{ message: "изменено" },
		{ fromId: new Api.PeerUser({ userId: bigInt(19) }) },
		{ replyTo: new Api.MessageReplyHeader({ replyToMsgId: 71, replyToTopId: 60 }) },
		{ replyTo: new Api.MessageReplyHeader({ replyToMsgId: 70, replyToTopId: 61 }) },
	]) {
		const f = fixture(t)
		const p = f.input()
		if (patch) f.current.set(101, f.message(101, "17", patch))
		else f.current.delete(101)
		assert.equal(await f.review(p), true)
		assert.ok(f.calls.includes("read"))
		assert.deepEqual(f.bans, [])
		assert.deepEqual(f.deletes, [])
	}
})

it("rechecks rights and the message after a successful ban", async (t) => {
	for (const reason of ["edited", "rights", "disabled"]) {
		const f = fixture(t)
		f.state.onBan = () => {
			if (reason === "edited") f.current.set(101, f.message(101, "17", { editDate: start / 1000 }))
			if (reason === "rights")
				f.state.rights = async () => {
					throw Error("revoked")
				}
			if (reason === "disabled") f.state.enabled = false
		}
		assert.equal(await f.review(f.input()), true)
		assert.deepEqual(f.records, [["ban", 101]], reason)
		assert.deepEqual(f.deletes, [], reason)
	}
})

it("coalesces concurrent checks and handles a second comment without a second ban", async (t) => {
	const f = fixture(t)
	const gate = Promise.withResolvers<void>()
	f.state.beforeProfile = () => gate.promise
	const first = f.input()
	const second = f.input(102, "17", { message: "второй пост" })
	const runs = [first, first, second, second].map((p) => f.review(p))
	gate.resolve()
	assert.deepEqual(await Promise.all(runs), [true, true, true, true])
	assert.equal(await f.review(first), true)
	assert.equal(await f.review(second), true)
	assert.equal(f.profiles(), 1)
	assert.equal(f.bans.length, 1)
	assert.deepEqual(f.records, [
		["ban", 101],
		["delete", 101],
		["delete", 102],
	])
	assert.deepEqual(
		f.deletes.map(([, ids]) => ids),
		[[101], [102]],
	)
})

it("queues a bounded burst of concurrent profile lookups and releases slots when they finish", async (t) => {
	const f = fixture(t)
	f.state.title = "обычный канал"
	const gate = Promise.withResolvers<void>()
	f.state.beforeProfile = () => gate.promise
	const runs = ["17", "18", "19", "20"].map((sender, i) => f.review(f.input(101 + i, sender)))
	const queued = f.review(f.input(105, "21"))
	await new Promise((resolve) => setImmediate(resolve))
	assert.equal(f.profiles(), 4)
	gate.resolve()
	assert.equal(await queued, false)
	assert.deepEqual(await Promise.all(runs), [false, false, false, false])
	assert.equal(f.profiles(), 5)
	assert.deepEqual(f.bans, [])
})

it("caps the waiting queue and returns before a discarded lookup swallows the comment", async (t) => {
	const f = fixture(t)
	f.state.title = "обычный канал"
	const gate = Promise.withResolvers<void>()
	f.state.beforeProfile = () => gate.promise
	const active = Array.from({ length: 4 }, (_, i) => f.review(f.input(101 + i, String(17 + i))))
	const waiting = Array.from({ length: 8 }, (_, i) => f.review(f.input(110 + i, String(30 + i))))
	const overflow = f.review(f.input(130, "50"))
	await new Promise((resolve) => setImmediate(resolve))
	assert.equal(f.profiles(), 4)
	assert.equal(await overflow, false)
	gate.resolve()
	assert.deepEqual(await Promise.all(waiting), Array(8).fill(false))
	assert.deepEqual(await Promise.all(active), Array(4).fill(false))
	assert.equal(f.profiles(), 12)
	assert.deepEqual(f.bans, [])
})

it("rechecks the profile after the confirmed-ban cache expires", async (t) => {
	const f = fixture(t)
	assert.equal(await f.review(f.input()), true)
	f.state.title = "обычный канал"
	f.state.now += 179_999
	assert.equal(await f.review(f.input(102)), true)
	assert.equal(f.profiles(), 1)
	f.state.now += 1
	assert.equal(await f.review(f.input(103)), false)
	assert.equal(f.profiles(), 2)
	assert.equal(f.bans.length, 1)
	assert.deepEqual(f.records, [
		["ban", 101],
		["delete", 101],
		["delete", 102],
	])
	assert.ok(f.current.has(103))
})

it("does not swallow an unconfirmed ban and never repeats an uncertain write immediately", async (t) => {
	for (const action of ["ban", "delete"]) {
		const f = fixture(t)
		const lost = () => {
			throw Error("lost acknowledgement")
		}
		if (action === "ban") f.state.onBan = lost
		else f.state.onDelete = lost
		const p = f.input()
		const handled = action === "delete"
		assert.equal(await f.review(p), handled, action)
		assert.equal(await f.review(p), handled, action)
		assert.equal(f.bans.length, 1, action)
		assert.equal(f.deletes.length, action === "ban" ? 0 : 1, action)
		assert.deepEqual(f.records, action === "ban" ? [] : [["ban", 101]], action)
		assert.equal(f.profiles(), 1, action)
	}
})

it("caches clear and unknown results for separate periods without blocking other authors", async (t) => {
	for (const [title, ttl] of [
		["обычный канал", 300_000],
		["", 30_000],
	] as const) {
		const f = fixture(t)
		f.state.title = title
		assert.equal(await f.review(f.input()), false)
		f.state.now += ttl - 1
		assert.equal(await f.review(f.input(102)), false)
		assert.equal(f.profiles(), 1)
		assert.equal(await f.review(f.input(103, "18")), false)
		assert.equal(f.profiles(), 2)
		f.state.now += 1
		f.state.title = "🔞"
		assert.equal(await f.review(f.input(104)), true)
		assert.equal(f.profiles(), 3)
		assert.deepEqual(f.records, [
			["ban", 104],
			["delete", 104],
		])
	}
})

it("observes account-wide flood waits even for a different author and limits failed reads", async (t) => {
	const f = fixture(t)
	f.state.beforeProfile = async () => {
		throw Object.assign(Error("FLOOD_WAIT_10"), { seconds: 10 })
	}
	assert.equal(await f.review(f.input()), false)
	const count = f.calls.length
	f.state.beforeProfile = async () => {}
	f.state.title = "музыка"
	f.state.now += 10_999
	assert.equal(await f.review(f.input(102, "18")), false)
	assert.equal(f.calls.length, count)
	f.state.now += 1
	assert.equal(await f.review(f.input(103, "18")), false)
	assert.equal(f.profiles(), 2)
	assert.equal(await f.review(f.input(104)), false)
	assert.equal(f.profiles(), 2)
	f.state.now = start + 30_000
	assert.equal(await f.review(f.input(105)), false)
	assert.equal(f.profiles(), 3)
	assert.deepEqual(f.bans, [])
})

it("bans and removes comments from NSFW and VPN spam-bot channels", async (t) => {
	for (const [title, about] of [
		["ИИ РАЗДЕНЕТ 👀", "Эксперт в своей области. Делюсь практическим опытом."],
		["твоя похотливая дырка", ""],
		["Byte VPN | попробуй", "для телефона, ноутбука и планшета"],
		["Byte VPN ⚡ 10 дней бесплатно", "для телефона, ноутбука и планшета"],
	]) {
		const f = fixture(t)
		f.state.title = title
		f.state.about = about
		assert.equal(await f.review(f.input()), true, title)
		assert.equal(f.bans.length, 1, title)
		assert.equal(f.bans[0].bannedRights.viewMessages, true, title)
		assert.equal(f.bans[0].bannedRights.untilDate, 0, title)
		assert.deepEqual(f.deletes, [[chatId.slice(4), [101], true]], title)
		assert.deepEqual(
			f.records,
			[
				["ban", 101],
				["delete", 101],
			],
			title,
		)
		assert.deepEqual(f.sources, ["channel"], title)
		assert.deepEqual([...f.current.keys()], [], title)
	}
})

it("bans and removes bio-only NSFW or VPN spam profiles", async (t) => {
	for (const about of ["порно 18+", "твоя похотливая дырка", "Byte VPN ⚡ 10 дней бесплатно"]) {
		const f = fixture(t)
		f.state.linked = false
		f.state.about = about
		assert.equal(await f.review(f.input()), true, about)
		assert.equal(f.bans.length, 1, about)
		assert.deepEqual(f.deletes, [[chatId.slice(4), [101], true]], about)
		assert.deepEqual(
			f.records,
			[
				["ban", 101],
				["delete", 101],
			],
			about,
		)
		assert.deepEqual(f.sources, ["bio"], about)
		assert.deepEqual([...f.current.keys()], [], about)
	}
})

it("bans and removes composite spam-bot comments without a linked channel", async (t) => {
	for (const text of [
		"Ждать до 2027 года слишком долго.",
		"Вот это ожидание будет долгим но интересным 2027 жди нас",
	]) {
		const f = fixture(t)
		f.state.linked = false
		f.state.about = ""
		f.state.firstName = "Элина"
		f.state.lastName = "Мартинова"
		f.state.commonChatsCount = 0
		f.state.premium = false
		assert.equal(await f.review(f.input(101, "17", { message: text })), true, text)
		assert.equal(f.bans.length, 1, text)
		assert.deepEqual(f.deletes, [[chatId.slice(4), [101], true]], text)
		assert.deepEqual(
			f.records,
			[
				["ban", 101],
				["delete", 101],
			],
			text,
		)
		assert.deepEqual(f.sources, ["spam"], text)
		assert.deepEqual([...f.current.keys()], [], text)
		assert.equal(f.calls.includes("channels.GetFullChannel"), false, text)
	}
})

it("bans composite bot comments with a benign linked channel and strong AI comment", async (t) => {
	for (const [firstName, text, commonChatsCount] of [
		["Элина", "Ждать до 2027 года слишком долго.", 1],
		["Алиса", "Вот это ожидание будет долгим но интересным 2027 жди нас", 1],
		["Полина", "Подождать до 2027 года", 0],
	] as const) {
		const f = fixture(t)
		f.state.title = "Мой канал"
		f.state.about = ""
		f.state.firstName = firstName
		f.state.commonChatsCount = commonChatsCount
		f.state.premium = false
		assert.equal(
			await f.review(f.input(101, "17", { message: text })),
			true,
			`${firstName}: ${text}`,
		)
		assert.equal(f.bans.length, 1, `${firstName}: ${text}`)
		assert.deepEqual(f.deletes, [[chatId.slice(4), [101], true]], `${firstName}: ${text}`)
		assert.deepEqual(
			f.records,
			[
				["ban", 101],
				["delete", 101],
			],
			`${firstName}: ${text}`,
		)
		assert.deepEqual(f.sources, ["spam"], `${firstName}: ${text}`)
		assert.ok(f.calls.includes("channels.GetFullChannel"), `${firstName}: ${text}`)
	}
})

it("uses the isolated judge only for candidate comments and bans only when it returns true", async (t) => {
	const prepare = (f: ReturnType<typeof fixture>) => {
		f.state.title = "Мой канал"
		f.state.about = ""
		f.state.firstName = "Алиса"
		f.state.commonChatsCount = 1
		f.state.premium = false
	}
	for (const verdict of [true, false]) {
		const f = fixture(t)
		prepare(f)
		const judged: SpamBotProfileInput[] = []
		const diagnostics: string[] = []
		const review = {
			...f.input(101, "17", { message: "Звучит мило" }),
			spamJudge: async (input: SpamBotProfileInput) => {
				judged.push(input)
				return verdict
			},
			diagnose: (code: string) => diagnostics.push(code),
		}
		assert.equal(await f.review(review), verdict, `verdict=${verdict}`)
		assert.equal(judged.length, 1, `verdict=${verdict}`)
		assert.equal(judged[0]?.commentText, "Звучит мило")
		assert.equal(judged[0]?.firstName, "Алиса")
		assert.equal(judged[0]?.channelTitle, "Мой канал")
		assert.equal(judged[0]?.linkedChannel, true)
		assert.equal(judged[0]?.commonChatsCount, 1)
		assert.equal(judged[0]?.premium, false)
		if (verdict) {
			assert.equal(f.bans.length, 1)
			assert.deepEqual(f.deletes, [[chatId.slice(4), [101], true]])
			assert.deepEqual(f.records, [
				["ban", 101],
				["delete", 101],
			])
			assert.deepEqual(f.sources, ["spam"])
			assert.deepEqual(diagnostics, ["ban-confirmed"])
			assert.equal(f.current.has(101), false)
		} else {
			assert.deepEqual(f.bans, [])
			assert.deepEqual(f.deletes, [])
			assert.deepEqual(f.records, [])
			assert.deepEqual(f.sources, [])
			assert.deepEqual(diagnostics, ["clear"])
			assert.equal(f.current.has(101), true)
		}
	}

	// Non-candidate ordinary chat never calls the judge.
	{
		const f = fixture(t)
		prepare(f)
		let calls = 0
		assert.equal(
			await f.review({
				...f.input(101, "17", { message: "Спасибо" }),
				spamJudge: async () => {
					calls++
					return true
				},
			}),
			false,
		)
		assert.equal(calls, 0)
		assert.deepEqual([f.bans, f.deletes, f.records], [[], [], []])
	}

	// Judge failures and lost permission during the profile read stay clear.
	{
		const f = fixture(t)
		prepare(f)
		assert.equal(
			await f.review({
				...f.input(101, "17", { message: "Звучит мило" }),
				spamJudge: async () => {
					throw Error("judge failed")
				},
			}),
			false,
		)
		assert.deepEqual([f.bans, f.deletes, f.records], [[], [], []])
	}
	for (const label of ["revoked", "protected"]) {
		const f = fixture(t)
		prepare(f)
		let calls = 0
		const spamJudge = async () => {
			calls++
			return true
		}
		if (label === "revoked") {
			f.state.beforeProfile = async () => {
				f.state.enabled = false
			}
			assert.equal(
				await f.review({ ...f.input(101, "17", { message: "Звучит мило" }), spamJudge }),
				false,
				label,
			)
		} else {
			assert.equal(
				await f.review({ ...f.input(101, "7", { message: "Звучит мило" }), spamJudge }),
				false,
				label,
			)
		}
		assert.equal(calls, 0, label)
		assert.deepEqual([f.bans, f.deletes, f.records], [[], [], []], label)
	}

	// Deterministic strong matches never call the judge.
	{
		const f = fixture(t)
		f.state.firstName = "Алиса"
		let calls = 0
		assert.equal(
			await f.review({
				...f.input(101, "17", { message: "Звучит мило" }),
				spamJudge: async () => {
					calls++
					return true
				},
			}),
			true,
		)
		assert.equal(calls, 0)
		assert.deepEqual(f.sources, ["channel"])
	}
})

it("keeps the isolated judge working for a non-participant and across concurrent candidate reviews", async (t) => {
	{
		const f = fixture(t)
		f.state.title = "Мой канал"
		f.state.about = ""
		f.state.firstName = "Алиса"
		f.state.commonChatsCount = 1
		f.state.premium = false
		f.state.participantError = userNotParticipant()
		f.state.onBan = () => {
			f.state.participantError = undefined
		}
		const diagnostics: string[] = []
		assert.equal(
			await f.review({
				...f.input(101, "17", { message: "Звучит мило" }),
				spamJudge: async () => true,
				diagnose: (code) => diagnostics.push(code),
			}),
			true,
		)
		assert.equal(f.bans.length, 1)
		assert.deepEqual(f.deletes, [[chatId.slice(4), [101], true]])
		assert.deepEqual(f.sources, ["spam"])
		assert.deepEqual(diagnostics, ["ban-confirmed"])
	}
	{
		const f = fixture(t)
		f.state.title = "Мой канал"
		f.state.about = ""
		f.state.firstName = "Алиса"
		f.state.commonChatsCount = 1
		f.state.premium = false
		const gate = Promise.withResolvers<boolean>()
		const bothStarted = Promise.withResolvers<void>()
		let calls = 0
		const spamJudge = async () => {
			calls++
			if (calls === 2) bothStarted.resolve()
			return await gate.promise
		}
		const first = f.review({
			...f.input(101, "17", { message: "Звучит мило" }),
			spamJudge,
		})
		const second = f.review({
			...f.input(102, "18", { message: "Очень красиво" }),
			spamJudge,
		})
		await Promise.race([
			bothStarted.promise,
			new Promise((_, reject) =>
				setTimeout(() => reject(Error("candidate judges were serialized")), 1000),
			),
		])
		gate.resolve(false)
		assert.deepEqual(await Promise.all([first, second]), [false, false])
		assert.equal(calls, 2)
		assert.deepEqual([f.bans, f.deletes, f.records], [[], [], []])
		assert.deepEqual([...f.current.keys()].sort(), [101, 102])
	}
})

it("bans and removes a benign-linked-channel bot when the channel about or pinned post is explicit", async (t) => {
	for (const [about, post] of [
		["ИИ РАЗДЕНЕТ 👀", ""],
		["хентай, бесплатно, переходи t.me/x", ""],
		["", "твоя похотливая дырка"],
		["", "Byte VPN ⚡ 10 дней бесплатно"],
	] as const) {
		const f = fixture(t)
		f.state.title = "Мой канал"
		f.state.about = ""
		f.state.channelAbout = about
		if (post) {
			f.state.personalChannelMessage = 55
			f.state.channelPost = new Api.Message({
				id: 55,
				date: 1,
				peerId: new Api.PeerChannel({ channelId: linkedId }),
				message: post,
			})
		}
		assert.equal(
			await f.review(f.input(101, "17", { message: "Спасибо" })),
			true,
			`${about} / ${post}`,
		)
		assert.equal(f.bans.length, 1, `${about} / ${post}`)
		assert.deepEqual(f.deletes, [[chatId.slice(4), [101], true]], `${about} / ${post}`)
		assert.deepEqual(f.sources, ["channel"], `${about} / ${post}`)
		if (post) assert.ok(f.calls.includes("read-post"), post)
	}
})

it("keeps real users, active chatters and questions on the normal path", async (t) => {
	for (const [label, setup, text] of [
		[
			"premium with many chats",
			(f: ReturnType<typeof fixture>) => {
				f.state.linked = false
				f.state.about = ""
				f.state.firstName = "Элина"
				f.state.lastName = "Мартинова"
				f.state.commonChatsCount = 30
				f.state.premium = true
			},
			"Ждать до 2027 года слишком долго.",
		],
		[
			"low-trust generic praise without channel",
			(f: ReturnType<typeof fixture>) => {
				f.state.linked = false
				f.state.about = ""
				f.state.firstName = "Элина"
				f.state.commonChatsCount = 0
				f.state.premium = false
			},
			"Звучит мило",
		],
		[
			"benign linked channel generic praise with zero chats",
			(f: ReturnType<typeof fixture>) => {
				f.state.title = "Мой канал"
				f.state.about = ""
				f.state.firstName = "Алиса"
				f.state.commonChatsCount = 0
				f.state.premium = false
			},
			"Звучит мило",
		],
		[
			"benign linked channel generic praise with one chat",
			(f: ReturnType<typeof fixture>) => {
				f.state.title = "Мой канал"
				f.state.about = ""
				f.state.firstName = "Полина"
				f.state.commonChatsCount = 1
				f.state.premium = false
			},
			"Классный постер",
		],
		[
			"no channel strong AI comment with one common chat",
			(f: ReturnType<typeof fixture>) => {
				f.state.linked = false
				f.state.about = ""
				f.state.firstName = "Элина"
				f.state.lastName = "Мартинова"
				f.state.commonChatsCount = 1
				f.state.premium = false
			},
			"Ждать до 2027 года слишком долго.",
		],
		[
			"premium with linked channel and strong AI comment",
			(f: ReturnType<typeof fixture>) => {
				f.state.title = "Мой канал"
				f.state.about = ""
				f.state.firstName = "Элина"
				f.state.commonChatsCount = 0
				f.state.premium = true
			},
			"Ждать до 2027 года слишком долго.",
		],
		[
			"active chatter with linked channel",
			(f: ReturnType<typeof fixture>) => {
				f.state.title = "Airborne Crew"
				f.state.about = ""
				f.state.firstName = "Eliss"
				f.state.commonChatsCount = 0
				f.state.premium = false
			},
			"Ураа",
		],
		[
			"active chatter comment",
			(f: ReturnType<typeof fixture>) => {
				f.state.title = "Airborne Crew"
				f.state.about = ""
				f.state.firstName = "Eliss"
				f.state.commonChatsCount = 0
				f.state.premium = false
			},
			"О комменты добавили",
		],
		[
			"Rocky209",
			(f: ReturnType<typeof fixture>) => {
				f.state.title = "Airborne Crew"
				f.state.about = ""
				f.state.firstName = "Rocky209"
				f.state.commonChatsCount = 0
				f.state.premium = false
			},
			"Ебат так быстро?",
		],
		[
			"question",
			(f: ReturnType<typeof fixture>) => {
				f.state.title = "Мой канал"
				f.state.about = ""
				f.state.firstName = "Элина"
				f.state.commonChatsCount = 0
				f.state.premium = false
			},
			"Стоит смотреть?",
		],
		[
			"concrete comment",
			(f: ReturnType<typeof fixture>) => {
				f.state.title = "Мой канал"
				f.state.about = ""
				f.state.firstName = "Элина"
				f.state.commonChatsCount = 0
				f.state.premium = false
			},
			"Мне понравилась рисовка",
		],
	] as const) {
		const f = fixture(t)
		setup(f)
		assert.equal(await f.review(f.input(101, "17", { message: text })), false, label)
		assert.deepEqual(f.bans, [], label)
		assert.deepEqual(f.deletes, [], label)
		assert.deepEqual(f.records, [], label)
		assert.ok(f.current.has(101), label)
	}
})

it("degrades extra detail RPC failures to clear while keeping strong and composite verdicts", async (t) => {
	const normal = fixture(t)
	normal.state.title = "Мой канал"
	normal.state.about = ""
	normal.state.channelDetailsError = Error("network")
	const normalDiagnostics: string[] = []
	const normalInput = normal.input(101, "17", { message: "Спасибо" })
	normalInput.diagnose = (code) => normalDiagnostics.push(code)
	assert.equal(await normal.review(normalInput), false)
	assert.deepEqual(normal.bans, [])
	assert.deepEqual(normal.deletes, [])
	assert.equal(normal.profiles(), 1)
	assert.ok(normal.calls.includes("channels.GetFullChannel"))
	assert.deepEqual(normalDiagnostics, ["channel-about-failed", "clear"])

	const strong = fixture(t)
	strong.state.title = "ИИ РАЗДЕНЕТ 👀"
	strong.state.channelDetailsError = Error("network")
	assert.equal(await strong.review(strong.input(101, "17", { message: "Спасибо" })), true)
	assert.equal(strong.bans.length, 1)
	assert.deepEqual(strong.sources, ["channel"])
	assert.equal(strong.calls.includes("channels.GetFullChannel"), false)

	const composite = fixture(t)
	composite.state.title = "Мой канал"
	composite.state.about = ""
	composite.state.channelDetailsError = Error("network")
	composite.state.firstName = "Элина"
	composite.state.commonChatsCount = 1
	composite.state.premium = false
	const compositeDiagnostics: string[] = []
	const compositeInput = composite.input(101, "17", {
		message: "Ждать до 2027 года слишком долго.",
	})
	compositeInput.diagnose = (code) => compositeDiagnostics.push(code)
	assert.equal(await composite.review(compositeInput), true)
	assert.equal(composite.bans.length, 1)
	assert.deepEqual(composite.deletes, [[chatId.slice(4), [101], true]])
	assert.deepEqual(composite.sources, ["spam"])
	assert.ok(compositeDiagnostics.includes("channel-about-failed"))
})

it("keeps comments from ordinary channels and normal 18+ bios on the normal path", async (t) => {
	for (const [title, about] of [
		["Nyan канал", "Мой блог об аниме"],
		["Astrea | Аниме Новости", "Мне 18+"],
		["Мой блог об аниме", "18+ студент"],
		["Художник | Арт", "18+ арт"],
		["Python | Разработка", "18+ игры"],
		["Nyan канал", "Мне 18+, люблю хентай и аниме"],
		["Nyan канал", "люблю хентай, @anya"],
		["Мой блог об аниме", "18+, люблю сливы"],
		["Обычный канал", "Мне 18+, взрослый человек"],
		["Обычный канал", "Мне 18+, люблю секс"],
		["Как настроить VPN", "для телефона, ноутбука и планшета"],
		["Про VPN и безопасность", "VPN обсуждение"],
		["VPN", "25 лет"],
		["VPN и безопасность", "мне 25 лет"],
		["Обычный канал", "люблю VPN и скидки"],
		["Обычный канал", "VPN, free"],
		["VPN обзор", "Обзоры VPN. Пишите @admin"],
		["Безопасность в сети", "VPN, t.me/x"],
		["Хентай арт", "художник, рисую аниме"],
		["Porn art", "художник, рисую аниме"],
		["Хентай клуб", ""],
		["Дрочильня", ""],
	] as const) {
		const f = fixture(t)
		f.state.title = title
		f.state.about = about
		assert.equal(await f.review(f.input()), false, `${title} / ${about}`)
		assert.deepEqual(f.bans, [], title)
		assert.deepEqual(f.deletes, [], title)
		assert.deepEqual(f.records, [], title)
		assert.ok(f.current.has(101), title)
	}
})

it("does not ban bio-only normal VPN or NSFW hobby profiles", async (t) => {
	for (const about of [
		"VPN, t.me/x",
		"Обзоры VPN. Пишите @admin",
		"художник, рисую аниме",
		"люблю хентай и аниме",
	]) {
		const f = fixture(t)
		f.state.linked = false
		f.state.about = about
		assert.equal(await f.review(f.input()), false, about)
		assert.deepEqual(f.bans, [], about)
		assert.deepEqual(f.deletes, [], about)
		assert.deepEqual(f.records, [], about)
		assert.ok(f.current.has(101), about)
	}
})

it("returns false instead of swallowing when a marked review expires", async (t) => {
	const f = fixture(t)
	f.state.beforeProfile = () => {
		f.state.now += 90_000
	}
	assert.equal(await f.review(f.input(101)), false)
	assert.deepEqual(f.bans, [])
	assert.deepEqual(f.deletes, [])
	assert.deepEqual(f.records, [])
	assert.ok(f.current.has(101))
	f.state.beforeProfile = () => {}
	assert.equal(await f.review(f.input(103)), true)
	assert.equal(f.bans.length, 1)
})

it("does not swallow a marked comment on a transient read error and retries after the short cache", async (t) => {
	const f = fixture(t)
	let fail = true
	f.state.beforeProfile = async () => {
		if (fail) throw Error("network")
	}
	assert.equal(await f.review(f.input(101)), false)
	assert.equal(f.profiles(), 1)
	assert.deepEqual(f.bans, [])
	f.state.now += 29_999
	assert.equal(await f.review(f.input(102)), false)
	assert.equal(f.profiles(), 1)
	f.state.now += 1
	fail = false
	assert.equal(await f.review(f.input(103)), true)
	assert.equal(f.profiles(), 2)
	assert.equal(f.bans.length, 1)
	assert.deepEqual(f.records, [
		["ban", 103],
		["delete", 103],
	])
})

it("recovers after an unconfirmed ban write once the short cache expires", async (t) => {
	const f = fixture(t)
	let fail = true
	f.state.onBan = () => {
		if (fail) throw Error("lost acknowledgement")
	}
	assert.equal(await f.review(f.input(101)), false)
	assert.equal(f.bans.length, 1)
	f.state.now += 29_999
	assert.equal(await f.review(f.input(102)), false)
	assert.equal(f.bans.length, 1)
	f.state.now += 1
	fail = false
	assert.equal(await f.review(f.input(103)), true)
	assert.equal(f.bans.length, 2)
	assert.deepEqual(f.records, [
		["ban", 103],
		["delete", 103],
	])
})
