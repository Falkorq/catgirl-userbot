import assert from "node:assert/strict"
import { it } from "node:test"
import bigInt from "big-integer"
import { Api, type TelegramClient } from "telegram"
import { isBotAdminDeleteRequest, tryBotAdminDelete } from "../bot-admin-delete.js"
import { peerCache } from "../peer-cache.js"

const chatId = "-10012345"
const channel = (id = 12345) => new Api.PeerChannel({ channelId: bigInt(id) })
const user = (id = 66) => new Api.User({ id: bigInt(id), bot: true, accessHash: bigInt(100) })
const from = (id: number) => new Api.PeerUser({ userId: bigInt(id) })
const admin = (id = 66) =>
	new Api.ChannelParticipantAdmin({
		userId: bigInt(id),
		promotedBy: bigInt.one,
		date: 1,
		adminRights: new Api.ChatAdminRights({ deleteMessages: true }),
	})
let seq = 0
function fixture(text = "удали") {
	const accountId = String(++seq)
	const message = new Api.Message({
		id: 101,
		date: 2,
		peerId: channel(),
		fromId: from(7),
		message: text,
		replyTo: new Api.MessageReplyHeader({ replyToMsgId: 100 }),
	})
	const target = new Api.Message({
		id: 100,
		date: 1,
		peerId: channel(),
		fromId: from(66),
		message: "любой текст",
	})
	const calls: string[] = []
	const state = {
		allowed: true,
		author: user() as Api.TypeUser,
		current: user() as Api.TypeUser,
		role: admin() as Api.TypeChannelParticipant,
		results: [target],
		access: true,
		outcome: "ok",
	}
	const peer = new Api.InputPeerChannel({ channelId: bigInt(12345), accessHash: bigInt.one })
	const client = {
		getInputEntity: async (who: unknown) => {
			assert.ok(who instanceof Api.PeerChannel)
			assert.equal(String(who.channelId), "12345")
			return peer
		},
		getMessages: async (p: unknown, q: unknown) => {
			assert.equal(p, peer)
			assert.deepEqual(q, { ids: [100] })
			calls.push("read")
			return state.results
		},
		getEntity: async (p: unknown) => {
			assert.ok(p instanceof Api.PeerUser)
			assert.equal(String(p.userId), "66")
			return state.author
		},
		invoke: async (rpc: unknown) => {
			assert.ok(rpc instanceof Api.channels.GetParticipant)
			assert.equal(rpc.channel, peer)
			assert.ok(rpc.participant instanceof Api.InputPeerUser)
			assert.equal(String(rpc.participant.userId), "66")
			calls.push("role")
			return { participant: state.role, users: [state.current] }
		},
		deleteMessages: async (p: unknown, ids: number[], opts: unknown) => {
			calls.push("delete")
			assert.equal(p, peer)
			assert.deepEqual(ids, [100])
			assert.deepEqual(opts, { revoke: true })
			if (state.outcome === "timeout") throw new Error("timeout")
			if (state.outcome === "empty") return []
			return [
				new Api.messages.AffectedMessages({ pts: 10, ptsCount: state.outcome === "ok" ? 1 : 0 }),
			]
		},
	} as unknown as TelegramClient
	const params = {
		client,
		accountId,
		chatId,
		message,
		text,
		actorId: "7",
		selfId: "99",
		trustedIds: ["7", "8", "9"],
		stillAllowed: () => state.allowed,
		canDelete: async () => {
			calls.push("rights")
			if (!state.access) throw new Error("no")
		},
	}
	return {
		state,
		params,
		target,
		checks: calls,
		run: async () => {
			try {
				return await tryBotAdminDelete(params)
			} finally {
				peerCache.clear(accountId)
			}
		},
	}
}

