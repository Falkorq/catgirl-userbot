import { createHash } from "node:crypto"
import { Api, type TelegramClient } from "telegram"
import { localReplyId } from "./inbound-turns.js"
import { resolveHistoryPeer } from "./peer-cache.js"
import {
	classifyWarnClarification,
	createWarnClarificationStore,
	type WarnClarificationKey,
} from "./warn-clarification.js"

const question = "за что именно дать варн?"
const request =
	/^(?:(?:юки|yuki)[,! ]+)?(?:мне (?:он|она) не нравится[, ]+)?(?:пожалуйста[, ]+)?(?:(?:можешь )?(?:дай|выдай|дать|выдать|поставь|поставить) (?:(?:ему|ей) )?(?:варн|предупреждение)|варни|предупреди|варн)(?: командой)?[?!. ]*$/iu
const cancel =
	/^(?:(?:юки|yuki)[,! ]+)?(?:отмена|отмени(?: варн)?|не (?:нужно|надо|давай|выдавай|варни|предупреждай)|передумал[аи]?|забей|стоп)(?:$|[ ,.?!])/iu
const assent = /^(?:разрешаю|да|согласен|согласна|можно|подтверждаю)[ .!]*$/iu
const ttl = 10 * 60_000
function digest(m: Api.Message) {
	return createHash("sha256")
		.update(JSON.stringify([m.id, m.date, m.message, localReplyId(m), m.replyTo?.replyToTopId]))
		.digest("hex")
}
function plain(m: Api.Message, key: WarnClarificationKey, author: string, self = false) {
	const r = m.replyTo
	return (
		m instanceof Api.Message &&
		m.peerId instanceof Api.PeerChannel &&
		`-100${m.peerId.channelId}` === key.chatId &&
		m.fromId instanceof Api.PeerUser &&
		String(m.fromId.userId) === author &&
		String(m.senderId) === author &&
		!!m.out === self &&
		(!m.sender ||
			(m.sender instanceof Api.User &&
				!m.sender.bot &&
				!m.sender.deleted &&
				String(m.sender.id) === author)) &&
		Number.isSafeInteger(m.id) &&
		m.id > 0 &&
		Number.isSafeInteger(m.date) &&
		m.date > 0 &&
		!m.post &&
		!m.fromScheduled &&
		!m.fwdFrom &&
		!m.viaBotId &&
		!m.groupedId &&
		!m.editDate &&
		!m.media &&
		!!m.message?.trim() &&
		!m.entities?.some(
			(e) => !/MessageEntity(?:Bold|Italic|Underline|Strike|Spoiler)$/u.test(e.className),
		) &&
		!r?.quoteText &&
		!r?.quote &&
		!r?.replyFrom &&
		!r?.replyToScheduled &&
		!r?.replyToPeerId &&
		(r?.forumTopic ? (r.replyToTopId ?? r.replyToMsgId) : undefined) === key.threadId
	)
}

type Input = {
	key: WarnClarificationKey
	client: TelegramClient
	selfId: string
	m: Api.Message
	parent?: Api.Message
	allowed: (target?: string) => boolean
	member: (target: string) => Promise<boolean>
	reply: (text: string) => Promise<{ messageId: string; chatId: string }>
	warn: (target: string, reason: string, since: number, valid: () => boolean) => Promise<string>
}

