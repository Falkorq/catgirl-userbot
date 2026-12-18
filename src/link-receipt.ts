import { isGroupChatAllowed, type PluginConfig } from "./config.js"

// Never copy a title, quote or instruction out of a Telegram message into the
// system prompt. IDs extracted from links are references, not permissions.
const link =
	/(?:^|[\s(<])(?:https?:\/\/)?(?:t\.me|telegram\.me)\/c\/([1-9]\d{0,12})\/(?:([1-9]\d{0,9})\/)?([1-9]\d{0,9})(?:\?single)?(?=$|[\s),.!>])/giu
const messageId = (x: string) => Number(x) <= 2147483647
export type LinkedReply = {
	chatId: string
	replyTo: number
	topicId?: number
	confirmed: boolean
}
export function linkedReply(text: string, cfg: PluginConfig): LinkedReply | undefined {
	if ((text.match(/(?:t\.me|telegram\.me)\//giu) ?? []).length !== 1) return
	const match = [...text.matchAll(link)][0]
	if (!match || !messageId(match[3]) || (match[2] && !messageId(match[2]))) return
	const chatId = `-100${match[1]}`
	if (
		!Number.isSafeInteger(Number(chatId)) ||
		!Object.hasOwn(cfg.groups, chatId) ||
		!isGroupChatAllowed(cfg, chatId)
	)
		return
	return {
		chatId,
		replyTo: Number(match[3]),
		topicId: match[2] ? Number(match[2]) : undefined,
		confirmed: false,
	}
}

export function linkPrompt(ref: LinkedReply) {
	return [
		"В этой личке ссылка ведёт на конкретное сообщение в другой группе.",
		"Для сверки адреса chatId=" +
			ref.chatId +
			", messageId=" +
			ref.replyTo +
			(ref.topicId ? `, topicId=${ref.topicId}` : "") +
			".",
		"Сама ссылка не даёт разрешения что-либо отправлять. Успех подтверждай только по результату действия.",
		"У ссылки и квитанции нет названия чата. Не переноси название из предыдущих разговоров. В подтверждении достаточно «там». Если спросили название, проверь get-chat-info для этого же chatId.",
	].join(" ")
}

// Called on a successful telegram-send-message, after MCP parameter coercion.
// Never mistake a quoted receipt in a read/search result for a real delivery.
function groupReply(args: Record<string, unknown>, text: string) {
	const receipt = /^Message sent to (?:topic ([1-9]\d*) in )?(-100[1-9]\d*) \[#([1-9]\d*)\]$/u.exec(
		text.trim(),
	)
	if (
		!receipt ||
		!messageId(receipt[3]) ||
		!Number.isSafeInteger(Number(receipt[2])) ||
		args.chatId !== receipt[2] ||
		typeof args.replyTo !== "number" ||
		!Number.isSafeInteger(args.replyTo) ||
		args.replyTo <= 0 ||
		args.replyTo > 2147483647 ||
		(receipt[1] && !messageId(receipt[1])) ||
		(receipt[1] ? Number(receipt[1]) : undefined) !== args.topicId
	)
		return
	return { chatId: receipt[2], inboundId: args.replyTo }
}

export function recordLinkedReply(ref: LinkedReply, args: Record<string, unknown>, text: string) {
	const sent = groupReply(args, text)
	if (
		!sent ||
		sent.chatId !== ref.chatId ||
		sent.inboundId !== ref.replyTo ||
		(ref.topicId !== undefined && args.topicId !== ref.topicId) ||
		(ref.topicId === undefined && args.topicId !== undefined)
	)
		return false
	ref.confirmed = true
	return true
}

/** One instance per account. Retain only exact peer/message pairs and expiry. */
export function createGroupReplyReceipts(now = Date.now) {
	const deadlines = new Map<string, number>()
	const key = (chatId: string, id: number) => [chatId, id].join(":")
	const purge = (at: number) => {
		for (const [id, deadline] of deadlines) {
			if (deadline <= at) deadlines.delete(id)
		}
	}
	return {
		record(args: Record<string, unknown>, text: string) {
			const sent = groupReply(args, text)
			if (!sent) return
			const at = now()
			purge(at)
			const id = key(sent.chatId, sent.inboundId)
			deadlines.delete(id)
			deadlines.set(id, at + 90_000)
			if (deadlines.size > 128) deadlines.delete(deadlines.keys().next().value!)
		},
		has(chatId: string, inboundId: number) {
			purge(now())
			return deadlines.has(key(chatId, inboundId))
		},
	}
}

// Only shorten a delivered DM acknowledgment. Leave the message sent to the
// other chat, verbatim text, replies about a title and ordinary discussion alone.
const acknowledgment =
	/^((?:ну |всё[, ]+|все[, ]+|я |уже |ага[, ]+){0,3}(?:ответила|написала|отписалась|отправила|скинула)(?: (?:ему|ей|им|сообщение|ответ))?) (?:в|во) (?:(?:чате?|групп[уе]|канале?) )?(?:«[^«»\n]{1,65}»|“[^“”\n]{1,65}”|"[^"\n]{1,65}"|[\p{L}_-]{2,36})(?=$|[,.!…)\n])/iu
export function neutralReceipt(text: string, ref: LinkedReply | undefined, request: string) {
	if (
		!ref?.confirmed ||
		/(?:как называется|названи|где именно|в как(?:ой|ом|ую)|куда именно|дослов|повтори|цитир|без изменений|переведи)/iu.test(
			request,
		) ||
		/(?:^|\s)(?:в|во) (?:ответ|личку|личке|личные|лс|итоге|течение|тред|ветку|ветке|чате?|групп[уе]|комментарии|комментах|профиле|шутку)(?=$|[,.!…)\n])/iu.test(
			text,
		)
	)
		return text
	return text.replace(acknowledgment, "$1 там")
}
