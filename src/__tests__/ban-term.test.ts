import assert from "node:assert/strict"
import { it } from "node:test"
import bigInt from "big-integer"
import { Api, type TelegramClient } from "telegram"
import { banTermRequest, createBanNotice, createBanTerms, isBanNotice } from "../ban-term.js"

const request = "Ты забанила навсегда, измени ограничения на 7 дней"
const chatId = "-10042001"
const at = 1_800_000_000
const week = 7 * 86400
const scope = { chatId }

function fixture() {
	const state = {
		now: at,
		allowed: true,
		rights: true,
		sameUser: true,
		sameRoom: true,
		actor: 99,
		originalAt: at,
		target: 17,
		until: 0,
		verified: true,
		user: true,
		restricted: false,
		timeout: false,
		failRecord: false,
	}
	const calls: string[] = []
	const writes: Api.ChatBannedRights[] = []
	const client = {
		getEntity: async () =>
			new Api.Channel({
				id: bigInt(state.sameRoom ? 42001 : 42),
				megagroup: true,
				title: "test",
				photo: new Api.ChatPhotoEmpty(),
				date: at,
			}),
		getInputEntity: async () =>
			new Api.InputPeerUser({ userId: bigInt(state.sameUser ? 17 : 18), accessHash: bigInt.one }),
		invoke: async (rpc: Api.channels.GetParticipant | Api.channels.EditBanned) => {
			if (rpc instanceof Api.channels.GetParticipant) {
				calls.push("get")
				if (!state.user)
					return { participant: new Api.ChannelParticipant({ userId: bigInt(17), date: at }) }
				return {
					participant: new Api.ChannelParticipantBanned({
						peer: new Api.PeerUser({ userId: bigInt(state.target) }),
						kickedBy: bigInt(state.actor),
						date: state.originalAt,
						bannedRights: new Api.ChatBannedRights({
							viewMessages: !state.restricted,
							untilDate: state.until,
						}),
					}),
				}
			}
			assert.ok(rpc instanceof Api.channels.EditBanned)
			assert.ok(
				rpc.participant instanceof Api.InputPeerUser && rpc.participant.userId.equals(bigInt(17)),
			)
			writes.push(rpc.bannedRights)
			calls.push("edit")
			if (state.verified) {
				state.until = rpc.bannedRights.untilDate
				state.actor = 99
			}
			if (state.timeout) throw Error("timeout")
			return {}
		},
	} as unknown as TelegramClient
	const msg = (id: number, sender: number, body: string, extra = {}) =>
		({
			id,
			chatId,
			date: at,
			senderId: bigInt(sender),
			fromId: new Api.PeerUser({ userId: bigInt(sender) }),
			message: body,
			...extra,
		}) as unknown as Api.Message
	const own = msg(10, 99, "забанена", { out: true })
	const message = msg(12, 7, request, { replyTo: { replyToMsgId: 10 } })
	const terms = createBanTerms(() => state.now * 1000)
	const opts = {
		client,
		request: banTermRequest(request)!,
		message,
		parent: own,
		scope,
		actor: "7",
		selfId: "99",
		allowed: (user: string) => state.allowed && user === "17",
		rights: async () => {
			if (!state.rights) throw Error("not allowed")
		},
		record: async (id: string, seconds: number) => {
			calls.push("record")
			assert.equal(id, "17")
			assert.equal(seconds, week)
			if (state.failRecord) throw Error("full")
		},
	}
	const run = (changes: Partial<typeof opts> = {}) => terms.change({ ...opts, ...changes })
	return { msg, state, terms, message, opts, calls, writes, run }
}

it("understands explicit term changes and never turns a partial duration into a permanent ban", () => {
	for (const [text, seconds] of [
		[request, week],
		["юки, смени срок бана на 1 минуту", 60],
		["сократи бан до 2 часов", 7200],
		["Поменяй бан на 365д", 365 * 86400],
		["измени срок блокировки на 7 суток", week],
	] as const)
		assert.equal(banTermRequest(text)?.seconds, seconds)
	for (const text of [
		"не меняй бан",
		"он сказал поменяй бан на 7 дней",
		"как изменить бан на 7 дней?",
		"«поменяй бан на 7 дней»",
		"забань на 7 дней",
		"измени ограничения на 0 минут",
		"измени срок бана на 366 дней",
		"поменяй бан на 5 минут или 7 дней",
		"замени бан на мут",
		"поменяй бан на 7 дней и забань @bob",
		"сократи бан на 10 минут",
	])
		assert.equal(banTermRequest(text)?.seconds, undefined, text)
})
it("updates the exact receipt in place and verifies it once, even if a duplicate event arrives", async () => {
	const f = fixture()
	f.terms.remember(scope, 10, "17")
	const replies = await Promise.all([f.run(), f.run()])
	assert.deepEqual(replies, ["изменила срок бана на 7д", undefined])
	assert.deepEqual(f.calls, ["get", "edit", "get", "record"])
	assert.equal(f.writes[0].viewMessages, true)
	assert.equal(f.writes[0].untilDate, at + week)
})

