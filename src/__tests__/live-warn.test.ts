import assert from "node:assert/strict"
import { it, type TestContext } from "node:test"
import bigInt from "big-integer"
import { Api, type TelegramClient } from "telegram"
import { createLiveWarn, discussionOnly } from "../live-warn.js"
import { peerCache } from "../peer-cache.js"
import { isStaffRequest } from "../social-turn.js"
import type { WarnClarificationKey } from "../warn-clarification.js"

const start = Date.UTC(2026, 2, 12, 4)
const room = "-1001234567890"
const ask = "юки мне он не нравится, можешь дать варн командой"
const reason = "оскорбление индивидуальных интересов :("
const user = (id: string) => new Api.PeerUser({ userId: bigInt(id) })
const channel = (id = room) => new Api.PeerChannel({ channelId: bigInt(id.slice(4)) })
type Patch = Partial<ConstructorParameters<typeof Api.Message>[0]>
function msg(id: number, author: string, message: string, replyId?: number, patch: Patch = {}) {
	return new Api.Message({
		id,
		date: start / 1000,
		message,
		fromId: user(author),
		peerId: channel(),
		out: author === "99",
		replyTo: replyId ? new Api.MessageReplyHeader({ replyToMsgId: replyId }) : undefined,
		...patch,
	})
}
function fixture(t: TestContext) {
	const key: WarnClarificationKey = { accountId: t.name, chatId: room, actorId: "9" }
	t.after(() => peerCache.clear(key.accountId))
	const state = {
		now: start,
		allowed: true,
		member: true,
		receipt: { chatId: room, messageId: "103" },
		beforeRead: () => {},
		beforeCommit: () => {},
		failConfirmation: false,
		failQuestion: false,
		failWarn: false,
	}
	const flow = createLiveWarn(() => state.now)
	const row = new Map<number, Api.Message>()
	const original = msg(101, "17", "комментарий")
	const order = msg(102, "9", ask, 101)
	const detail = msg(104, "9", reason, 103)
	for (const m of [original, order, detail]) row.set(m.id, m)
	const replies: string[] = []
	const writes: { target: string; reason: string; since: number }[] = []
	const reads: number[][] = []
	const client = {
		getInputEntity: async (peer: Api.PeerChannel) => {
			assert.equal(String(peer.channelId), room.slice(4))
			return new Api.InputPeerChannel({ channelId: peer.channelId, accessHash: bigInt.one })
		},
		getMessages: async (peer: Api.InputPeerChannel, { ids }: { ids: number[] }) => {
			assert.equal(String(peer.channelId), room.slice(4))
			reads.push([...ids])
			state.beforeRead()
			return ids.map((id) => row.get(id))
		},
	} as unknown as TelegramClient
	function arrive(m: Api.Message, k = key) {
		flow.arrive(k, m, isStaffRequest(m.message, "moderator", !!m.replyTo))
	}
	async function turn(m: Api.Message, k = key) {
		arrive(m, k)
		return flow.handle({
			key: k,
			client,
			selfId: "99",
			m,
			parent: row.get(m.replyTo?.replyToMsgId ?? 0),
			allowed: (target) => state.allowed && (!target || target === "17"),
			member: async (target) => target === "17" && state.member,
			reply: async (text) => {
				replies.push(text)
				if (m.id === order.id) {
					if (state.failQuestion) throw Error("question result unknown")
					row.set(103, msg(103, "99", text, order.id))
					return state.receipt
				}
				if (state.failConfirmation) throw Error("confirmation result unknown")
				return { chatId: room, messageId: "105" }
			},
			warn: async (target, reason, since, valid) => {
				state.beforeCommit()
				if (!valid()) throw Error("cancelled before save")
				writes.push({ target, reason, since })
				if (state.failWarn) throw Error("unknown write result")
				return "варн 1/3"
			},
		})
	}
	const open = async () => {
		assert.equal(await turn(order), true)
		assert.deepEqual(replies, ["за что именно дать варн?"])
		assert.deepEqual(writes, [])
	}
	return { key, row, turn, arrive, open, order, detail, replies, writes, reads, state }
}

