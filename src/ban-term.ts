import { Api, type TelegramClient } from "telegram"
import { buildBanRightsSpec, formatDurationLabelRu } from "./group-commands.js"
import { localReplyId } from "./inbound-turns.js"

type Change = { seconds?: number; shorter?: boolean }
const duration =
	/^([1-9]\d{0,5}) *(минут(?:у|ы)?|мин|м|m|час(?:а|ов)?|ч|h|день|дня|дней|сутки|суток|д|d)$/iu

/** Only replace a term on a live, addressed reply. No target is taken from text. */
export function banTermRequest(text: string): Change | undefined {
	const s = text
		.trim()
		.toLowerCase()
		.replace(/ё/gu, "е")
		.replace(/[\t ]+/gu, " ")
		.replace(/^(?:(?:юки|yuki|пожалуйста|ну)[, !]+){1,3}/u, "")
	const action =
		/^(?:(?:ты )?забанила(?: его| ее)?(?: навсегда| бессрочно)?[,. ]+)?(измени|поменяй|исправь|замени|сократи|смени|обнови) (?:ему |ей )?(?:срок (?:этого )?)?(?:бана?|блокировк[уи]|ограничени[яей])(?=$|[\s,.!?])/u.exec(
			s,
		)
	if (!action) return
	const rest = s
		.slice(action[0].length)
		.trim()
		.replace(/(?:[, ]+пожалуйста)?[!. ]*$/u, "")
	const token = /^(на|до) (.+)$/u.exec(rest)
	if (!token || (action[1] === "сократи" && token[1] !== "до")) return {}
	const amount = duration.exec(token[2])
	if (!amount) return {}
	const seconds =
		Number(amount[1]) * (/^[mм]/u.test(amount[2]) ? 60 : /^[hч]/u.test(amount[2]) ? 3600 : 86400)
	if (seconds < 60 || seconds > 365 * 86400) return {}
	return { seconds, shorter: action[1] === "сократи" }
}

type Scope = { chatId: string; threadId?: number }
type Edit = {
	client: Pick<TelegramClient, "getEntity" | "getInputEntity" | "invoke">
	request: Change
	scope: Scope
	actor: string
	selfId: string
	message: Api.Message
	parent?: Api.Message
	allowed: (id: string) => boolean
	rights: () => Promise<void>
	record: (id: string, seconds: number) => Promise<void>
}

const needTarget = "ответь на моё подтверждение бана или на сообщение самого участника"
const unknown = "не удалось подтвердить новый срок в телеграме, повторять действие не буду"
const noBan = "действующий бан не подтверждён, ничего не меняла"

function original(m: Api.Message) {
	return (
		!m.fwdFrom &&
		!m.viaBotId &&
		!m.editDate &&
		!m.replyTo?.quote &&
		!m.replyTo?.quoteText &&
		!m.replyTo?.replyFrom &&
		!m.replyTo?.replyToScheduled
	)
}
function topic(m: Api.Message) {
	return m.replyTo?.forumTopic ? (m.replyTo.replyToTopId ?? m.replyTo.replyToMsgId) : undefined
}

