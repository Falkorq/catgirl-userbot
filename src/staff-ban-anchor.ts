import { Api, type TelegramClient } from "telegram"
import { localReplyId } from "./inbound-turns.js"
import { classifyProtectedTarget } from "./moderation.js"
import { resolveHistoryPeer } from "./peer-cache.js"

type StaffBanReview = {
	client: TelegramClient
	accountId: string
	chatId: string
	message: Api.Message
	actorId: string
	targetId: string
	selfId: string
	trustedIds: readonly string[]
	stillAllowed: () => boolean
}

const maxAge = 10 * 60_000
const maxHops = 8
const validId = (s: string) => /^[1-9]\d*$/u.test(s) && Number.isSafeInteger(Number(s))

function authorOf(m: Api.Message, p: StaffBanReview, now: number) {
	if (
		!(m instanceof Api.Message) ||
		!Number.isSafeInteger(m.id) ||
		m.id <= 0 ||
		!Number.isSafeInteger(m.date) ||
		m.date <= 0 ||
		now - m.date * 1000 >= maxAge ||
		m.date * 1000 > now + 15_000 ||
		!(m.peerId instanceof Api.PeerChannel) ||
		`-100${m.peerId.channelId}` !== p.chatId ||
		!(m.fromId instanceof Api.PeerUser) ||
		m.editDate ||
		m.post ||
		m.fromScheduled ||
		m.fwdFrom ||
		m.viaBotId ||
		m.groupedId ||
		m.entities?.some((e) => e instanceof Api.MessageEntityBlockquote)
	)
		return
	const reply = m.replyTo
	if (
		reply &&
		(!(reply instanceof Api.MessageReplyHeader) ||
			reply.quote ||
			reply.quoteText ||
			reply.quoteOffset != null ||
			reply.quoteEntities?.length ||
			reply.replyFrom ||
			reply.replyToScheduled ||
			!localReplyId(m) ||
			!Number.isSafeInteger(reply.replyToMsgId) ||
			reply.replyToMsgId! <= 0 ||
			reply.replyToMsgId! >= m.id)
	)
		return
	const sender = String(m.fromId.userId)
	if (
		String(m.senderId) !== sender ||
		!!m.out !== (sender === p.selfId) ||
		(m.sender &&
			(!(m.sender instanceof Api.User) ||
				String(m.sender.id) !== sender ||
				m.sender.bot ||
				m.sender.deleted ||
				(m.sender.self && sender !== p.selfId)))
	)
		return
	return sender
}

// Call only after a confirmed staff ban. The model supplies no message IDs.
// The caller still needs matching live evidence and a fresh deletion check.
export async function resolveStaffBanAnchor(
	p: StaffBanReview,
	now = Date.now,
): Promise<number | undefined> {
	try {
		const { actorId, selfId, targetId, trustedIds, message } = p
		if (
			!p.accountId ||
			!/^-100[1-9]\d*$/u.test(p.chatId) ||
			![actorId, selfId, targetId].every(validId) ||
			actorId === selfId ||
			!trustedIds.includes(actorId) ||
			classifyProtectedTarget({ userId: targetId, trustedIds, selfId }) ||
			!p.stillAllowed() ||
			authorOf(message, p, now()) !== actorId ||
			!message.message?.trim() ||
			!localReplyId(message)
		)
			return
		const peer = await resolveHistoryPeer(p.client, p.accountId, p.chatId)
		if (!(peer instanceof Api.InputPeerChannel)) return
		let id: number | undefined = message.id
		let latestDate = message.date
		for (let hop = 0; hop <= maxHops && id; hop++) {
			if (!p.stillAllowed()) return
			const rows = await p.client.getMessages(peer, { ids: [id] })
			const row = rows[0]
			if (rows.length !== 1 || !row || row.id !== id || row.date > latestDate) return
			const author = authorOf(row, p, now())
			if (!author || !p.stillAllowed()) return
			if (hop === 0) {
				if (
					author !== actorId ||
					row.date !== message.date ||
					row.message !== message.message ||
					localReplyId(row) !== localReplyId(message)
				)
					return
			} else if (author === targetId) return row.id
			else if (author !== actorId && author !== selfId) return
			latestDate = row.date
			id = localReplyId(row)
		}
	} catch {
		// A missing peer or interrupted read leaves no deletion authority.
		return
	}
}
