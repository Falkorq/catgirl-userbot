import assert from "node:assert/strict"
import { it, type TestContext } from "node:test"
import bigInt from "big-integer"
import { Api, type TelegramClient } from "telegram"
import { resolveConfig } from "../config.js"
import { MODERATION_MAX_DELETE_IDS } from "../moderation.js"
import { peerCache } from "../peer-cache.js"
import { createSpamCleanup, moderationOptIn } from "../spam-cleanup.js"

const room = "-1001234567890"
const otherRoom = "-1001234567891"
const author = "17"
const pitch = "🔥 Есть работа на завтра!\nОплата 5 000 ₽ за выход. Пишите в личные сообщения"
const start = Date.UTC(2026, 0, 1)
const user = (id = author) => new Api.PeerUser({ userId: bigInt(id) })
const channel = (chat = room) => new Api.PeerChannel({ channelId: bigInt(chat.slice(4)) })
const post = (
	id: number,
	parent = 70,
	patch: Partial<ConstructorParameters<typeof Api.Message>[0]> = {},
) =>
	new Api.Message({
		id,
		date: start / 1000,
		fromId: user(),
		peerId: channel(),
		message: pitch,
		replyTo: new Api.MessageReplyHeader({ replyToMsgId: parent }),
		...patch,
	})
const banned = (viewMessages = true, untilDate = 0, peer: Api.TypePeer = user()) =>
	new Api.ChannelParticipantBanned({
		peer,
		date: start / 1000,
		kickedBy: bigInt.one,
		bannedRights: new Api.ChatBannedRights({ viewMessages, sendMessages: true, untilDate }),
	})
const affected = (ptsCount = 1) => new Api.messages.AffectedMessages({ pts: 123, ptsCount })

type CleanupParams = Parameters<ReturnType<typeof createSpamCleanup>["cleanup"]>[0]
function fixture(t: TestContext) {
	const accountId = t.name
	t.after(() => peerCache.clear(accountId))
	const current = new Map<number, Api.Message>()
	const requests: number[][] = []
	const records: number[] = []
	const reads: number[][] = []
	const rpcCalls: string[] = []
	const state = {
		now: start,
		enabled: true,
		unchanged: false,
		participant: banned() as Api.TypeChannelParticipant,
		participantError: undefined as Error | undefined,
		users: [new Api.User({ id: bigInt(author) })],
		beforeRead: () => {},
		onDelete: async (ids: number[]) => {
			for (const id of ids) current.delete(id)
			return [affected(ids.length)]
		},
		read: (ids: number[]): (Api.TypeMessage | undefined)[] => ids.map((id) => current.get(id)),
	}
	const book = createSpamCleanup(() => state.now)
	const client = {
		getInputEntity: async (peer: Api.TypePeer) => {
			if (peer instanceof Api.PeerUser)
				return new Api.InputPeerUser({ userId: peer.userId, accessHash: bigInt.one })
			if (peer instanceof Api.PeerChannel)
				return new Api.InputPeerChannel({ channelId: peer.channelId, accessHash: bigInt.one })
			throw Error("unexpected peer")
		},
		invoke: async (rpc: Api.channels.GetParticipant | Api.channels.GetMessages) => {
			if (rpc instanceof Api.channels.GetMessages) {
				assert.ok(rpc.channel instanceof Api.InputPeerChannel)
				assert.equal(String(rpc.channel.channelId), room.slice(4))
				const ids = rpc.id.map((x) => {
					assert.ok(x instanceof Api.InputMessageID)
					return x.id
				})
				reads.push(ids)
				const messages = state.read(ids).map((m, i) => m ?? new Api.MessageEmpty({ id: ids[i] }))
				return state.unchanged
					? new Api.messages.MessagesNotModified({ count: ids.length })
					: { messages }
			}
			rpcCalls.push(rpc.className)
			assert.ok(rpc instanceof Api.channels.GetParticipant)
			assert.ok(rpc.channel instanceof Api.InputPeerChannel)
			assert.ok(rpc.participant instanceof Api.InputPeerUser)
			assert.equal(String(rpc.channel.channelId), room.slice(4))
			assert.equal(String(rpc.participant.userId), author)
			if (state.participantError) throw state.participantError
			return { participant: state.participant, users: state.users }
		},
		getMessages: async (peer: Api.InputPeerChannel, { ids }: { ids: number[] }) => {
			assert.equal(String(peer.channelId), room.slice(4))
			reads.push([...ids])
			state.beforeRead()
			return state.read(ids)
		},
		deleteMessages: async (
			peer: Api.InputPeerChannel,
			ids: number[],
			options: { revoke: boolean },
		) => {
			assert.equal(String(peer.channelId), room.slice(4))
			assert.equal(options.revoke, true)
			requests.push([...ids])
			return state.onDelete(ids)
		},
	} as unknown as TelegramClient
	const params: CleanupParams = {
		accountId,
		client,
		chatId: room,
		senderId: author,
		messageId: 101,
		selfId: "99",
		trustedIds: ["7", "8", "9"],
		stillAllowed: () => state.enabled,
		canDelete: async () => {},
		record: async (id) => {
			records.push(id)
		},
	}
	const observe = (message: Api.Message, senderId = author) => {
		current.set(message.id, message)
		book.observe(room, senderId, message)
	}
	return { book, state, current, observe, params, requests, records, reads, rpcCalls }
}

