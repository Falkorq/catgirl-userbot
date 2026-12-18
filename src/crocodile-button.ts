import { Api, type TelegramClient } from "telegram"
import { resolveHistoryPeer } from "./peer-cache.js"

// A request is never an arbitrary button label, callback value or index.
const request =
	/^(?:(?:юки|yuki)[ ,!]+)?(?:пожалуйста[, ]+)?(?:нажми|жми) (?:на )?(?:(?:(?:инлайн|inline)[ -])?кнопку:? )?(.+?)(?:[, ]+пожалуйста)?[.!]*$/iu
const title = /^(?:[✋🖐]\uFE0F? )?Хочу быть ведущим!$/u
const requestedTitle = /^(?:[✋🖐]\uFE0F? )?хочу быть ведущим!?$/iu
const quotePairs = [
	["«", "»"],
	["“", "”"],
	["„", "“"],
	['"', '"'],
	["'", "'"],
] as const

export function leaderButtonRequest(text: string): boolean {
	if (text.length > 140 || /[\p{Cc}\p{Cf}]/u.test(text)) return false
	const match = request.exec(text.trim().replace(/ +/gu, " "))
	if (!match) return false
	const label = match[1]
	if (requestedTitle.test(label)) return true
	return quotePairs.some(
		([a, b]) => label.startsWith(a) && label.endsWith(b) && requestedTitle.test(label.slice(1, -1)),
	)
}

function validGroup(chatId: string) {
	return /^-100[1-9]\d*$/u.test(chatId) && Number.isSafeInteger(Number(chatId))
}
function validId(id: number) {
	return Number.isSafeInteger(id) && id > 0 && id <= 2147483647
}
function validData(data: unknown): data is Buffer {
	return Buffer.isBuffer(data) && data.length >= 1 && data.length <= 64
}

/** The controller owns live-round freshness. Recheck the native Telegram
 * message and every identifier here, including on a fresh read before sending. */
export function leaderButton(
	message: Api.Message,
	chatId: string,
	botId: string,
): Buffer | undefined {
	if (
		!validGroup(chatId) ||
		!/^[1-9]\d*$/u.test(botId) ||
		!Number.isSafeInteger(Number(botId)) ||
		!(message instanceof Api.Message) ||
		!validId(message.id) ||
		!(message.peerId instanceof Api.PeerChannel) ||
		`-100${String(message.peerId.channelId)}` !== chatId ||
		String(message.chatId) !== chatId ||
		!(message.fromId instanceof Api.PeerUser) ||
		String(message.fromId.userId) !== botId ||
		String(message.senderId) !== botId ||
		!(message.sender instanceof Api.User) ||
		String(message.sender.id) !== botId ||
		!message.sender.bot ||
		message.sender.deleted ||
		message.sender.username?.toLowerCase() !== "crocodile_game_bot" ||
		message.out ||
		message.post ||
		message.postAuthor ||
		message.fwdFrom ||
		message.viaBotId ||
		message.fromScheduled ||
		message.groupedId ||
		message.media instanceof Api.MessageMediaStory ||
		message.media instanceof Api.MessageMediaInvoice ||
		message.media instanceof Api.MessageMediaPaidMedia ||
		message.replyTo instanceof Api.MessageReplyStoryHeader ||
		message.replyTo?.quote ||
		message.replyTo?.quoteText ||
		message.replyTo?.quoteEntities?.length ||
		message.replyTo?.replyFrom ||
		message.replyTo?.replyToPeerId ||
		message.replyTo?.replyToScheduled ||
		!(message.replyMarkup instanceof Api.ReplyInlineMarkup) ||
		!Array.isArray(message.replyMarkup.rows)
	)
		return
	let selected: Buffer | undefined
	for (const row of message.replyMarkup.rows) {
		if (!(row instanceof Api.KeyboardButtonRow) || !Array.isArray(row.buttons)) return
		for (const button of row.buttons) {
			if (!button || typeof button.text !== "string") return
			if (!title.test(button.text)) continue
			if (
				selected ||
				!(button instanceof Api.KeyboardButtonCallback) ||
				button.requiresPassword ||
				!validData(button.data)
			)
				return
			selected = Buffer.from(button.data)
		}
	}
	return selected
}

type PressOptions = {
	client: TelegramClient
	accountId: string
	chatId: string
	botId: string
	messageId: number
	data: Buffer
	stillAllowed: () => boolean
}

export async function pressLeaderButton(
	p: PressOptions,
): Promise<"sent" | "unavailable" | "uncertain"> {
	const { client, accountId, chatId, botId, messageId, stillAllowed } = p
	let attempted = false
	try {
		const ready = () => client.connected !== false && stillAllowed()
		if (
			!accountId.trim() ||
			!validGroup(chatId) ||
			!validId(messageId) ||
			!validData(p.data) ||
			!ready()
		)
			return "unavailable"
		const expected = Buffer.from(p.data)
		const peer = await resolveHistoryPeer(client, accountId, chatId)
		if (!(peer instanceof Api.InputPeerChannel) || !ready()) return "unavailable"
		const messages = await client.getMessages(peer, { ids: [messageId] })
		const original = messages[0]
		if (messages.length !== 1 || !original || original.id !== messageId) return "unavailable"
		const data = leaderButton(original, chatId, botId)
		if (!data?.equals(expected)) return "unavailable"
		const request = new Api.messages.GetBotCallbackAnswer({ peer, msgId: messageId, data })
		if (!ready()) return "unavailable"
		attempted = true
		const result = await client.invoke(request)
		// No links, callback text, alert or UI from the bot enter the conversation.
		// Acknowledgment does not prove that Yuki became the leader.
		return result instanceof Api.messages.BotCallbackAnswer ? "sent" : "uncertain"
	} catch {
		return attempted ? "uncertain" : "unavailable"
	}
}