export function createBanTerms(now = Date.now) {
	// Bind the receipt to the ID actually passed to a successful Telegram ban.
	// A name, a quote, or an earlier chat-history line is never a receipt.
	const receipts = new Map<string, { user: string; at: number }>()
	const claimed = new Set<string>()
	const key = (scope: Scope, id: number) => JSON.stringify([scope.chatId, scope.threadId ?? 0, id])
	function remember(scope: Scope, receipt: number, user: string) {
		if (!Number.isSafeInteger(receipt) || receipt < 1 || !/^[1-9]\d*$/u.test(user)) return
		const k = key(scope, receipt)
		receipts.set(k, { user, at: now() })
		if (receipts.size > 128) receipts.delete(receipts.keys().next().value!)
	}
	async function change(p: Edit) {
		const { request, scope, actor, selfId, message: m, parent, client } = p
		const parsed = banTermRequest(m.message ?? "")
		if (
			!request.seconds ||
			request.seconds !== parsed?.seconds ||
			request.shorter !== parsed?.shorter
		)
			return "уточни один срок бана, от минуты до 365 дней"
		const seconds = request.seconds
		const requestKey = key(scope, m.id)
		const fresh = () => now() - m.date * 1000 >= -15_000 && now() - m.date * 1000 <= 180_000
		if (
			!parent ||
			!selfId ||
			m.out ||
			m.media ||
			!original(m) ||
			!original(parent) ||
			!Number.isSafeInteger(m.id) ||
			!Number.isSafeInteger(parent.id) ||
			parent.id <= 0 ||
			parent.id >= m.id ||
			String(m.senderId) !== actor ||
			!(m.fromId instanceof Api.PeerUser) ||
			String(m.fromId.userId) !== actor ||
			String(m.chatId) !== scope.chatId ||
			String(parent.chatId) !== scope.chatId ||
			topic(m) !== scope.threadId ||
			topic(parent) !== scope.threadId ||
			localReplyId(m) !== parent.id ||
			!fresh()
		)
			return needTarget
		const ref = receipts.get(key(scope, parent.id))
		const own =
			parent.out === true &&
			String(parent.senderId) === selfId &&
			parent.fromId instanceof Api.PeerUser &&
			String(parent.fromId.userId) === selfId
		const target = own
			? ref && now() >= ref.at && now() - ref.at < 10 * 60_000
				? ref.user
				: undefined
			: !parent.out &&
					parent.fromId instanceof Api.PeerUser &&
					String(parent.fromId.userId) === String(parent.senderId)
				? String(parent.senderId)
				: undefined
		if (!own && !/бан|блокиров/iu.test(m.message)) return needTarget
		if (!target || !/^[1-9]\d*$/u.test(target)) return needTarget
		if (target === selfId || target === actor || !p.allowed(target))
			return "не могу менять ограничения этого участника"
		if (claimed.has(requestKey)) return
		claimed.add(requestKey)
		if (claimed.size > 192) claimed.delete(claimed.values().next().value!)
		try {
			const channel = await client.getEntity(scope.chatId)
			if (
				!(channel instanceof Api.Channel) ||
				!channel.megagroup ||
				channel.broadcast ||
				`-100${channel.id}` !== scope.chatId
			)
				return noBan
			const peer = await client.getInputEntity(target)
			if (!(peer instanceof Api.InputPeerUser) || String(peer.userId) !== target) return noBan
			const current = async () => {
				const { participant } = await client.invoke(
					new Api.channels.GetParticipant({ channel, participant: peer }),
				)
				if (
					!(participant instanceof Api.ChannelParticipantBanned) ||
					!(participant.peer instanceof Api.PeerUser) ||
					String(participant.peer.userId) !== target ||
					participant.bannedRights?.viewMessages !== true
				)
					return
				const end = participant.bannedRights.untilDate
				if (
					!Number.isSafeInteger(participant.date) ||
					!Number.isSafeInteger(end) ||
					(end !== 0 && end <= Math.floor(now() / 1000))
				)
					return
				return { end, by: String(participant.kickedBy), at: participant.date }
			}
			await p.rights()
			const before = await current()
			if (
				!before ||
				(own &&
					(before.by !== selfId ||
						!ref ||
						before.at * 1000 > ref.at + 15_000 ||
						before.at * 1000 < ref.at - 180_000))
			)
				return noBan
			const spec = buildBanRightsSpec(now(), seconds)
			if (before.end && Math.abs(before.end - spec.untilDate) < 30) return "такой срок уже стоит"
			if (request.shorter && before.end && before.end <= spec.untilDate)
				return "сейчас бан закончится раньше, продлевать не стала"
			if (!fresh() || !p.allowed(target)) return "условия изменились, срок не трогала"
			// Exactly one edit. If its result is unknown only a read is allowed.
			try {
				await client.invoke(
					new Api.channels.EditBanned({
						channel,
						participant: peer,
						bannedRights: new Api.ChatBannedRights({ ...spec.rights, untilDate: spec.untilDate }),
					}),
				)
			} catch {
				/* read back even after a timeout */
			}
			const after = await current().catch(() => undefined)
			if (!after || after.end !== spec.untilDate || after.by !== selfId) return unknown
			const recorded = await Promise.resolve()
				.then(() => p.record(target, seconds))
				.then(
					() => true,
					() => false,
				)
			const label = formatDurationLabelRu(seconds)
			return recorded
				? `изменила срок бана на ${label}`
				: `срок бана теперь ${label}, запись в журнал не удалась`
		} catch {
			return "не смогла проверить бан и права в телеграме, ничего не меняла"
		}
	}
	return { remember, change }
}

// An authorized DM can perform a ban and send its confirmation to the
// moderated group via MCP. Correlate only within that one live turn.
// Never derive an ID from a handle or transfer the request text to a room.
export function createBanNotice(remember: ReturnType<typeof createBanTerms>["remember"]) {
	const targets = new Map<string, Set<string>>()
	let closed = false
	return {
		banned(chatId: string, target: string) {
			if (closed || !/^(-100[1-9]\d*)$/u.test(chatId) || !/^[1-9]\d*$/u.test(target)) return
			const set = targets.get(chatId) ?? new Set<string>()
			set.add(target)
			targets.set(chatId, set)
		},
		sent(args: Record<string, unknown>, receipt: string) {
			if (closed) return
			const match =
				/^Message sent to (?:topic ([1-9]\d*) in )?(-100[1-9]\d*) \[#([1-9]\d*)\]$/u.exec(
					receipt.trim(),
				)
			if (
				!match ||
				args.chatId !== match[2] ||
				args.topicId !== (match[1] ? Number(match[1]) : undefined) ||
				Number(match[3]) > 2147483647 ||
				(match[1] && Number(match[1]) > 2147483647)
			)
				return
			const targetsHere = targets.get(match[2])
			if (targetsHere?.size !== 1) return
			remember(
				{ chatId: match[2], threadId: match[1] ? Number(match[1]) : undefined },
				Number(match[3]),
				[...targetsHere][0],
			)
			targets.delete(match[2])
		},
		close() {
			closed = true
			targets.clear()
		},
	}
}

export function isBanNotice(text: unknown) {
	return (
		typeof text === "string" &&
		text.length <= 160 &&
		!/(?:^|\s)(?:не|нет|если|вроде|почему|уже|или|будет|бы|могла|ещ[её]|наверное|кажется)(?=[\s,.!]|$)|[?？\r\n«»"<>]/iu.test(
			text,
		) &&
		/^(?:@?[\p{L}\d_.-]+[ ,]+){0,2}(?:забанен[ао]?|заблокирован[ао]?|забанила|заблокировала|выдала бан)(?: (?:навсегда|на \d+ *(?:[дчм]|дней|часов|минут)))?[.! ]*$/iu.test(
			text.trim(),
		)
	)
}