it("links the live request to the same actor's reason once, including a direct reply to the request", async (t) => {
	for (const parent of [102, 103]) {
		const f = fixture(t)
		await f.open()
		const detail = msg(104, "9", reason, parent)
		f.row.set(104, detail)
		await Promise.all([f.turn(detail), f.turn(detail)])
		await f.turn(msg(106, "9", "за спам", 103))
		assert.deepEqual(f.writes, [{ target: "17", reason: "оскорбление", since: start }])
		assert.deepEqual(f.replies, ["за что именно дать варн?", "варн 1/3"])
		assert.deepEqual(f.reads, [[101, 102, 103, 104]])
	}
})
it("never accepts assent, a bystander, a different branch, room, account or forum topic", async (t) => {
	const f = fixture(t)
	await f.open()
	for (const text of ["да", "разрешаю", "можешь замутить", "например, спам", "юки прочитай"])
		assert.ok(discussionOnly(text), text)
	for (const text of [
		"да",
		"разрешаю",
		"например, спам",
		"это не оскорбление",
		"можешь замутить",
		"за спам @other",
	]) {
		await f.turn(msg(104, "8", text, 103), { ...f.key, actorId: "8" })
	}
	await f.turn(msg(104, "8", reason, 103), { ...f.key, actorId: "8" })
	await f.turn(msg(104, "8", reason, 103))
	await f.turn(msg(104, "9", reason, 101))
	for (const scope of [{ accountId: "other" }, { chatId: "-1009876543210" }, { threadId: 123 }]) {
		await f.turn(f.detail, { ...f.key, ...scope })
	}
	assert.deepEqual(f.writes, [])
	assert.deepEqual(f.reads, [])
	await f.turn(f.detail)
	assert.equal(f.writes.length, 1)
})
it("never treats ambiguous statements by the original actor as a reason", async (t) => {
	for (const text of [
		"да",
		"разрешаю",
		"спам?",
		"это не оскорбление",
		"за спам @other",
		"не надо",
		"а если спам",
		"можешь замутить",
	]) {
		const f = fixture(t)
		await f.open()
		const detail = msg(104, "9", text, 103)
		f.row.set(104, detail)
		await f.turn(detail)
		assert.deepEqual(f.writes, [], text)
		assert.deepEqual(f.reads, [], text)
	}
})
it("cancels before validation, in flight and immediately before a write", async (t) => {
	for (const timing of ["before", "read", "lock"]) {
		const f = fixture(t)
		await f.open()
		const cancel = () => f.arrive(msg(105, "9", "отмени варн", 103))
		if (timing === "before") cancel()
		if (timing === "read") f.state.beforeRead = cancel
		if (timing === "lock") f.state.beforeCommit = cancel
		await f.turn(f.detail)
		assert.deepEqual(f.writes, [])
		assert.equal(f.replies.length, 1)
	}
})
it("supersedes prior requests and discards stale or future events", async (t) => {
	for (const order of ["дай варн", "/warn", "/mute", "забань"]) {
		const f = fixture(t)
		await f.open()
		f.arrive(msg(105, "9", order, 101))
		await f.turn(f.detail)
		assert.deepEqual(f.writes, [])
	}
	for (const elapsed of [-16_000, 180_001, 600_000]) {
		const f = fixture(t)
		await f.open()
		f.state.now += elapsed
		const m =
			elapsed === 600_000 ? msg(104, "9", reason, 103, { date: f.state.now / 1000 }) : f.detail
		f.row.set(104, m)
		await f.turn(m)
		assert.deepEqual(f.writes, [])
	}
})
it("refuses missing, edited, forwarded, swapped or reparented evidence anywhere in the chain", async (t) => {
	for (const id of [101, 102, 103, 104]) {
		for (const change of ["deleted", "edited", "forward", "text", "author", "peer", "parent"]) {
			const f = fixture(t)
			await f.open()
			const old = f.row.get(id)!
			const author = String(old.senderId)
			if (change === "deleted") f.row.delete(id)
			else
				f.row.set(
					id,
					msg(
						id,
						change === "author" ? "18" : author,
						change === "text" ? "спам" : old.message,
						change === "parent" ? 90 : old.replyTo?.replyToMsgId,
						{
							editDate: change === "edited" ? start / 1000 : undefined,
							fwdFrom:
								change === "forward" ? new Api.MessageFwdHeader({ date: start / 1000 }) : undefined,
							peerId: change === "peer" ? channel("-1009876543210") : channel(),
						},
					),
				)
			await f.turn(f.detail)
			assert.deepEqual(f.writes, [], [id, change].join(" "))
			assert.equal(f.reads.length, 1)
		}
	}
})
it("checks current membership and authorization before opening and after the Telegram read", async (t) => {
	for (const flag of ["allowed", "member"] as const) {
		for (const when of ["opening", "before", "during"]) {
			const f = fixture(t)
			if (when === "opening") {
				f.state[flag] = false
				await f.turn(f.order)
				f.state[flag] = true
				assert.ok(!f.replies.includes("за что именно дать варн?"))
			} else {
				await f.open()
				if (when === "before") f.state[flag] = false
				else
					f.state.beforeRead = () => {
						f.state[flag] = false
					}
			}
			await f.turn(f.detail)
			assert.deepEqual(f.writes, [])
		}
	}
})
it("does not warn a protected target, self, sender or a message without a valid local reply", async (t) => {
	for (const target of ["7", "9", "99", "18"]) {
		const f = fixture(t)
		f.row.set(101, msg(101, target, "сообщение"))
		await f.turn(f.order)
		await f.turn(f.detail)
		assert.deepEqual(f.writes, [])
		assert.ok(!f.replies.includes("за что именно дать варн?"))
	}
	const f = fixture(t)
	await f.turn(msg(102, "9", ask))
	await f.turn(
		msg(102, "9", ask, 101, {
			replyTo: new Api.MessageReplyHeader({ replyToMsgId: 101, replyToPeerId: channel("-100999") }),
		}),
	)
	assert.deepEqual(f.replies, [])
})
it("does not open an order on an unknown, wrong-room or malformed question receipt", async (t) => {
	for (const receipt of [
		undefined,
		{ chatId: room, messageId: "noop" },
		{ chatId: room, messageId: "102" },
		{ chatId: "-100999", messageId: "103" },
	]) {
		const f = fixture(t)
		if (receipt) {
			f.state.receipt = receipt
			await f.open()
		} else {
			f.state.failQuestion = true
			await assert.rejects(f.turn(f.order), /question result unknown/)
		}
		await f.turn(f.detail)
		assert.deepEqual(f.writes, [])
		assert.deepEqual(f.reads, [])
	}
})
it("never retries a warning if confirmation delivery or the write result is unknown", async (t) => {
	for (const fault of ["failConfirmation", "failWarn"] as const) {
		const f = fixture(t)
		await f.open()
		f.state[fault] = true
		if (fault === "failConfirmation")
			await assert.rejects(f.turn(f.detail), /confirmation result unknown/)
		else {
			await f.turn(f.detail)
			assert.match(f.replies.at(-1)!, /не смогла подтвердить/)
		}
		await f.turn(f.detail)
		assert.equal(f.writes.length, 1)
		assert.equal(f.reads.length, 1)
	}
})