it("needs an exact enabled group, sender and independent cleanup policy before opting in", () => {
	const live = { allowFrom: [author], cleanSpamAfterBan: true, moderation: true }
	const allowed = (cfg: ReturnType<typeof resolveConfig>, chat = room, sender = author) =>
		moderationOptIn(cfg, chat, sender, "cleanSpamAfterBan")
	const cfg = resolveConfig({ groups: { [room]: live } })
	assert.ok(allowed(cfg))
	assert.ok(!moderationOptIn(cfg, room, author, "deleteAdminBotByReply"))
	assert.ok(!allowed(cfg, otherRoom))
	assert.ok(!allowed(cfg, room, "18"))
	for (const group of [
		{ ...live, enabled: false },
		{ ...live, moderation: false },
		{ ...live, cleanSpamAfterBan: false },
		{ allowFrom: [author], moderation: true },
		{ allowFrom: [author], cleanSpamAfterBan: true },
	]) {
		assert.ok(!allowed(resolveConfig({ groups: { [room]: group } })))
	}
	assert.ok(!allowed(resolveConfig({ groups: { "*": live } })))
	assert.ok(!allowed(resolveConfig({ groups: { [room]: live }, denyFrom: [author] })))
	assert.ok(!allowed(resolveConfig({ groups: { [room]: live }, groupPolicy: "disabled" })))
	assert.ok(!allowed(resolveConfig({ groups: { "17": live } }), "17"))
})

it("cleans both posts once after one verified ban, without touching a normal reply, another sender, or another group", async (t) => {
	const { book, observe, params, current, requests, reads, records, rpcCalls } = fixture(t)
	observe(post(101, 70))
	observe(post(101, 70))
	observe(post(102, 70, { message: "а когда вторая серия?" }))
	observe(post(103, 80, { fromId: user("18") }), "18")
	observe(post(104, 80))
	book.observe(otherRoom, author, post(105, 80, { peerId: channel(otherRoom) }))
	assert.ok(!book.has(room, author, 102))
	assert.ok(!book.has(room, author, 103))
	assert.ok(book.has(room, "18", 103))
	assert.ok(!book.has(room, author, 105))
	assert.equal(book.recent(room), undefined)
	const a = await book.cleanup(params)
	assert.equal(a.status, "banned")
	assert.equal(a.deleted, 2)
	assert.equal(a.failed, false)
	assert.deepEqual(reads, [
		[101, 104],
		[101, 104],
	])
	assert.deepEqual(requests, [[101, 104]])
	assert.deepEqual(records, [101, 104])
	assert.deepEqual([...current.keys()], [102, 103])
	assert.equal((await book.cleanup({ ...params, messageId: 104 })).status, "already-handled")
	assert.equal(requests.length, 1)
	assert.equal(rpcCalls.length, 1)
	assert.match(book.recent(room) ?? "", /2/u)
	assert.doesNotMatch(book.recent(room) ?? "", /работа|5000|1234567890/u)
	assert.equal(book.recent(otherRoom), undefined)
})

