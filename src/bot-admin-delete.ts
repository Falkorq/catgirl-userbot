import { Api, type TelegramClient } from "telegram"
import { localReplyId } from "./inbound-turns.js"
import { classifyProtectedTarget } from "./moderation.js"
import { resolveHistoryPeer } from "./peer-cache.js"

type Options = {
	client: TelegramClient
	accountId: string
	chatId: string
	message: Api.Message
	text: string
	actorId: string
	selfId: string
	trustedIds: readonly string[]
	canDelete: () => Promise<void>
	stillAllowed: () => boolean
}

type Outcome =
	| { kind: "deleted"; userId: string; messageId: number }
	| { kind: "failed"; reply: string }
	| undefined

const failed = (reply: string) => ({ kind: "failed" as const, reply })
const unknown = "не смогла проверить сообщение и автора, ничего не удаляла"
const unavailable = "для этого сообщения удаление недоступно"
const validId = (s: string) => /^[1-9]\d*$/u.test(s) && Number.isSafeInteger(Number(s))

// Live dispatch checks the addressed account for /d@username, the priority
// role and the exact group's opt-in before entering this single-message path.
export function isBotAdminDeleteRequest(text: string): boolean {
	const s = text.trim()
	if (/[\r\n]/u.test(s)) return false
	if (/^\/d(?:@[a-z0-9_]{2,32})?$/iu.test(s)) return true
	return /^(?:(?:юки|yuki)[ ,!]+)?(?:пожалуйста[, ]+)?(?:удали(?: (?:это|(?:это )?сообщение|(?:эту )?рекламу|спам))?|(?:такую |эту )?рекламу (?:тоже )?удал(?:и|яй))(?:[, ]+(?:юки|yuki|пожалуйста))?[.!]*$/iu.test(
		s,
	)
}

function inChat(message: Api.Message, chatId: string) {
	return (
		message.peerId instanceof Api.PeerChannel &&
		`-100${message.peerId.channelId.toString()}` === chatId
	)
}

export async function tryBotAdminDelete(p: Options): Promise<Outcome> {
	const { message, client, chatId, actorId, trustedIds, selfId } = p
	if (!isBotAdminDeleteRequest(p.text)) return
	const id = localReplyId(message)
	if (!id) return
	if (
		!Number.isSafeInteger(id) ||
		id <= 0 ||
		id >= message.id ||
		!Number.isSafeInteger(message.id) ||
		!inChat(message, chatId) ||
		!validId(actorId) ||
		!validId(selfId) ||
		actorId === selfId ||
		!trustedIds.includes(actorId) ||
		!(message.fromId instanceof Api.PeerUser) ||
		String(message.fromId.userId) !== actorId ||
		String(message.senderId) !== actorId ||
		(message.sender &&
			(!(message.sender instanceof Api.User) ||
				String(message.sender.id) !== actorId ||
				message.sender.bot)) ||
		message.out ||
		message.post ||
		message.fwdFrom ||
		message.viaBotId ||
		message.groupedId ||
		message.media ||
		message.replyTo?.quote ||
		message.replyTo?.quoteText ||
		message.replyTo?.replyFrom ||
		message.replyTo?.replyToScheduled ||
		message.entities?.some((e) => !(e instanceof Api.MessageEntityBotCommand)) ||
		message.message?.trim() !== p.text.trim()
	)
		return failed(unavailable)
	let peer: Api.InputPeerChannel
	let userId: string
	try {
		if (!p.stillAllowed()) return failed(unavailable)
		const resolved = await resolveHistoryPeer(client, p.accountId, chatId)
		if (!(resolved instanceof Api.InputPeerChannel)) return failed(unknown)
		peer = resolved
		const messages = await client.getMessages(peer, { ids: [id] })
		const original = messages[0]
		if (
			original instanceof Api.Message &&
			original.id === id &&
			inChat(original, chatId) &&
			original.out
		)
			return failed("ответь «удали» прямо на сообщение, которое нужно убрать")
		if (
			messages.length !== 1 ||
			!(original instanceof Api.Message) ||
			original.id !== id ||
			!inChat(original, chatId) ||
			original.out ||
			original.post ||
			!(original.fromId instanceof Api.PeerUser)
		)
			return failed(unknown)
		userId = String(original.fromId.userId)
		if (!validId(userId) || String(original.senderId) !== userId) return failed(unknown)
		if (classifyProtectedTarget({ userId, trustedIds, selfId })) return failed(unavailable)
		// Use the immediate sender, never a forwarded author's badge or viaBotId.
		const author = original.sender ?? (await client.getEntity(original.fromId))
		if (
			!(author instanceof Api.User) ||
			String(author.id) !== userId ||
			author.deleted ||
			author.self
		)
			return failed(unknown)
		if (author.bot !== true) return
		const participant =
			author.accessHash && !author.min
				? new Api.InputPeerUser({ userId: author.id, accessHash: author.accessHash })
				: await client.getInputEntity(original.fromId)
		if (!(participant instanceof Api.InputPeerUser) || String(participant.userId) !== userId)
			return failed(unknown)
		const status = await client.invoke(
			new Api.channels.GetParticipant({ channel: peer, participant }),
		)
		const role = status.participant
		if (role instanceof Api.ChannelParticipantCreator) return failed(unavailable)
		if (!(role instanceof Api.ChannelParticipantAdmin)) return
		if (role.self || String(role.userId) !== userId) return failed(unknown)
		const live = status.users?.find((user) => String(user.id) === userId)
		if (live && (!(live instanceof Api.User) || live.bot !== true || live.self || live.deleted))
			return failed(unknown)
	} catch {
		return failed(unknown)
	}
	try {
		await p.canDelete()
		if (!p.stillAllowed()) return failed(unavailable)
	} catch {
		return failed("не смогла подтвердить права на удаление")
	}
	// A transport timeout might follow a successful write. Never fall through
	// to the normal moderation tool or retry an uncertain result.
	const unconfirmed = "телеграм не подтвердил удаление, повторять не буду"
	try {
		const result = await client.deleteMessages(peer, [id], { revoke: true })
		if (
			result?.length !== 1 ||
			!Number.isSafeInteger(result[0]?.ptsCount) ||
			result[0].ptsCount <= 0
		)
			return failed(unconfirmed)
		return { kind: "deleted", userId, messageId: id }
	} catch {
		return failed(unconfirmed)
	}
}
