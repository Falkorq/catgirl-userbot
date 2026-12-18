import { Api } from "telegram"
import { localReplyId } from "./inbound-turns.js"

export const typingUpdateTypes = [
	Api.UpdateUserTyping,
	Api.UpdateChatUserTyping,
	Api.UpdateChannelUserTyping,
]

const validId = (value: unknown) => /^[1-9]\d{0,18}$/u.test(String(value))
const lifetime = 6000 // https://core.telegram.org/constructor/updateChatUserTyping
const maxWait = 9000
const maxKeys = 256

function key(chatId: string, senderId: string, topic?: number) {
	return `${chatId}:${senderId}:${topic ?? ""}`
}

function identity(event: unknown) {
	let chatId: string
	let senderId: string
	let topic: number | undefined
	if (event instanceof Api.UpdateUserTyping) {
		if (!validId(event.userId)) return
		chatId = senderId = String(event.userId)
		if ("topMsgId" in event && event.topMsgId != null) return // Unknown DM thread.
	} else if (
		event instanceof Api.UpdateChatUserTyping ||
		event instanceof Api.UpdateChannelUserTyping
	) {
		if (!(event.fromId instanceof Api.PeerUser) || !validId(event.fromId.userId)) return
		senderId = String(event.fromId.userId)
		if (event instanceof Api.UpdateChannelUserTyping) {
			if (!validId(event.channelId)) return
			chatId = `-100${event.channelId}`
			topic = event.topMsgId
			if (topic != null && (!Number.isSafeInteger(topic) || topic <= 0 || topic > 0x7fffffff))
				return
		} else {
			if (!validId(event.chatId)) return
			chatId = `-${event.chatId}`
		}
	} else return
	return { chatId, senderId, topic, action: event.action }
}

function messageKey(m: Api.Message) {
	const chatId = m.chatId?.toString()
	const senderId = m.senderId?.toString()
	if (!chatId || !senderId) return
	const topic =
		m.replyTo?.replyToTopId ?? (m.replyTo?.forumTopic ? m.replyTo.replyToMsgId : undefined)
	return key(chatId, senderId, topic)
}

/** Account-local, transient deadlines only. Typing never grants permission to respond. */
export function createTypingPresence(now: () => number = () => performance.now()) {
	const expires = new Map<string, number>()
	function purge(at: number) {
		for (const [k, end] of expires) {
			if (end > at) break
			expires.delete(k)
		}
	}
	return {
		observe(event: unknown, allowed: (chatId: string, senderId: string) => boolean) {
			const typing = identity(event)
			if (!typing) return
			const { chatId, senderId, topic, action } = typing
			const k = key(chatId, senderId, topic)
			expires.delete(k)
			if (!(action instanceof Api.SendMessageTypingAction) || !allowed(chatId, senderId)) return
			const at = now()
			purge(at)
			expires.set(k, at + lifetime)
			if (expires.size > maxKeys) expires.delete(expires.keys().next().value!)
		},
		arrive(message: Api.Message) {
			const k = messageKey(message)
			if (k) expires.delete(k)
		},
		waitMs(message: Api.Message, elapsedMs: number) {
			if (
				!Number.isFinite(elapsedMs) ||
				elapsedMs < 0 ||
				elapsedMs >= maxWait ||
				message.media ||
				message.groupedId ||
				message.fwdFrom ||
				message.viaBotId ||
				message.replyTo?.quoteText ||
				message.replyTo?.replyToPeerId ||
				localReplyId(message) ||
				message.entities?.length ||
				!message.message?.trim() ||
				/^\s*[/>«“"\x60]/u.test(message.message)
			)
				return 0
			const k = messageKey(message)
			if (!k) return 0
			const at = now()
			purge(at)
			const end = expires.get(k)
			// Recheck frequently enough to release a pending batch on cancel, without
			// a listener or a new timer for every individual typing update.
			return end ? Math.ceil(Math.min(200, end - at, maxWait - elapsedMs)) : 0
		},
		isChatTyping(chatId: string) {
			purge(now())
			for (const k of expires.keys()) if (k.startsWith(`${chatId}:`)) return true
			return false
		},
		clear: () => expires.clear(),
	}
}
