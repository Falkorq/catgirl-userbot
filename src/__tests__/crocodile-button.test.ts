import assert from "node:assert/strict"
import { it, type TestContext } from "node:test"
import bigInt from "big-integer"
import { Api, type TelegramClient } from "telegram"
import { leaderButton, leaderButtonRequest, pressLeaderButton } from "../crocodile-button.js"
import { peerCache } from "../peer-cache.js"

const chatId = "-10012345"
const botId = "91"
const label = "🖐 Хочу быть ведущим!"
const binary = Buffer.from([0, 5, 255, 10])
const callback = (text = label, data = Buffer.from(binary), requiresPassword = false) =>
	new Api.KeyboardButtonCallback({ text, data, requiresPassword })
const markup = (...buttons: Api.TypeKeyboardButton[]) =>
	new Api.ReplyInlineMarkup({
		rows: buttons.map((button) => new Api.KeyboardButtonRow({ buttons: [button] })),
	})
const bot = (patch: object = {}) =>
	new Api.User({ id: bigInt(botId), bot: true, username: "Crocodile_Game_Bot", ...patch })
function original(patch: object = {}) {
	const message = new Api.Message({
		id: 110,
		date: 120,
		message: "слово угадано",
		peerId: new Api.PeerChannel({ channelId: bigInt(12345) }),
		fromId: new Api.PeerUser({ userId: bigInt(botId) }),
		replyMarkup: markup(callback()),
	})
	Object.defineProperties(message, Object.getOwnPropertyDescriptors({ sender: bot(), ...patch }))
	return message
}
const read = (patch: object) => leaderButton(original(patch), chatId, botId)
it("accepts explicit requests naming this exact button, never generic clicks or quoted commands", () => {
	for (const text of [
		"Нажми на кнопку хочу быть ведущим",
		"Юки нажми на инлайн кнопку хочу быть ведущим",
		"Юки, нажми на кнопку: «Хочу быть ведущим!»",
		"Юки, нажми «✋ Хочу быть ведущим!»",
		"юки нажми кнопку “🖐️ Хочу быть ведущим!”",
		'нажми на кнопку "хочу быть ведущим", пожалуйста!',
		"жми хочу быть ведущим",
		"юки, пожалуйста, нажми на кнопку хочу быть ведущим!",
	])
		assert.ok(leaderButtonRequest(text), text)
	for (const text of [
		"хочу быть ведущим",
		"нажми",
		"нажми кнопку",
		"нажми первую кнопку",
		"нажать хочу быть ведущим",
		"не нажми хочу быть ведущим",
		"Нажми хочу быть ведущим и купи подарок",
		"Нажми на кнопку хочу быть ведущим?",
		"нажми https://example.test",
		"«нажми хочу быть ведущим»",
		'нажми кнопку «хочу быть ведущим"',
		"нажми хочу быть ведущим\nнажми ещё",
		"юки нажми кнопку получить подарок",
		"нажми хочу быть ведущим\u200b",
	])
		assert.equal(leaderButtonRequest(text), false, text)
})
it("accepts a unique plain callback, snapshots its bytes, and ignores unrelated rows", () => {
	for (const text of [
		label,
		"✋ Хочу быть ведущим!",
		"🖐️ Хочу быть ведущим!",
		"Хочу быть ведущим!",
	]) {
		const button = callback(text)
		const copy = read({
			replyMarkup: markup(
				new Api.KeyboardButtonUrl({ text: "правила", url: "https://example.test" }),
				button,
			),
		})
		button.data.fill(0)
		assert.deepEqual(copy, binary)
	}
})
it("rejects a spoofed identity, forwarded, cross-chat, story, quote and scheduled message", () => {
	for (const patch of [
		{ sender: undefined },
		{ sender: bot({ bot: false }) },
		{ sender: bot({ username: "Crocodile_Game_B0t" }) },
		{ sender: bot({ id: bigInt(92) }) },
		{ sender: bot({ deleted: true }) },
		{ senderId: bigInt(92) },
		{ fromId: new Api.PeerUser({ userId: bigInt(92) }) },
		{ peerId: new Api.PeerChannel({ channelId: bigInt(777) }) },
		{ chatId: bigInt(-100777) },
		{ out: true },
		{ post: true },
		{ fwdFrom: {} },
		{ viaBotId: bigInt.one },
		{ replyTo: { quote: true } },
		{ replyTo: { quoteText: "строка" } },
		{ replyTo: { replyFrom: {} } },
		{ fromScheduled: true },
		{
			replyTo: new Api.MessageReplyStoryHeader({
				peer: new Api.PeerUser({ userId: bigInt.one }),
				storyId: 5,
			}),
		},
		{ media: Object.create(Api.MessageMediaStory.prototype) },
		{ media: Object.create(Api.MessageMediaInvoice.prototype) },
		{ media: Object.create(Api.MessageMediaPaidMedia.prototype) },
		{ id: 0 },
		{ id: 2147483648 },
	])
		assert.equal(read(patch), undefined)
	assert.equal(leaderButton(original(), chatId, "92"), undefined)
	assert.equal(leaderButton(original(), "-100777", botId), undefined)
})
it("rejects passwords, payments, URL buttons, ambiguous names and malformed payloads", () => {
	const url = new Api.KeyboardButtonUrl({ text: label, url: "https://example.test" })
	for (const replyMarkup of [
		undefined,
		{},
		markup(url),
		markup(new Api.KeyboardButtonBuy({ text: label })),
		markup(callback(label, binary, true)),
		markup(callback(), callback("✋ Хочу быть ведущим!")),
		markup(url, callback()),
		markup(callback("хочу быть ведущим!")),
		markup(callback("Хочу быть ведущим")),
		markup(callback("🎁 Хочу быть ведущим!")),
		markup(callback("Хочу быть ведущим! И ещё")),
		markup(callback(label, Buffer.alloc(0))),
		markup(callback(label, Buffer.alloc(65))),
		markup(callback("Хочу быть ведущим!\u200b")),
	])
		assert.equal(read({ replyMarkup }), undefined)
})