it("recognizes only direct, single-purpose removal requests", () => {
	for (const s of [
		"удали",
		"удали это",
		"юки, удали рекламу",
		"Такую рекламу тоже удаляй юки",
		"/d",
		"/d@Test_Yuki",
		"удали это сообщение!",
	])
		assert.equal(isBotAdminDeleteRequest(s), true, s)
	for (const s of [
		"не удали",
		"удали?",
		"а если удалить",
		"удали и забань",
		"удали\nи забань",
		"Цитата: удали",
		"/dban",
		"/d 44",
		"подтверждаю",
		"удали все сообщения",
		"«удали»",
		"отвечай реплаем",
	])
		assert.equal(isBotAdminDeleteRequest(s), false, s)
})
it("deletes only the immediate bot-admin reply with typed peers and confirmed rights", async () => {
	for (const text of ["удали", "/d", "Такую рекламу тоже удаляй юки"]) {
		const f = fixture(text)
		peerCache.set(
			f.params.accountId,
			chatId,
			new Api.InputPeerUser({ userId: bigInt(12345), accessHash: bigInt.one }),
		)
		assert.deepEqual(await f.run(), { kind: "deleted", userId: "66", messageId: 100 })
		assert.deepEqual(f.checks, ["read", "role", "rights", "delete"])
	}
})
it("leaves ordinary users and non-admin bots to the normal path", async () => {
	const human = fixture()
	human.state.author = new Api.User({ id: bigInt(66) })
	assert.equal(await human.run(), undefined)
	assert.deepEqual(human.checks, ["read"])
	const member = fixture()
	member.state.role = new Api.ChannelParticipant({ userId: bigInt(66), date: 1 })
	assert.equal(await member.run(), undefined)
	assert.deepEqual(member.checks, ["read", "role"])
})
it("never uses an indirect request, impersonation, wrong author, creator, protected target or missing rights", async () => {
	type F = ReturnType<typeof fixture>
	const cases: ((f: F) => void)[] = [
		(f) => {
			f.params.message.replyTo = undefined
		},
		(f) => {
			f.params.text = "/dban"
		},
		(f) => {
			f.params.actorId = "8"
		},
		(f) => {
			f.params.trustedIds = []
		},
		(f) => {
			f.params.selfId = "66"
		},
		(f) => {
			f.params.trustedIds.push("66")
		},
		(f) => {
			f.params.message.viaBotId = bigInt(123)
		},
		(f) => {
			f.params.message.fwdFrom = new Api.MessageFwdHeader({ date: 1 })
		},
		(f) => {
			f.params.message.replyTo = new Api.MessageReplyHeader({ replyToMsgId: 100, quote: true })
		},
		(f) => {
			f.params.message.replyTo = new Api.MessageReplyHeader({
				replyToMsgId: 100,
				replyToPeerId: channel(12346),
			})
		},
		(f) => {
			f.params.message.peerId = channel(12346)
		},
		(f) => {
			f.target.peerId = channel(12346)
		},
		(f) => {
			f.target.id = 99
		},
		(f) => {
			f.target.fromId = channel()
		},
		(f) => {
			f.target.out = true
		},
		(f) => {
			f.state.results = []
		},
		(f) => {
			f.state.results.push(f.target)
		},
		(f) => {
			f.state.author = user(77)
		},
		(f) => {
			f.state.current = new Api.User({ id: bigInt(66) })
		},
		(f) => {
			f.state.role = admin(77)
		},
		(f) => {
			f.state.role = new Api.ChannelParticipantCreator({
				userId: bigInt(66),
				adminRights: new Api.ChatAdminRights({}),
			})
		},
		(f) => {
			f.state.access = false
		},
		(f) => {
			f.state.allowed = false
		},
		(f) => {
			f.params.canDelete = async () => {
				f.state.allowed = false
			}
		},
	]
	for (const configure of cases) {
		const f = fixture()
		configure(f)
		assert.notEqual((await f.run())?.kind, "deleted", String(configure))
		assert.equal(f.checks.includes("delete"), false, String(configure))
	}
})
it("never retries a timed out or unconfirmed Telegram removal", async () => {
	for (const outcome of ["timeout", "empty", "zero"]) {
		const f = fixture()
		f.state.outcome = outcome
		assert.deepEqual(await f.run(), {
			kind: "failed",
			reply: "телеграм не подтвердил удаление, повторять не буду",
		})
		assert.deepEqual(f.checks, ["read", "role", "rights", "delete"])
	}
})