it("accepts an explicit order on the banned member's own local message, without a display name lookup", async () => {
	const f = fixture()
	const message = f.msg(12, 7, "юки, измени срок бана на 7 дней", { replyTo: { replyToMsgId: 10 } })
	assert.equal(
		await f.run({ message, parent: f.msg(10, 17, "пример") }),
		"изменила срок бана на 7д",
	)
	assert.equal(f.writes.length, 1)
})
it("rejects an unbound, edited, stale, forwarded or cross-topic receipt, including lookalike names", async () => {
	const f = fixture()
	assert.match((await f.run())!, /подтверждение/u)
	f.terms.remember({ chatId: "-10042" }, 10, "17")
	f.terms.remember({ ...scope, threadId: 8 }, 10, "17")
	assert.match((await f.run())!, /подтверждение/u)
	f.terms.remember(scope, 10, "17")
	for (const parent of [
		f.msg(10, 99, "забанен", { out: true, editDate: at }),
		f.msg(10, 99, "забанен", { out: true, fwdFrom: {} }),
		f.msg(10, 99, "забанен", { out: true, chatId: "-10042" }),
		f.msg(10, 99, "забанен", { out: true, replyTo: { forumTopic: true, replyToTopId: 5 } }),
		f.msg(11, 99, "забанен", { out: true }),
	])
		await f.run({ parent })
	for (const extra of [
		{ fwdFrom: {} },
		{ viaBotId: 1 },
		{ editDate: at },
		{ replyTo: { replyToMsgId: 10, quoteText: "x" } },
		{ replyTo: { replyToMsgId: 10, replyToPeerId: { channelId: 2 } } },
		{ date: at - 181 },
		{ date: at + 20 },
	])
		await f.run({ message: f.msg(12, 7, request, { replyTo: { replyToMsgId: 10 }, ...extra }) })
	f.state.now += 601
	await f.run({
		message: f.msg(12, 7, request, { date: f.state.now, replyTo: { replyToMsgId: 10 } }),
	})
	assert.deepEqual(f.calls, [])
})
it("stops on mismatched peers, missing rights, expired bans, changed moderators or protected users", async () => {
	for (const change of [
		{ target: 18 },
		{ sameRoom: false },
		{ sameUser: false },
		{ user: false },
		{ restricted: true },
		{ allowed: false },
		{ rights: false },
		{ actor: 7 },
		{ until: at - 2 },
		{ originalAt: at - 240 },
		{ originalAt: at + 25 },
	]) {
		const f = fixture()
		Object.assign(f.state, change)
		f.terms.remember(scope, 10, "17")
		await f.run()
		assert.deepEqual(f.writes, [], JSON.stringify(change))
	}
	const f = fixture()
	f.terms.remember(scope, 10, "17")
	let checks = 0
	await f.run({ allowed: () => ++checks === 1 })
	assert.equal(checks, 2)
	assert.deepEqual(f.writes, [])
})
it("only confirms an exact readback on timeout, with no second edit or cleanup", async () => {
	for (const verified of [false, true]) {
		const f = fixture()
		f.terms.remember(scope, 10, "17")
		f.state.timeout = true
		f.state.verified = verified
		const result = await f.run()
		assert.match(result!, verified ? /изменила/u : /не удалось подтвердить/u)
		await f.run()
		assert.equal(f.writes.length, 1)
		assert.equal(f.calls.includes("record"), verified)
	}
})
it("never lengthens a ban on a request to shorten it and reports a failed journal separately", async () => {
	const f = fixture()
	f.terms.remember(scope, 10, "17")
	f.state.until = at + 86400
	const text = "сократи бан до 7 дней"
	assert.match(
		(await f.run({
			message: f.msg(12, 7, text, { replyTo: { replyToMsgId: 10 } }),
			request: banTermRequest(text)!,
		}))!,
		/продлевать не стала/u,
	)
	assert.equal(f.writes.length, 0)
	const g = fixture()
	g.terms.remember(scope, 10, "17")
	g.state.failRecord = true
	assert.match((await g.run())!, /журнал/u)
	assert.equal(g.writes.length, 1)
})

it("ties an authorized DM ban to its delivered group announcement, never to another room, topic or conversation", async () => {
	const f = fixture()
	const flow = createBanNotice(f.terms.remember)
	const announcement = "Message sent to -10042001 [#10]"
	const notice = "sample.test забанена"
	assert.ok(isBanNotice(notice))
	assert.ok(isBanNotice("@sample_user забанен"))
	for (const text of [
		"не забанен",
		"а он забанен?",
		"я бы забанила",
		"я забанила?",
		"в чате пишут что другой забанен",
		"а и б забанены",
		"прошу забанить",
		"забанена\n@other",
	])
		assert.equal(isBanNotice(text), false)
	flow.sent({ chatId }, announcement)
	assert.match((await f.run())!, /подтверждение/u)
	flow.banned(chatId, "17")
	flow.sent({ chatId: "-10042" }, announcement)
	flow.sent({ chatId, topicId: 38 }, announcement)
	flow.sent({ chatId }, `Someone said: ${announcement}`)
	assert.match((await f.run())!, /подтверждение/u)
	flow.sent({ chatId }, announcement)
	flow.close()
	assert.equal(await f.run(), "изменила срок бана на 7д")
	assert.deepEqual(f.calls, ["get", "edit", "get", "record"])
	for (const mode of ["closed", "ambiguous", "other"]) {
		const g = fixture()
		const pending = createBanNotice(g.terms.remember)
		pending.banned(mode === "other" ? "-10042" : chatId, "17")
		if (mode === "closed") pending.close()
		if (mode === "ambiguous") pending.banned(chatId, "27")
		pending.sent({ chatId }, announcement)
		assert.match((await g.run())!, /подтверждение/u)
		assert.deepEqual(g.writes, [])
	}
})
