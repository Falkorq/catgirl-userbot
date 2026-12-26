import assert from "node:assert/strict"
import { it, type TestContext } from "node:test"
import bigInt from "big-integer"
import { Api, type TelegramClient, utils } from "telegram"
import { createCommentThreadDetector } from "../comment-thread.js"
import { peerCache } from "../peer-cache.js"
import { createProfileReports, inspectReportedComment } from "../profile-report.js"
import type { SpamBotProfileInput } from "../spam-bots.js"

const ref = { chatId: "-1001234567890", replyTo: 89, confirmed: false }
const url = "https://t.me/c/1234567890/89"
const question = "Почему ты не удаляешь рекламу у меня в чате"
it("links a private staff complaint to one bare URL without capturing sends or unrelated turns", () => {
	let now = 0
	const review = createProfileReports(() => now)
	assert.equal(review("7", question, false), undefined)
	assert.equal(review("7", url, true, ref), undefined)
	assert.equal(review("7", question, true), "ask")
	assert.equal(review("8", url, true, ref), undefined)
	assert.equal(review("7", url, true, ref), "inspect")
	assert.equal(review("7", "Ну", true), "quiet")
	assert.equal(review("7", url, true, ref), undefined)
	for (const other of [
		"ладно",
		"забудь",
		"погоди",
		"как дела",
		`${url} ответь ему`,
		"это на англ переведи",
	]) {
		assert.equal(review("7", question, true), "ask")
		assert.equal(review("7", other, true, other.includes(url) ? ref : undefined), undefined)
		assert.equal(review("7", url, true, ref), undefined)
	}
	assert.equal(review("7", question, true), "ask")
	now += 180_000
	assert.equal(review("7", url, true, ref), undefined)
	assert.equal(review("7", `проверь профиль ${url}`, true, ref), "inspect")
	assert.equal(review("7", `проверь профиль ${url}`, false, ref), undefined)
})

function fixture(t: TestContext) {
	const accountId = t.name
	peerCache.clear(accountId)
	t.after(() => peerCache.clear(accountId))
	const peerId = new Api.PeerChannel({ channelId: bigInt(1234567890) })
	const source = new Api.PeerChannel({ channelId: bigInt(2234567890) })
	const fromId = new Api.PeerUser({ userId: bigInt(123) })
	const m = new Api.Message({
		id: 89,
		date: 1,
		peerId,
		fromId,
		message: "классный пост",
		replyTo: new Api.MessageReplyHeader({ replyToMsgId: 88 }),
	})
	const root = new Api.Message({
		id: 88,
		date: 1,
		peerId,
		fromId: source,
		message: "пост",
		fwdFrom: new Api.MessageFwdHeader({ fromId: source, channelPost: 50, date: 1 }),
	})
	const state = {
		row: m as Api.Message | undefined,
		allowed: true,
		about: "порно 18+",
		firstName: "",
		lastName: "",
		username: "",
		commonChatsCount: 1,
		premium: false,
		mode: "full",
		reads: 0,
		profile: 0,
	}
	const client = {
		getInputEntity: async (peer: Api.TypePeer) => {
			if (peer instanceof Api.PeerChannel)
				return new Api.InputPeerChannel({ channelId: peer.channelId, accessHash: bigInt.one })
			if (state.mode === "missing") throw Error("Could not find the input entity")
			assert.ok(peer instanceof Api.PeerUser)
			return new Api.InputPeerUser({ userId: peer.userId, accessHash: bigInt.one })
		},
		getMessages: async (peer: Api.InputPeerChannel, { ids }: { ids: number[] }) => {
			assert.equal(String(peer.channelId), "1234567890")
			state.reads++
			if (state.mode === "timeout") return new Promise(() => {})
			if (state.mode === "withdrawn") state.allowed = false
			return ids.map((id) => (id === 89 ? state.row : id === 88 ? root : undefined))
		},
		invoke: async (rpc: Api.users.GetFullUser) => {
			state.profile++
			assert.ok(rpc instanceof Api.users.GetFullUser)
			// Exercise GramJS's real auto-cast, including the second profile read.
			await rpc.resolve(
				{
					getInputEntity: async (p: Api.TypeEntityLike) => utils.getInputPeer(p),
				} as unknown as TelegramClient,
				utils,
			)
			assert.ok(rpc.getBytes().length > 8)
			if (state.mode === "missing" || state.mode === "min") {
				assert.ok(rpc.id instanceof Api.InputUserFromMessage)
				assert.equal(rpc.id.msgId, 89)
				assert.ok(rpc.id.peer instanceof Api.InputPeerChannel)
			} else assert.ok(rpc.id instanceof Api.InputUser)
			assert.equal(String(rpc.id.userId), "123")
			if (state.mode === "flood") throw Object.assign(Error("FLOOD_WAIT_2"), { seconds: 2 })
			return new Api.users.UserFull({
				fullUser: new Api.UserFull({
					id: fromId.userId,
					about: state.about,
					commonChatsCount: state.commonChatsCount,
					settings: new Api.PeerSettings({}),
					notifySettings: new Api.PeerNotifySettings({}),
				}),
				users: [
					new Api.User({
						id: fromId.userId,
						accessHash: bigInt(101),
						firstName: state.firstName || undefined,
						lastName: state.lastName || undefined,
						username: state.username || undefined,
						premium: state.premium,
					}),
				],
				chats: [],
			})
		},
	} as unknown as TelegramClient
	const inspect = (spamJudge?: (input: SpamBotProfileInput) => Promise<boolean>) =>
		inspectReportedComment({
			ref,
			accountId,
			client,
			allowed: () => state.allowed,
			channelId: "-1002234567890",
			inDiscussion: createCommentThreadDetector(),
			avatar: async () => "unknown",
			timeoutMs: 100,
			...(spamJudge ? { spamJudge } : {}),
		})
	return { state, m, inspect }
}
it("checks only the linked comment author, including a scoped min user without a username", async (t) => {
	for (const mode of ["full", "min", "missing"]) {
		const { state, m, inspect } = fixture(t)
		state.mode = mode
		if (mode === "min")
			Object.defineProperty(m, "sender", {
				value: new Api.User({ min: true, id: bigInt(123), accessHash: bigInt(999) }),
			})
		const result = await inspect()
		assert.match(result, /18\+ в описании/u)
		assert.doesNotMatch(result, /порно|123|забан|удалил/u)
		assert.equal(state.reads, 2)
		assert.equal(state.profile, 2)
		if (mode !== "full") {
			const peer = peerCache.get(t.name, "123")
			assert.ok(peer instanceof Api.InputPeerUser && peer.accessHash.equals(bigInt(101)))
		}
	}
})
it("rejects deleted, forwarded, unrelated and non-comment messages and stops on revoked access", async (t) => {
	for (const mode of [
		"gone",
		"other",
		"wrong-channel",
		"forward",
		"wrong-author",
		"no-thread",
		"withdrawn",
		"off",
		"timeout",
	]) {
		const { state, m, inspect } = fixture(t)
		state.mode = mode
		if (mode === "gone") state.row = undefined
		if (mode === "other") m.id++
		if (mode === "wrong-channel") m.peerId = new Api.PeerChannel({ channelId: bigInt(1) })
		if (mode === "wrong-author") m.fromId = new Api.PeerChannel({ channelId: bigInt(1) })
		if (mode === "forward") m.fwdFrom = new Api.MessageFwdHeader({ date: 1 })
		if (mode === "no-thread") m.replyTo = undefined
		if (mode === "off") state.allowed = false
		const result = await inspect()
		assert.match(result, /недоступен|не получилось/u, mode)
		assert.doesNotMatch(result, /забан|удалил|18\+/u)
		assert.equal(state.profile, 0)
		if (mode === "off") assert.equal(state.reads, 0)
	}
})
it("distinguishes no visible marker from a failed lookup", async (t) => {
	const { inspect, state } = fixture(t)
	state.about = "личная страница"
	assert.match(await inspect(), /не вижу/u)
	state.mode = "flood"
	assert.match(await inspect(), /не получилось проверить/u)
})