it("cleans short-shift spam under two channel posts only after confirming the ban", async (t) => {
	const { book, state, params, observe, requests, records, rpcCalls } = fixture(t)
	const message =
		"Добрый вечер! На завтра нужен человек, есть подработка на пару часов, оплачу сразу после работы 3 к, по всем вопросам писать в лс"
	state.participant = new Api.ChannelParticipant({ userId: bigInt(author), date: start / 1000 })
	observe(post(101, 70, { message }))
	assert.equal(book.has(room, author, 101), true)
	assert.equal((await book.cleanup(params)).status, "unverified")
	assert.deepEqual(requests, [])
	state.now += 8_000
	observe(post(102, 80, { message, date: state.now / 1000 }))
	observe(post(103, 80, { message: `Это спам: ${message}` }))
	state.participant = banned()
	assert.equal((await book.cleanup(params)).deleted, 2)
	assert.equal((await book.cleanup({ ...params, messageId: 102 })).status, "already-handled")
	assert.deepEqual(requests, [[101, 102]])
	assert.deepEqual(records, [101, 102])
	assert.deepEqual(rpcCalls, ["channels.GetParticipant", "channels.GetParticipant"])
})

it("rejects forwarded content, other peers, quotes, bot relays, posts and album contexts before tracking", async (t) => {
	const { book, observe, params, requests, rpcCalls } = fixture(t)
	const fwd = new Api.MessageFwdHeader({ fromId: user("18"), date: start / 1000 })
	const quote = (opts: ConstructorParameters<typeof Api.MessageReplyHeader>[0]) => ({
		replyTo: new Api.MessageReplyHeader({ replyToMsgId: 70, ...opts }),
	})
	for (const patch of [
		{ fwdFrom: fwd },
		{ out: true },
		{ post: true },
		{ groupedId: bigInt.one },
		{ viaBotId: bigInt.one },
		{ peerId: channel(otherRoom) },
		{ peerId: user() },
		{ fromId: channel() },
		{ fromId: user("18") },
		quote({ quoteText: "реклама" }),
		quote({ quote: true }),
		quote({ replyToScheduled: true }),
		quote({ replyFrom: fwd }),
		quote({ replyToPeerId: channel(otherRoom) }),
		{ message: `мне прислали ${pitch}` },
	]) {
		observe(post(101, 70, patch))
		assert.equal(book.has(room, author, 101), false, JSON.stringify(patch))
	}
	assert.equal((await book.cleanup(params)).status, "unverified")
	assert.deepEqual([requests, rpcCalls], [[], []])
})

it("re-reads the exact IDs and skips edits, changed authors and newly forwarded content", async (t) => {
	const { book, observe, params, current, requests, records } = fixture(t)
	for (let id = 101; id <= 106; id++) observe(post(id))
	current.set(102, post(102, 70, { message: "уже обычная беседа" }))
	current.set(103, post(103, 70, { message: pitch.replace("5 000", "6 000") }))
	current.set(104, post(104, 70, { fromId: user("18") }))
	current.set(105, post(105, 70, { fwdFrom: new Api.MessageFwdHeader({ date: start / 1000 }) }))
	current.delete(106)
	const result = await book.cleanup(params)
	assert.equal(result.deleted, 1)
	assert.deepEqual(requests, [[101]])
	assert.deepEqual(records, [101])
})

it("refuses self, trusted people, absent identity, disabled policy, missing permissions and policy changes during a read", async (t) => {
	const { book, observe, state, params, requests, reads, records, rpcCalls } = fixture(t)
	observe(post(101))
	for (const patch of [
		{ selfId: "" },
		{ selfId: author },
		{ trustedIds: [author] },
		{ stillAllowed: () => false },
		{ messageId: 102 },
		{ chatId: otherRoom },
		{ senderId: "18" },
	]) {
		assert.equal((await book.cleanup({ ...params, ...patch })).status, "unverified")
	}
	assert.deepEqual(rpcCalls, [])
	const noRights = await book.cleanup({
		...params,
		canDelete: async () => {
			throw Error("CHAT_ADMIN_REQUIRED")
		},
	})
	assert.equal(noRights.failed, true)
	assert.deepEqual(reads, [])
	state.beforeRead = () => {
		state.enabled = false
	}
	assert.equal((await book.cleanup(params)).failed, true)
	assert.deepEqual([requests, records], [[], []])
})

