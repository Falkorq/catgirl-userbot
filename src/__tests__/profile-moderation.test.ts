import assert from "node:assert/strict"
import { it, type TestContext } from "node:test"
import bigInt from "big-integer"
import { Api, type TelegramClient } from "telegram"
import { resolveConfig } from "../config.js"
import { peerCache } from "../peer-cache.js"
import { createProfileModerator, profilePolicy } from "../profile-moderation.js"
import { createSpamCleanup } from "../spam-cleanup.js"

const start = Date.UTC(2026, 0, 1)
const chatId = "-1001234567890"
const linkedId = bigInt(9000000102)
type Review = Parameters<ReturnType<typeof createProfileModerator>>[0]
type Patch = Partial<ConstructorParameters<typeof Api.Message>[0]>
type RPC =
	| Api.users.GetFullUser
	| Api.channels.GetChannels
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
		enabled: true,
		admin: false,
		beforeProfile: async () => {},
		beforeParticipant: () => {},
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
					commonChatsCount: 1,
					settings: new Api.PeerSettings({}),
					notifySettings: new Api.PeerNotifySettings({}),
				})
				// A missing optional field is null on the wire in GramJS, unlike a
				// manually constructed TL object where omitted values are undefined.
				Object.assign(fullUser, { personalPhoto: null })
				return new Api.users.UserFull({
					fullUser,
					users: [new Api.User({ id, photo: state.photo })],
					chats: state.linked ? [channel()] : [],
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
				return { participant: participant(id), users: [new Api.User({ id })] }
			}
			bans.push(rpc)
			state.onBan()
			banned.add(String(id))
			return {}
		},
		getMessages: async (peer: Api.InputPeerChannel, { ids }: { ids: number[] }) => {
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
			f.state.about = "фото 18+"
			f.state.photo = undefined
			f.state.beforeProfile = async () => {
				if (f.profiles() === 2) f.state.about = "другой текст 18+"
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
	for (const reason of ["disabled", "admin", "rights", "stale"]) {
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
		assert.equal(await f.review(f.input()), true, reason)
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

it("limits concurrent profile lookups and releases slots when they finish", async (t) => {
	const f = fixture(t)
	f.state.title = "обычный канал"
	const gate = Promise.withResolvers<void>()
	f.state.beforeProfile = () => gate.promise
	const runs = ["17", "18", "19", "20"].map((sender, i) => f.review(f.input(101 + i, sender)))
	const overflow = f.input(105, "21")
	const skipped = f.review(overflow)
	gate.resolve()
	assert.equal(await skipped, false)
	assert.deepEqual(await Promise.all(runs), [false, false, false, false])
	assert.equal(f.profiles(), 4)
	assert.equal(await f.review(overflow), false)
	assert.equal(f.profiles(), 5)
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

it("never repeats an uncertain ban or delete and records only acknowledged actions", async (t) => {
	for (const action of ["ban", "delete"]) {
		const f = fixture(t)
		const lost = () => {
			throw Error("lost acknowledgement")
		}
		if (action === "ban") f.state.onBan = lost
		else f.state.onDelete = lost
		const p = f.input()
		assert.equal(await f.review(p), true)
		assert.equal(await f.review(p), true)
		assert.equal(f.bans.length, 1)
		assert.equal(f.deletes.length, action === "ban" ? 0 : 1)
		assert.deepEqual(f.records, action === "ban" ? [] : [["ban", 101]])
		assert.equal(f.profiles(), 1)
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