it("reports a composite spam-bot comment as a spam bot rather than 18+ without a sanction", async (t) => {
	const { inspect, state, m } = fixture(t)
	state.about = "обычный блог"
	state.firstName = "Элина"
	state.lastName = "Мартинова"
	state.commonChatsCount = 0
	state.premium = false
	m.message = "Ждать до 2027 года слишком долго."
	const result = await inspect()
	assert.match(result, /спам-бот/u)
	assert.doesNotMatch(result, /18\+|забан|удалил/u)
	assert.equal(state.profile, 1)
	assert.equal(state.reads, 2)

	// A normal reply from the same low-trust profile stays clear.
	m.message = "Спасибо"
	assert.match(await inspect(), /не вижу/u)
})

it("reports a judge-positive candidate comment as a spam bot without a sanction and judge-negative as clear", async (t) => {
	const { inspect, state, m } = fixture(t)
	state.about = "обычный блог"
	state.firstName = "Алиса"
	state.commonChatsCount = 1
	state.premium = false
	m.message = "Звучит мило"
	const judged: SpamBotProfileInput[] = []
	const result = await inspect(async (input) => {
		judged.push(input)
		return true
	})
	assert.match(result, /похожи на спам-бота/u)
	assert.match(result, /по ссылке только проверила/u)
	assert.doesNotMatch(result, /18\+|забан|удалил/u)
	assert.equal(judged.length, 1)
	assert.equal(judged[0]?.commentText, "Звучит мило")
	assert.equal(judged[0]?.firstName, "Алиса")
	assert.equal(judged[0]?.linkedChannel, false)
	assert.equal(state.profile, 1)
	assert.equal(state.reads, 2)

	// The same deterministic-miss candidate stays clear when the judge says no.
	let calls = 0
	const clear = await inspect(async () => {
		calls++
		return false
	})
	assert.match(clear, /не вижу/u)
	assert.doesNotMatch(clear, /спам-бот/u)
	assert.equal(calls, 1)

	// Ordinary short chat never asks the judge, even if it would return true.
	m.message = "Спасибо"
	let nonCandidateCalls = 0
	const thanks = await inspect(async () => {
		nonCandidateCalls++
		return true
	})
	assert.match(thanks, /не вижу/u)
	assert.equal(nonCandidateCalls, 0)

	// A failing judge stays clear and never throws.
	m.message = "Звучит мило"
	const failed = await inspect(async () => {
		throw Error("judge down")
	})
	assert.match(failed, /не вижу/u)
	assert.doesNotMatch(failed, /спам-бот/u)
})