it("requires a current view ban of the same human, never a mute, an admin, a bot, or an unverifiable profile", async (t) => {
	const { book, observe, state, params, requests, reads } = fixture(t)
	observe(post(101))
	for (const participant of [
		new Api.ChannelParticipantLeft({ peer: user() }),
		new Api.ChannelParticipant({ userId: bigInt(author), date: start / 1000 }),
		new Api.ChannelParticipantAdmin({
			userId: bigInt(author),
			promotedBy: bigInt.one,
			date: start / 1000,
			adminRights: new Api.ChatAdminRights({}),
		}),
		banned(false),
		banned(true, start / 1000),
		banned(true, 0, user("18")),
		banned(true, 0, channel()),
	]) {
		state.participant = participant
		assert.equal((await book.cleanup(params)).status, "unverified")
	}
	state.participant = banned()
	for (const users of [
		[],
		[new Api.User({ id: bigInt(18) })],
		...[{ min: true }, { bot: true }, { deleted: true }].map((flags) => [
			new Api.User({ id: bigInt(author), ...flags }),
		]),
	]) {
		state.users = users
		assert.equal((await book.cleanup(params)).status, "unverified")
	}
	assert.deepEqual([requests, reads], [[], []])
	assert.equal(book.recent(room), undefined)
})

it("expires individual observations and reports, including a pitch that goes stale before delete", async (t) => {
	const { book, observe, state, params, requests } = fixture(t)
	observe(post(101))
	state.now += 60_000
	observe(post(102))
	state.now += 120_000
	assert.equal(book.has(room, author, 101), false)
	assert.equal((await book.cleanup(params)).status, "unverified")
	assert.equal((await book.cleanup({ ...params, messageId: 102 })).deleted, 1)
	assert.deepEqual(requests, [[102]])
	state.now += 180_000
	assert.equal(book.recent(room), undefined)
	observe(post(103))
	state.beforeRead = () => {
		state.now += 180_000
	}
	assert.equal((await book.cleanup({ ...params, messageId: 103 })).deleted, 0)
	assert.deepEqual(requests, [[102]])
})

it("does not repeat an ambiguous or failed delete, even alongside a fresh ad", async (t) => {
	for (const fail of [
		"network",
		"empty",
		"zero",
		"incomplete",
		"still-visible",
		"wrong-id",
		"wrong-peer",
		"unchanged",
		"read-error",
	]) {
		const { book, observe, state, params, requests, records, current } = fixture(t)
		observe(post(101))
		const success = state.onDelete
		const read = state.read
		state.onDelete = async () => {
			if (fail === "network") throw Error("timeout")
			if (fail === "empty") return []
			if (fail === "zero") return [affected(0)]
			if (fail === "incomplete") state.read = () => []
			if (fail === "wrong-id") state.read = () => [new Api.MessageEmpty({ id: 202 })]
			if (fail === "wrong-peer")
				state.read = () => [new Api.MessageEmpty({ id: 101, peerId: channel(otherRoom) })]
			if (fail === "unchanged") state.unchanged = true
			if (fail === "read-error")
				state.read = () => {
					throw Error("MESSAGE_IDS_EMPTY")
				}
			return [affected()]
		}
		const result = await book.cleanup(params)
		assert.equal(result.deleted, 0, fail)
		assert.equal(result.failed, true, fail)
		assert.deepEqual(records, [])
		assert.equal((await book.cleanup(params)).status, "already-handled")
		state.onDelete = success
		state.read = read
		state.unchanged = false
		observe(post(102))
		assert.equal((await book.cleanup({ ...params, messageId: 102 })).deleted, 1)
		assert.deepEqual(requests, [[101], [102]])
		assert.deepEqual(records, [102])
		assert.ok(current.has(101))
	}
})

