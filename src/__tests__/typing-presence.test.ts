import assert from "node:assert/strict"
import { describe, it } from "node:test"
import bigInt from "big-integer"
import { Api } from "telegram"
import { createTypingPresence, typingUpdateTypes } from "../typing-presence.js"

const accept = () => true
const id = bigInt(17)
const user = new Api.PeerUser({ userId: id })
const typing = new Api.SendMessageTypingAction()
const cancel = new Api.SendMessageCancelAction()
const dm = (action: Api.TypeSendMessageAction = typing) =>
	new Api.UpdateUserTyping({ userId: id, action })
const group = new Api.UpdateChatUserTyping({ chatId: bigInt(19), fromId: user, action: typing })
const channel = (topMsgId?: number, action: Api.TypeSendMessageAction = typing) =>
	new Api.UpdateChannelUserTyping({ channelId: bigInt(777), fromId: user, action, topMsgId })
function message(extra: object = {}): Api.Message {
	return { chatId: "17", senderId: "17", message: "а ты", ...extra } as unknown as Api.Message
}
const atTopic = (root: number) =>
	message({ chatId: "-100777", replyTo: { forumTopic: true, replyToMsgId: root } })

describe("account-local Telegram typing", () => {
	it("honors DM, basic group and supergroup identity and forgets a consumed typing pulse", () => {
		const presence = createTypingPresence(() => 1000)
		const messages = [message(), message({ chatId: "-19" }), message({ chatId: "-100777" })]
		const events = [dm(), group, channel()]
		for (const [i, update] of events.entries()) {
			assert.ok(typingUpdateTypes.some((t) => update instanceof t))
			assert.equal(presence.waitMs(messages[i], 1000), 0)
			presence.observe(update, (chatId, senderId) => {
				assert.equal(chatId, String(messages[i].chatId))
				assert.equal(senderId, "17")
				return true
			})
			assert.equal(presence.waitMs(messages[i], 1000), 200)
			assert.equal(presence.isChatTyping(String(messages[i].chatId)), true)
			presence.arrive(messages[i])
			assert.equal(presence.isChatTyping(String(messages[i].chatId)), false)
		}
	})

	it("applies updates only after a new input and releases on cancel, non-text or reset", () => {
		const presence = createTypingPresence()
		for (const stop of [
			cancel,
			new Api.SendMessageRecordAudioAction(),
			new Api.SendMessageChooseStickerAction(),
		]) {
			presence.observe(dm(), accept)
			presence.arrive(message())
			assert.equal(presence.waitMs(message(), 1200), 0)
			presence.observe(dm(), accept)
			presence.observe(dm(stop), accept)
			assert.equal(presence.waitMs(message(), 1200), 0)
		}
		presence.observe(dm(), accept)
		presence.clear()
		assert.equal(presence.isChatTyping("17"), false)
	})

	it("never extends for another user, chat, account or topic", () => {
		const presence = createTypingPresence()
		const other = createTypingPresence()
		presence.observe(channel(73), accept)
		assert.equal(presence.waitMs(atTopic(73), 500), 200)
		assert.equal(other.waitMs(atTopic(73), 500), 0)
		assert.equal(presence.waitMs(atTopic(74), 500), 0)
		assert.equal(presence.waitMs(message({ chatId: "-100777" }), 500), 0)
		assert.equal(
			presence.waitMs(
				message({
					chatId: "-100777",
					senderId: "18",
					replyTo: { forumTopic: true, replyToMsgId: 73 },
				}),
				500,
			),
			0,
		)
		assert.equal(presence.waitMs(message(), 500), 0)
		presence.arrive(atTopic(74))
		presence.observe(channel(74, cancel), accept)
		assert.equal(presence.waitMs(atTopic(73), 500), 200)
		presence.arrive(atTopic(73))
		assert.equal(presence.isChatTyping("-100777"), false)
	})

	it("honors six seconds expiry, including a refresh, but caps the entire pending turn", () => {
		let at = 0
		const presence = createTypingPresence(() => at)
		presence.observe(dm(), accept)
		at = 5988
		assert.equal(presence.waitMs(message(), at), 12)
		at = 6000
		assert.equal(presence.isChatTyping("17"), false)
		presence.observe(dm(), accept)
		at = 8999
		assert.equal(presence.waitMs(message(), at), 1)
		at = 9000
		presence.observe(dm(), accept)
		assert.equal(presence.waitMs(message(), at), 0)
		assert.equal(presence.waitMs(message(), Number.NaN), 0)
	})

	it("ignores nonparticipants and blocked peers and stores at most 256 live deadlines", () => {
		const presence = createTypingPresence(() => 1)
		presence.observe(dm(), () => false)
		presence.observe(group, () => false)
		presence.observe(channel(-5), accept)
		presence.observe(
			new Api.UpdateChannelUserTyping({
				channelId: bigInt(777),
				fromId: new Api.PeerChannel({ channelId: id }),
				action: typing,
			}),
			accept,
		)
		presence.observe(undefined, accept)
		for (const chat of ["17", "-19", "-100777"]) assert.equal(presence.isChatTyping(chat), false)
		for (let i = 1; i <= 257; i++)
			presence.observe(new Api.UpdateUserTyping({ userId: bigInt(i), action: typing }), accept)
		assert.equal(presence.isChatTyping("1"), false)
		assert.equal(presence.isChatTyping("2"), true)
		assert.equal(presence.isChatTyping("257"), true)
	})

	it("never holds quotes, commands, albums, forwards or formatted text", () => {
		const presence = createTypingPresence()
		presence.observe(dm(), accept)
		for (const extra of [
			{ message: "/ban" },
			{ message: "   > цитата" },
			{ message: "" },
			{ groupedId: 1 },
			{ media: {} },
			{ fwdFrom: {} },
			{ replyTo: { replyToMsgId: 3 } },
			{ replyTo: { quoteText: "цитата" } },
			{ replyTo: { replyToPeerId: { userId: id } } },
			{ viaBotId: 5 },
			{ entities: [{}] },
		])
			assert.equal(presence.waitMs(message(extra), 300), 0)
	})
})
