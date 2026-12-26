import { Api, type TelegramClient } from "telegram"
import type { createCommentThreadDetector } from "./comment-thread.js"
import type { LinkedReply } from "./link-receipt.js"
import { resolveHistoryPeer } from "./peer-cache.js"
import {
	type PersonalChannelExtra,
	type PersonalChannelSource,
	readPersonalChannel,
} from "./personal-channel.js"

const complaint =
	/(?:почему|зачем|чего|почему ты|ты|опять).{0,55}(?:не (?:удаля|бан|убира|чист|проверя)|пропустил|пропуска|игнорир)|(?:проверь|посмотри|глянь).{0,55}(?:реклам|спам|профил|коммент)/iu
const room =
	/(?:в (?:мо[её]м |нашем |моей |нашей )?(?:чате|группе|коммент)|у меня в чат|под постом)/iu
const problem = /(?:реклам|спам|шлюхобот|18\s*\+|🔞|профил)/iu
const linkOnly =
	/^(?:(?:вот|тут|здесь|смотри|вот же)[\s,]+)?(?:https?:\/\/)?(?:t\.me|telegram\.me)\/c\/\d+\/\d+(?:\?single)?[.!]?$/iu
const excluded =
	/(?:ответь|напиши|прокомментируй|отправь|перешли|переведи|забань|удали(?!я)|не проверяй|не надо|цитирую|забудь|не запоминай)/iu

// Remember a request for a link, never its contents. A bare URL on an unrelated
// turn does not delegate a profile lookup or a Telegram action.
export function createProfileReports(now = Date.now) {
	const pending = new Map<string, { until: number; done: boolean }>()
	return (actor: string, text: string, trusted: boolean, ref?: LinkedReply) => {
		const previous = pending.get(actor)
		pending.delete(actor)
		if (!trusted || text.length > 420 || excluded.test(text)) return
		const active = previous && previous.until > now()
		if (active && previous.done && /^ну[?!.… ]*$/iu.test(text)) return "quiet"
		const request = complaint.test(text) && problem.test(text)
		if (ref && !ref.topicId && (request || (active && !previous.done && linkOnly.test(text)))) {
			pending.set(actor, { until: now() + 75_000, done: true })
			return "inspect"
		}
		if (request && room.test(text) && !/(?:https?:|t\.me\/|telegram\.me\/)/iu.test(text)) {
			pending.set(actor, { until: now() + 180_000, done: false })
			return "ask"
		}
	}
}

const unavailable = "коммент по этой ссылке недоступен, проверить автора не получилось"
const unknown = "не получилось проверить профиль автора этого коммента"
export async function inspectReportedComment(input: {
	client: TelegramClient
	accountId: string
	ref: LinkedReply
	channelId?: string
	inDiscussion: ReturnType<typeof createCommentThreadDetector>
	allowed: (author?: string) => boolean
	avatar: NonNullable<PersonalChannelExtra["avatar"]>
	spamJudge?: NonNullable<PersonalChannelExtra["spamJudge"]>
	timeoutMs?: number
}) {
	const { client, accountId, ref, inDiscussion, channelId } = input
	let live = true
	const allowed = (author?: string) => live && input.allowed(author)
	const run = async () => {
		if (ref.topicId || !allowed()) return unavailable
		const peer = await resolveHistoryPeer(client, accountId, ref.chatId)
		if (!(peer instanceof Api.InputPeerChannel) || !allowed()) return unavailable
		const read = async (id: number) => (await client.getMessages(peer, { ids: [id] }))[0]
		const m = await read(ref.replyTo)
		if (
			!(m instanceof Api.Message) ||
			m.id !== ref.replyTo ||
			!(m.peerId instanceof Api.PeerChannel) ||
			`-100${m.peerId.channelId}` !== ref.chatId ||
			m.out ||
			m.fwdFrom ||
			m.viaBotId ||
			m.post ||
			!(m.fromId instanceof Api.PeerUser) ||
			(m.senderId && String(m.senderId) !== String(m.fromId.userId))
		)
			return unavailable
		const author = String(m.fromId.userId)
		if (
			!allowed(author) ||
			!(await inDiscussion({
				message: m,
				chatId: ref.chatId,
				channelId,
				fetch: async (id) => (allowed(author) ? read(id) : undefined),
			})) ||
			!allowed(author)
		)
			return unavailable
		let source: PersonalChannelSource | undefined
		const spamJudge = input.spamJudge
		const verdict = await readPersonalChannel(client, accountId, author, {
			comment: { chatId: ref.chatId, message: m },
			bio: true,
			avatar: async (user) => (allowed(author) ? input.avatar(user) : "unknown"),
			spamJudge: spamJudge
				? async (facts) => (allowed(author) ? spamJudge(facts) : false)
				: undefined,
			onSource: (value) => {
				source = value
			},
		})
		if (!allowed(author) || verdict === "unknown") return unknown
		if (verdict === "clear") return "сейчас в профиле автора отметки 18+ не вижу"
		if (source === "spam")
			return "сейчас профиль и комментарий автора похожи на спам-бота, по ссылке только проверила"
		if (source === "bio") return "сейчас вижу 18+ в описании, по ссылке только проверила"
		if (source === "avatar") return "сейчас вижу 18+ на аватарке, по ссылке только проверила"
		return "сейчас вижу 18+ или спам-бота в привязанном канале, по ссылке только проверила"
	}
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		return await Promise.race([
			run(),
			new Promise<string>((resolve) => {
				timer = setTimeout(() => resolve(unknown), input.timeoutMs ?? 8000)
			}),
		])
	} catch (error) {
		return error instanceof Error && /MESSAGE_ID_INVALID|MESSAGE_EMPTY/u.test(error.message)
			? unavailable
			: unknown
	} finally {
		live = false
		clearTimeout(timer)
	}
}