it("records only matching readback absences and splits writes at the moderation limit", async (t) => {
	const { book, observe, state, params, requests, records } = fixture(t)
	for (let id = 101; id <= 101 + MODERATION_MAX_DELETE_IDS; id++) observe(post(id))
	const read = state.read
	state.read = (ids) =>
		read(ids).map(
			(row, index) =>
				row ?? (ids[index] === 102 ? post(102) : new Api.MessageEmpty({ id: ids[index] })),
		)
	const result = await book.cleanup(params)
	assert.deepEqual(
		requests.map((ids) => ids.length),
		[MODERATION_MAX_DELETE_IDS, 1],
	)
	assert.equal(result.failed, true)
	assert.equal(result.deleted, MODERATION_MAX_DELETE_IDS)
	assert.ok(!records.includes(102))
	assert.equal(records.length, result.deleted)
})

it("reserves the batch before sending so a second concurrent turn cannot repeat a write", async (t) => {
	const { book, observe, state, params, requests, records } = fixture(t)
	observe(post(101, 70))
	observe(post(102, 80))
	const deleted = state.onDelete
	const gate = Promise.withResolvers<void>()
	state.onDelete = async (ids) => {
		await gate.promise
		return deleted(ids)
	}
	const result = Promise.all([book.cleanup(params), book.cleanup({ ...params, messageId: 102 })])
	await new Promise<void>((resolve) => setImmediate(resolve))
	gate.resolve()
	const statuses = await result
	assert.equal(
		statuses.reduce((n, s) => n + s.deleted, 0),
		2,
	)
	assert.deepEqual(requests, [[101, 102]])
	assert.deepEqual(records, [101, 102])
})

it("marks only copies already queued for this author and still requires a fresh Telegram ban", async (t) => {
	const { book, state, params, observe, requests, reads } = fixture(t)
	observe(post(101))
	observe(post(102, 80))
	observe(post(103, 90, { fromId: user("18") }), "18")
	book.observe(otherRoom, author, post(101, 70, { peerId: channel(otherRoom) }))
	book.markBan(room, author)
	observe(post(104, 99))
	assert.equal(book.banSeen(room, author, 101), true)
	assert.equal(book.banSeen(room, author, 102), true)
	assert.equal(book.banSeen(room, "18", 103), false)
	assert.equal(book.banSeen(otherRoom, author, 101), false)
	assert.equal(book.banSeen(room, author, 104), false)
	state.participant = banned(false)
	assert.equal((await book.cleanup(params)).status, "unverified")
	assert.deepEqual([requests, reads], [[], []])
	assert.equal(book.recent(room), undefined)
	state.now += 180_000
	assert.equal(book.banSeen(room, author, 101), false)
})

const evening =
	"Привет,на вечер нужны люди ,есть подработка на пару часов ,заплачу 5 тысяч за работу ,по всем вопросам обращаться в лс"
const unclassified = "условия розыгрыша у меня в профиле"

it("a ban by username or ID without a reply cleans only independently recognized ads", async (t) => {
	const { book, observe, params, current, requests, records } = fixture(t)
	observe(post(101, 70, { message: unclassified }))
	observe(post(102, 71, { message: unclassified }))
	assert.equal(book.afterBan(room, author, undefined, true), undefined)
	observe(post(103, 72))
	observe(post(104, 73, { message: "когда вторая серия?" }))
	assert.equal(book.afterBan(room, author, undefined, true), 103)
	assert.equal((await book.cleanup({ ...params, messageId: 103 })).deleted, 1)
	assert.deepEqual(requests, [[103]])
	assert.deepEqual(records, [103])
	assert.deepEqual([...current.keys()], [101, 102, 104])
})

it("an existing ban cannot turn the replied text or its future copies into cleanup targets", async (t) => {
	const { book, observe, params, requests, rpcCalls } = fixture(t)
	observe(post(101, 70, { message: unclassified }))
	assert.equal(book.afterBan(room, author, 101, false), undefined)
	observe(post(102, 71, { message: unclassified }))
	for (const messageId of [101, 102]) {
		assert.equal(book.has(room, author, messageId), false)
		assert.equal((await book.cleanup({ ...params, messageId })).status, "unverified")
	}
	assert.deepEqual([requests, rpcCalls], [[], []])
	observe(post(103))
	assert.equal(book.afterBan(room, author, 101, false), 103)
	assert.equal((await book.cleanup({ ...params, messageId: 103 })).deleted, 1)
	assert.deepEqual(requests, [[103]])
})