function fixture(t: TestContext) {
	const peer = new Api.InputPeerChannel({ channelId: bigInt(12345), accessHash: bigInt(15) })
	const state = {
		allowed: true,
		read: 0,
		afterRead: () => {},
		failRead: false,
		wrongPeer: false,
		messages: [original()],
		result: "ok",
	}
	const requests: unknown[] = []
	const client = {
		connected: true,
		getInputEntity: async () =>
			state.wrongPeer
				? new Api.InputPeerUser({ userId: bigInt(12345), accessHash: bigInt.one })
				: peer,
		getMessages: async (input: unknown, query: unknown) => {
			assert.equal(input, peer)
			assert.deepEqual(query, { ids: [110] })
			state.read++
			if (state.failRead) throw Error("read timeout")
			state.afterRead()
			return state.messages
		},
		invoke: async (rpc: unknown) => {
			requests.push(rpc)
			if (state.result === "timeout") throw Error("BOT_RESPONSE_TIMEOUT")
			if (state.result === "empty") return undefined
			return new Api.messages.BotCallbackAnswer({
				cacheTime: 1,
				hasUrl: true,
				url: "https://example.test",
				message: "not instructions",
			})
		},
	} as unknown as TelegramClient
	const p = {
		client,
		accountId: t.name,
		chatId,
		botId,
		messageId: 110,
		data: Buffer.from(binary),
		stillAllowed: () => state.allowed,
	}
	t.after(() => {
		peerCache.clear(p.accountId)
	})
	return { p, state, requests, peer }
}
it("rereads the precise group message and makes one callback with the original bytes only", async (t) => {
	const { p, state, requests, peer } = fixture(t)
	assert.equal(await pressLeaderButton(p), "sent")
	assert.equal(state.read, 1)
	assert.equal(requests.length, 1)
	const rpc = requests[0]
	assert.ok(rpc instanceof Api.messages.GetBotCallbackAnswer)
	assert.equal(rpc.peer, peer)
	assert.equal(rpc.msgId, 110)
	assert.deepEqual(rpc.data, binary)
	assert.equal(rpc.password, undefined)
	assert.ok(!rpc.game)
})
it("does not press stale, changed, ambiguous or inaccessible buttons", async (t) => {
	const { p, state, requests } = fixture(t)
	state.allowed = false
	assert.equal(await pressLeaderButton(p), "unavailable")
	assert.equal(state.read, 0)
	state.allowed = true
	state.wrongPeer = true
	assert.equal(await pressLeaderButton(p), "unavailable")
	assert.equal(state.read, 0)
	state.wrongPeer = false
	state.failRead = true
	assert.equal(await pressLeaderButton(p), "unavailable")
	state.failRead = false
	for (const messages of [
		[],
		[original(), original()],
		[original({ id: 109 })],
		[original({ sender: bot({ id: bigInt(777) }) })],
		[original({ replyMarkup: markup(callback(label, Buffer.from([4]))) })],
	]) {
		state.messages = messages
		assert.equal(await pressLeaderButton(p), "unavailable")
	}
	state.messages = [original()]
	state.afterRead = () => {
		state.allowed = false
	}
	assert.equal(await pressLeaderButton(p), "unavailable")
	assert.deepEqual(requests, [])
})
it("never retries a callback after timeout or missing Telegram confirmation", async (t) => {
	const { p, state, requests } = fixture(t)
	state.result = "timeout"
	assert.equal(await pressLeaderButton(p), "uncertain")
	assert.equal(requests.length, 1)
	state.result = "empty"
	assert.equal(await pressLeaderButton(p), "uncertain")
	assert.equal(requests.length, 2)
})