export function createLiveWarn(now = Date.now) {
	const store = createWarnClarificationStore(now, ttl)
	const revisions = new Map<string, number>()
	const scope = (k: WarnClarificationKey) =>
		JSON.stringify([k.accountId, k.chatId, k.actorId, k.threadId])
	// Cancel even while another task is waiting on a Telegram read or the store lock.
	function arrive(key: WarnClarificationKey, m: Api.Message, otherOrder: boolean) {
		if (m.fwdFrom || m.viaBotId || m.editDate || m.replyTo?.quoteText) return
		const text = m.message?.trim() ?? ""
		if (
			cancel.test(text) ||
			request.test(text) ||
			otherOrder ||
			/^\/(?:d?(?:ban|warn|mute)|unwarn)(?:@|\s|$)/iu.test(text)
		) {
			const k = scope(key)
			if ((revisions.get(k) ?? 0) >= m.id) return
			revisions.set(k, m.id)
			if (revisions.size > 256) revisions.delete(revisions.keys().next().value!)
			store.cancel(key)
		}
	}
	async function handle(p: Input): Promise<boolean> {
		const { key, m, selfId, parent } = p
		const text = m.message?.trim() ?? ""
		const parentId = localReplyId(m)
		const pending = store.get(key)
		const same =
			!!parentId &&
			!!pending &&
			[pending.requestMessageId, pending.questionMessageId].includes(parentId)
		const opening = request.test(text) && !!parentId
		const reason = classifyWarnClarification(text)
		const ownQuestion = !!parent?.out && parent.message === question
		if (!opening && !same && !ownQuestion) return false
		if (!opening && (!reason || !same)) return !!(reason || assent.test(text) || cancel.test(text))
		if (
			!selfId ||
			!p.allowed() ||
			!plain(m, key, key.actorId) ||
			now() - m.date * 1000 > 180000 ||
			m.date * 1000 > now() + 15000
		)
			return true
		const revision = revisions.get(scope(key))
		if (revision && (opening ? revision !== m.id : revision !== pending?.requestMessageId))
			return true
		const current = () => revisions.get(scope(key)) === revision
		if (opening) {
			const target = parent?.fromId instanceof Api.PeerUser ? String(parent.fromId.userId) : ""
			if (
				!parent ||
				parent.id !== parentId ||
				parent.id >= m.id ||
				parent.date > m.date ||
				!target ||
				target === key.actorId ||
				target === selfId ||
				!plain(parent, key, target) ||
				!p.allowed(target) ||
				!(await p.member(target))
			) {
				if (current() && p.allowed())
					await p.reply("ответь на сообщение обычного участника, чтобы я точно поняла кому")
				return true
			}
			if (!p.allowed(target) || !current()) return true
			const sent = await p.reply(question)
			const id = Number(sent.messageId)
			if (
				sent.chatId === key.chatId &&
				Number.isSafeInteger(id) &&
				id > m.id &&
				current() &&
				p.allowed(target)
			) {
				store.open(
					{
						key,
						originalMessageId: parent.id,
						targetUserId: target,
						requestMessageId: m.id,
						questionMessageId: id,
						originalHash: digest(parent),
						requestHash: digest(m),
					},
					m.date * 1000,
				)
			}
			return true
		}
		if (
			!pending ||
			!same ||
			!reason ||
			m.id <= pending.questionMessageId ||
			!store.consume(key, { questionMessageId: pending.questionMessageId })
		)
			return true
		const target = pending.targetUserId
		const valid = () =>
			current() && now() >= pending.openedAt && now() < pending.expiresAt && p.allowed(target)
		if (!valid()) return true
		let result: string
		try {
			const peer = await resolveHistoryPeer(p.client, key.accountId, key.chatId)
			if (!(peer instanceof Api.InputPeerChannel)) return true
			const ids = [
				pending.originalMessageId,
				pending.requestMessageId,
				pending.questionMessageId,
				m.id,
			]
			const rows = await p.client.getMessages(peer, { ids })
			const [original, order, asked, detail] = rows
			if (
				rows.length !== 4 ||
				!ids.every((id, i) => rows[i]?.id === id) ||
				!plain(original, key, target) ||
				!plain(order, key, key.actorId) ||
				!plain(asked, key, selfId, true) ||
				!plain(detail, key, key.actorId) ||
				digest(original) !== pending.originalHash ||
				digest(order) !== pending.requestHash ||
				digest(detail) !== digest(m) ||
				localReplyId(order) !== original.id ||
				localReplyId(asked) !== order.id ||
				asked.message !== question ||
				localReplyId(detail) !== parentId ||
				asked.date < order.date ||
				detail.date < asked.date ||
				!valid() ||
				!(await p.member(target)) ||
				!valid()
			)
				return true
			result = await p.warn(target, reason, pending.openedAt, valid)
		} catch {
			result = "не смогла подтвердить варн, проверь историю"
		}
		if (current() && p.allowed()) await p.reply(result)
		return true
	}
	function related(key: WarnClarificationKey, m: Api.Message, parent?: Api.Message) {
		const pending = store.get(key)
		const id = localReplyId(m)
		return (
			!!id &&
			((parent?.out === true && parent.message === question) ||
				pending?.questionMessageId === id ||
				pending?.requestMessageId === id)
		)
	}
	return { arrive, handle, related }
}

export function discussionOnly(text: string) {
	return (
		assent.test(text.trim()) ||
		!!classifyWarnClarification(text) ||
		cancel.test(text.trim()) ||
		/^(?:а )?(?:если|допустим|например|представь|то есть допустимо|подкол был|это (?:же )?было|можешь замутить[?!. ]*$)/iu.test(
			text.trim(),
		) ||
		/^(?:юки[, ]+)?(?:прочитай|посмотри)[?!. ]*$/iu.test(text.trim())
	)
}