it("refuses a live ban anchor from a different author, room or expired observation", async (t) => {
	const { book, observe, state, params, requests, rpcCalls } = fixture(t)
	observe(post(110, 70, { message: unclassified }))
	state.now += 180000
	const same = { message: unclassified, date: state.now / 1000 }
	observe(post(111, 70, { ...same, fromId: user("18") }), "18")
	book.observe(otherRoom, author, post(112, 71, { ...same, peerId: channel(otherRoom) }))
	observe(post(113, 72, same))
	for (const anchor of [110, 111, 112, 999]) {
		assert.equal(book.afterBan(room, author, anchor, true), undefined)
		assert.equal(book.has(room, author, 113), false)
	}
	assert.equal((await book.cleanup({ ...params, messageId: 113 })).status, "unverified")
	assert.deepEqual([requests, rpcCalls], [[], []])
})

it("late identical messages do not extend the three-minute link established by the fresh ban", async (t) => {
	const { book, observe, state, params, current, requests, rpcCalls } = fixture(t)
	observe(post(101, 70, { message: unclassified }))
	assert.equal(book.afterBan(room, author, 101, true), 101)
	assert.equal((await book.cleanup(params)).deleted, 1)
	state.now = start + 179000
	observe(post(102, 71, { message: unclassified, date: state.now / 1000 }))
	assert.equal(book.has(room, author, 102), true)
	assert.equal((await book.cleanup({ ...params, messageId: 102 })).deleted, 1)
	state.now = start + 180000
	observe(post(103, 72, { message: unclassified, date: state.now / 1000 }))
	assert.equal(book.has(room, author, 103), false)
	assert.equal((await book.cleanup({ ...params, messageId: 103 })).status, "unverified")
	assert.deepEqual(requests, [[101], [102]])
	assert.equal(rpcCalls.length, 2)
	assert.deepEqual([...current.keys()], [103])
})
const follow = () => ({ before: 104, anchor: 103, current: () => true })
it("replays the three evening pitches and the 10:30:39 order without extending automatic deletion", async (t) => {
	const { book, observe, params, state, requests, records, current } = fixture(t)
	for (let i = 0; i < 3; i++) {
		state.now = start + i * 6000
		observe(post(101 + i, 70 + i, { date: state.now / 1000, message: evening }))
	}
	book.markBan(room, author)
	state.now = start + 227000
	assert.equal(book.has(room, author, 103), false)
	assert.equal((await book.cleanup(params)).status, "unverified")
	const order = follow()
	assert.deepEqual(book.followup(room, order), {
		senderId: author,
		messageId: 101,
		ids: [101, 102, 103],
		total: 3,
		confirmed: 0,
	})
	observe(post(109, 91, { date: state.now / 1000, message: evening }))
	assert.equal((await book.cleanup(params, order)).deleted, 3)
	assert.deepEqual(records, [101, 102, 103])
	assert.deepEqual(requests, [[101, 102, 103]])
	assert.ok(current.has(109))
	assert.equal(book.followup(room, order)?.confirmed, 3)
	assert.equal((await book.cleanup(params, order)).status, "already-handled")
	assert.equal(requests.length, 1)
})
it("handles all three copies immediately after a single confirmed live ban and records one receipt per copy", async (t) => {
	const { book, observe, params, state, requests, records } = fixture(t)
	state.participant = new Api.ChannelParticipant({ userId: bigInt(author), date: start / 1000 })
	observe(post(101, 70, { message: evening }))
	assert.equal((await book.cleanup(params)).status, "unverified")
	for (let i = 1; i <= 2; i++) {
		state.now += 6000
		observe(
			post(101 + i, 70 + i, {
				date: state.now / 1000,
				message: evening,
				replyTo: new Api.MessageReplyHeader({ replyToPeerId: channel(), replyToMsgId: 70 + i }),
			}),
		)
	}
	state.participant = banned()
	book.markBan(room, author)
	assert.equal((await book.cleanup(params)).deleted, 3)
	assert.deepEqual(records, [101, 102, 103])
	assert.deepEqual(requests, [records])
	assert.equal((await book.cleanup({ ...params, messageId: 102 })).status, "already-handled")
	state.now = start + 227000
	assert.equal(book.followup(room, follow())?.confirmed, 3)
	assert.equal(requests.length, 1)
})
it("declines a stale, mixed, single-thread, unbanned or superseded cleanup request", async (t) => {
	for (const mode of [
		"one",
		"same",
		"other-author",
		"other-text",
		"expired",
		"no-ban",
		"revoked",
		"late-revoke",
		"different-chat",
		"intervening",
		"unbanned",
		"protected",
		"edit",
	]) {
		const { book, observe, state, requests, params, current } = fixture(t)
		observe(post(101, 70, { message: evening }))
		if (mode !== "one")
			observe(
				post(103, mode === "same" ? 70 : 80, { message: mode === "other-text" ? pitch : evening }),
			)
		if (mode === "other-author")
			observe(post(102, 71, { fromId: user("18"), message: evening }), "18")
		if (mode !== "no-ban") book.markBan(room, author)
		state.now += mode === "expired" ? 300000 : 218000
		let valid = mode !== "revoked"
		const order = { ...follow(), current: () => valid }
		if (mode === "intervening") order.anchor = 102
		if (mode === "late-revoke")
			state.beforeRead = () => {
				valid = false
			}
		if (mode === "unbanned")
			state.participant = new Api.ChannelParticipant({ userId: bigInt(author), date: start / 1000 })
		if (mode === "protected") params.trustedIds = [author]
		if (mode === "different-chat") params.chatId = otherRoom
		if (mode === "edit") {
			current.set(101, post(101, 70, { message: evening, editDate: start / 1000 + 99 }))
			current.set(103, post(103, 80, { message: "другое" }))
		}
		await book.cleanup(params, order)
		assert.deepEqual(requests, [], mode)
	}
})
it("does not repeat an ambiguous cleanup from an explicit follow-up", async (t) => {
	const { book, observe, params, state, requests } = fixture(t)
	observe(post(101, 70))
	observe(post(103, 71))
	state.onDelete = async () => {
		throw Error("no acknowledgement")
	}
	assert.equal((await book.cleanup(params)).failed, true)
	state.now += 220000
	assert.equal(book.followup(room, follow())?.confirmed, 0)
	assert.equal((await book.cleanup(params, follow())).status, "already-handled")
	assert.deepEqual(requests, [[101, 103]])
})

