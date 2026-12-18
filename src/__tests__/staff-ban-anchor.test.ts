import assert from "node:assert/strict"
import { it, type TestContext } from "node:test"
import bigInt from "big-integer"
import { Api, type TelegramClient } from "telegram"
import { peerCache } from "../peer-cache.js"
import { resolveStaffBanAnchor } from "../staff-ban-anchor.js"

const start = Date.UTC(2026, 0, 1)
const channel = (id = 12345) => new Api.PeerChannel({ channelId: bigInt(id) })
const reply = (id: number, patch: ConstructorParameters<typeof Api.MessageReplyHeader>[0] = {}) =>
	new Api.MessageReplyHeader({ replyToMsgId: id, ...patch })
function post(
	id: number,
	author: number,
	patch: Partial<ConstructorParameters<typeof Api.Message>[0]> = {},
) {
	return new Api.Message({
		id,
		date: start / 1000 + (id - 106) * 60,
		peerId: channel(),
		fromId: new Api.PeerUser({ userId: bigInt(author) }),
		out: author === 99,
		message: "сообщение",
		replyTo: reply(id - 1),
		...patch,
	})
}

function fixture(t: TestContext) {
	const accountId = t.name
	t.after(() => peerCache.clear(accountId))
	const state = { now: start, allowed: true, onRead: (_id: number) => {} }
	const reads: number[] = []
	const history = new Map(
		[17, 7, 99, 7, 99, 7].map((author, i) => [101 + i, post(101 + i, author)] as const),
	)
	const client = {
		getInputEntity: async (peer: Api.TypePeer) => {
			assert.ok(peer instanceof Api.PeerChannel)
			return new Api.InputPeerChannel({ channelId: peer.channelId, accessHash: bigInt.one })
		},
		getMessages: async (peer: Api.InputPeerChannel, q: { ids: number[] }) => {
			assert.ok(peer instanceof Api.InputPeerChannel)
			assert.equal(peer.channelId.toString(), "12345")
			assert.equal(q.ids.length, 1)
			reads.push(q.ids[0])
			state.onRead(q.ids[0])
			return q.ids.map((id) => history.get(id))
		},
	} as unknown as TelegramClient
	const params = {
		client,
		accountId,
		chatId: "-10012345",
		message: post(106, 7),
		actorId: "7",
		selfId: "99",
		targetId: "17",
		trustedIds: ["7", "8", "9"],
		stillAllowed: () => state.allowed,
	}
	const resolve = (patch: Partial<typeof params> = {}) =>
		resolveStaffBanAnchor({ ...params, ...patch }, () => state.now)
	return { resolve, history, reads, state }
}

it("follows a five-hop staff and Yuki review only up to the banned author's comment", async (t) => {
	const { resolve, history, reads } = fixture(t)
	history.set(101, post(101, 17, { replyTo: reply(70, { replyToPeerId: channel() }) }))
	assert.equal(await resolve(), 101)
	assert.deepEqual(reads, [106, 105, 104, 103, 102, 101])
})

it("accepts a direct reply but never traverses a different target or a second staff member", async (t) => {
	const { resolve, history } = fixture(t)
	const message = post(106, 7, { replyTo: reply(101) })
	history.set(106, message)
	assert.equal(await resolve({ message }), 101)
	assert.equal(await resolve({ message, targetId: "18" }), undefined)
	history.set(106, post(106, 7))
	for (const author of [8, 18, 99]) {
		history.set(104, post(104, author, { out: false }))
		assert.equal(await resolve(), undefined)
	}
})

it("requires a live staff sender, a numeric channel and an unprotected target before reading", async (t) => {
	const { resolve, reads } = fixture(t)
	for (const patch of [
		{ trustedIds: [] },
		{ actorId: "8" },
		{ targetId: "99" },
		{ targetId: "8" },
		{ targetId: "0" },
		{ selfId: "" },
		{ chatId: "-12345" },
		{ stillAllowed: () => false },
		{ message: post(106, 7, { editDate: 11 }) },
		{ message: post(106, 7, { replyTo: undefined }) },
		{ message: post(106, 7, { replyTo: reply(105, { replyToPeerId: channel(42) }) }) },
	])
		assert.equal(await resolve(patch), undefined)
	assert.deepEqual(reads, [])
})

it("rejects altered staff instructions, wrong peers, edited, forwarded and quoted links", async (t) => {
	const { resolve, history } = fixture(t)
	for (const patch of [{ message: "изменено" }, { replyTo: reply(101) }, { fromId: channel() }]) {
		history.set(106, post(106, 7, patch))
		assert.equal(await resolve(), undefined)
	}
	history.set(106, post(106, 7))
	for (const patch of [
		{ peerId: channel(44) },
		{ editDate: 55 },
		{ out: true },
		{ post: true },
		{ fromScheduled: true },
		{ viaBotId: bigInt.one },
		{ fwdFrom: new Api.MessageFwdHeader({ date: 1 }) },
		{ replyTo: reply(100, { replyFrom: new Api.MessageFwdHeader({ date: 1 }) }) },
		{ replyTo: reply(100, { replyToPeerId: channel(42) }) },
		{ replyTo: reply(100, { quote: true }) },
		{ replyTo: reply(100, { quoteText: "цитата" }) },
		{ replyTo: reply(100, { quoteOffset: 0 }) },
		{ replyTo: reply(100, { forumTopic: true }) },
		{ replyTo: reply(101) },
		{ replyTo: reply(107) },
		{ replyTo: reply(100, { replyToScheduled: true }) },
		{ entities: [new Api.MessageEntityBlockquote({ offset: 0, length: 2 })] },
	]) {
		history.set(101, post(101, 17, patch))
		assert.equal(await resolve(), undefined, Object.keys(patch)[0])
	}
})

it("fails closed on expiry, interrupted reads, missing messages and policy changes mid-read", async (t) => {
	const { resolve, history, state } = fixture(t)
	state.now += 5 * 60_000
	assert.equal(await resolve(), undefined)
	state.now = start
	history.set(104, post(104, 7, { date: start / 1000 }))
	assert.equal(await resolve(), undefined)
	history.delete(104)
	assert.equal(await resolve(), undefined)
	history.set(104, post(104, 7))
	state.onRead = () => {
		throw Error("offline")
	}
	assert.equal(await resolve(), undefined)
	state.onRead = (id) => {
		if (id === 101) state.allowed = false
	}
	assert.equal(await resolve(), undefined)
})

it("never scans unbounded history looking for a matching author", async (t) => {
	const { resolve, history, reads } = fixture(t)
	for (let id = 101; id >= 98; id--) history.set(id, post(id, 7))
	history.set(97, post(97, 17))
	assert.equal(await resolve(), undefined)
	assert.equal(reads.length, 9)
	assert.equal(reads.at(-1), 98)
})