it("links only the reviewed comment at 599 seconds, never identical earlier or later replies", async (t) => {
	const { book, observe, state, params, current, requests, records, reads } = fixture(t)
	observe(post(101, 70, { message: unclassified }))
	observe(post(102, 71, { message: unclassified }))
	state.now = start + 599_000
	const copy = { message: unclassified, date: state.now / 1000 }
	observe(post(103, 72, copy))
	assert.equal(book.has(room, author, 101), false)
	assert.equal(book.linkExact(room, author, 101), true)
	assert.equal(book.has(room, author, 101), true)
	observe(post(104, 73, copy))
	for (const id of [102, 103, 104]) assert.equal(book.has(room, author, id), false)
	assert.equal((await book.cleanup(params)).deleted, 1)
	assert.deepEqual(reads, [[101], [101]])
	assert.deepEqual(requests, [[101]])
	assert.deepEqual(records, [101])
	assert.deepEqual([...current.keys()], [102, 103, 104])
	assert.equal(book.linkExact(room, author, 101), false)
})

it("an exact link never extends the original ten-minute deadline, even during a Telegram read", async (t) => {
	for (const duringRead of [false, true]) {
		const { book, observe, state, params, requests, records } = fixture(t)
		observe(post(101, 70, { message: unclassified }))
		state.now = start + 599_000
		assert.equal(book.linkExact(room, author, 101), true)
		assert.equal(book.has(room, author, 101), true)
		const expire = () => {
			state.now = start + 600_000
		}
		if (duringRead) state.beforeRead = expire
		else expire()
		assert.equal((await book.cleanup(params)).deleted, 0)
		assert.equal(book.has(room, author, 101), false)
		assert.equal(book.linkExact(room, author, 101), false)
		assert.deepEqual([requests, records], [[], []])
	}
})

it("requires the exact observed room, author and unedited message for a staff ban link", async (t) => {
	const { book, observe, state, params, requests, rpcCalls } = fixture(t)
	observe(post(101, 70, { message: unclassified, editDate: start / 1000 }))
	observe(post(102, 70, { message: unclassified }))
	state.now = start + 400_000
	assert.equal(book.linkExact(room, author, 101), false)
	assert.equal(book.linkExact(otherRoom, author, 102), false)
	assert.equal(book.linkExact(room, "18", 102), false)
	assert.equal(book.linkExact(room, author, 103), false)
	assert.equal(book.has(room, author, 102), false)
	assert.equal((await book.cleanup(params)).status, "unverified")
	assert.deepEqual([requests, rpcCalls], [[], []])
})

it("revalidates an exact comment against the live ban, author, content, peer and edit timestamp", async (t) => {
	for (const mode of ["unbanned", "author", "content", "room", "edited", "missing"]) {
		const { book, observe, params, state, current, requests, records } = fixture(t)
		observe(post(101, 70, { message: unclassified }))
		state.now = start + 400_000
		assert.equal(book.linkExact(room, author, 101), true)
		if (mode === "unbanned") state.participant = banned(false)
		if (mode === "missing") current.delete(101)
		else
			current.set(
				101,
				post(101, 70, {
					message: mode === "content" ? "другое сообщение" : unclassified,
					fromId: mode === "author" ? user("18") : user(),
					peerId: mode === "room" ? channel(otherRoom) : channel(),
					editDate: mode === "edited" ? state.now / 1000 : undefined,
				}),
			)
		assert.equal((await book.cleanup(params)).deleted, 0, mode)
		assert.deepEqual([requests, records], [[], []], mode)
	}
})

it("a staff link cannot reopen an uncertain deletion attempt", async (t) => {
	const { book, observe, state, params, requests, records } = fixture(t)
	observe(post(101, 70, { message: unclassified }))
	assert.equal(book.linkExact(room, author, 101), true)
	state.onDelete = async () => {
		throw Error("acknowledgement lost")
	}
	assert.equal((await book.cleanup(params)).failed, true)
	state.now = start + 599_000
	assert.equal(book.linkExact(room, author, 101), false)
	assert.equal((await book.cleanup(params)).deleted, 0)
	assert.deepEqual(requests, [[101]])
	assert.deepEqual(records, [])
})

it("requires explicit authorization to delete when GetParticipant rejects a non-participant", async (t) => {
	const { book, observe, state, params, requests, records, rpcCalls } = fixture(t)
	observe(post(101))
	state.participantError = Object.assign(Error("400: USER_NOT_PARTICIPANT"), {
		code: 400,
		errorMessage: "USER_NOT_PARTICIPANT",
	})
	assert.equal((await book.cleanup(params)).status, "unverified")
	assert.equal(rpcCalls.length, 1)
	assert.deepEqual([requests, records], [[], []])
	assert.equal(book.recent(room), undefined)
})

it("deletes only the exact verified non-participant comment without reporting a ban", async (t) => {
	const { book, observe, state, params, requests, records, rpcCalls, current } = fixture(t)
	observe(post(101))
	observe(post(102, 80))
	state.participantError = Object.assign(Error("400: USER_NOT_PARTICIPANT"), {
		code: 400,
		errorMessage: "USER_NOT_PARTICIPANT",
	})
	assert.deepEqual(await book.cleanup({ ...params, verifiedNonParticipant: true }), {
		status: "deleted",
		deleted: 1,
		failed: false,
	})
	assert.equal(rpcCalls.length, 0)
	assert.deepEqual(requests, [[101]])
	assert.deepEqual(records, [101])
	assert.equal(book.recent(room), undefined)
	assert.equal(book.banSeen(room, author, 101), false)
	assert.equal(book.banSeen(room, author, 102), false)
	assert.equal(current.has(101), false)
	assert.equal(current.has(102), true)
	assert.equal(
		(await book.cleanup({ ...params, verifiedNonParticipant: true })).status,
		"already-handled",
	)
	assert.deepEqual(requests, [[101]])
})
