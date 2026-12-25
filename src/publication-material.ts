import { Api, type TelegramClient } from "telegram"
import type { Publication } from "./config.js"
import type { GroupSource } from "./group-operations.js"
import { localReplyId } from "./inbound-turns.js"
import { resolveHistoryPeer } from "./peer-cache.js"
import { copyEntity } from "./post-format.js"
import { formatTelegramText } from "./telegram-format.js"

type Part = { id: number; text: string; links: string }
function linkTargets(entities: Api.TypeMessageEntity[] | undefined) {
	return JSON.stringify(
		(entities ?? []).flatMap((e) =>
			e instanceof Api.MessageEntityTextUrl ? [[e.offset, e.length, e.url]] : [],
		),
	)
}
export type Material = { parts: Part[]; source: string; author: string; topic?: number }
type Stored = { at: number; parts: Part[]; request: number }
type Scope = Pick<GroupSource, "accountId" | "senderId" | "chatId" | "threadId">
const key = (p: Scope) => JSON.stringify([p.accountId, p.chatId, p.threadId ?? 0, p.senderId])
const publish =
	/(?:^|[\s,!?])(?:запост(?:и|ить|ишь)|опублику(?:й|ешь)|опубликовать|вылож(?:и|ишь|ить)|закинь|отправь|постни)(?=$|[\s,.:!?])/iu
const pointer =
	/(?:^|[\s,])(?:это(?:т (?:текст|пост|вариант|черновик))?|его|е[её]|так и|как есть|без изменений|дословно|тот же (?:текст|пост)|текст выше|пост выше|то же самое|вот так|эт[ау] (?:запись|версию))(?=$|[\s,.!?])/iu
const composeNew =
	/(?:перепиш|передел|сократи|добавь (?!селфи|фото)|поменяй|исправь|своими словами|придумай|сочини|на основе|ответ (?:на|для)|в ответ|ответь|реплаем|расскажи про|что[- ]?(?:то|нибудь)|про (?:это|него|не[её]))/iu
const failed =
	/^(?:не получилось|не смогла|телеграм не подтвердил|не публиковала|запостила в |опубликовала в |готово,? (?:запостила|опубликовала)|в основной @|обновила пост)/iu
const dangerous =
	/(?:^|\n)\s*\/\w|\0|(?:api[_-]?key|sessionString|apiHash|access[_-]?token)\s*[:=]/iu
const leadIn =
	/^(?:вот|это|держи|лови|как вариант|вариант|черновик|набросала|накидала|собрала|подготовила|готовый|примерно так|примерно|так|ну вот)(?=\s|:|$)[^\n!?]{0,70}:\s*$/iu
const questionFraming =
	/^(?:(?:юки|yuki|ну|а|ладно)[,!\s]+)?(?:как тебе(?:\s+(?:такое|это|идея|вариант|пост|текст|черновик|набросок|заход|начало))?|как (?:идея|вариант)|как-то так|что (?:думаешь|скажешь)(?:\s+(?:об этом|по этому поводу|насч[её]т этого))?|как думаешь(?:\s+(?:об этом|по этому поводу))?|(?<![\p{L}])норм(?:ально)?|пойд[её]т|зайд[её]т|оцени(?: это)?|понял[аи]?|понятно|в какой (?:канал|тгк)(?:\s+(?:лучше|постить|постим|публиковать|публикуем|отправлять|отправляем|выкладывать))?|какой (?:канал|тгк)|куда (?:это )?(?:постить|постим|публиковать|публикуем|отправлять|отправляем|выкладывать|выкладываем|закинуть|закидывать|закидываем)|(?:в|на) (?:основной|главный|м[еэ]йн|щитпост|шитпост|тестовый)(?:\s+(?:канал|тгк))?(?:\s+или\s+(?:в|на)?\s*(?:основной|главный|м[еэ]йн|щитпост|шитпост|тестовый)(?:\s+(?:канал|тгк))?)?|(?:публиковать|публикуем|постить|постим|отправлять|отправляем|выкладывать|выкладываем|закидывать|закидываем))[?!.)»"'\s]*$/iu
const signoff =
	/^(?:как[- ]?то так|надеюсь[, ]+(?:зайд[её]т|понравится|пригодится)|как тебе(?:\s+такое)?|оцени|что думаешь|норм|нормально|пойд[её]т|зайд[её]т|держи|вот)[!.,)…\s]*$/iu
const offer =
	/^(?:могу (?:ещ[её]|переписать|сократить|изменить|добавить|подправить)|если (?:нужно|надо|что)[^.\n]{0,80}(?:скажи|напиши|могу|перепишу|сокращу|поправлю)|скажи,? если что|дай знать)[^\n]{0,140}$/iu
const clarifying =
	/^(?:(?:юки|yuki)[,!\s]+)?(?:в какой (?:канал|тгк)|куда (?:постить|публиковать|отправлять|закинуть)|в основной или в (?:щит|шит)пост|в основной|в (?:щит|шит)пост)[?!.\s]*$/iu
// Framing bubbles from the chat turn (lead-ins, feedback questions, offers to
// rewrite) are not post content. Only the leading/trailing bubbles are trimmed;
// a question inside a real multi-bubble draft stays.
export function isFramingBubble(text: string) {
	const trimmed = text.trim()
	if (!trimmed) return true
	if (
		leadIn.test(trimmed) ||
		signoff.test(trimmed) ||
		offer.test(trimmed) ||
		clarifying.test(trimmed)
	)
		return true
	return trimmed.length <= 160 && questionFraming.test(trimmed)
}
function trimFraming(parts: Part[]) {
	let start = 0
	let end = parts.length
	while (start < end && isFramingBubble(parts[start]!.text)) start++
	while (end > start && isFramingBubble(parts[end - 1]!.text)) end--
	return parts.slice(start, end)
}
const currentTopic = (m: Api.Message) =>
	m.replyTo?.forumTopic ? (m.replyTo.replyToTopId ?? m.replyTo.replyToMsgId) : undefined
const eligible = (m: Api.Message, room: string, author: string, topic?: number) =>
	!!m &&
	String(m.chatId) === room &&
	currentTopic(m) === topic &&
	(m.out === true || String(m.senderId) === author) &&
	!m.fwdFrom &&
	!m.viaBotId &&
	!m.noforwards &&
	!m.post &&
	!m.groupedId &&
	(!m.media || m.media instanceof Api.MessageMediaWebPage) &&
	!!m.message?.trim() &&
	!failed.test(m.message) &&
	!dangerous.test(m.message)
const namedChannel = (text: string, channels: Publication[]) =>
	channels.some((c) => text.toLowerCase().includes(`@${c.handle}`)) ||
	/(?:тгк|канал|в основной|в мейн|щитпост|шитпост)/iu.test(text)
export function refersToChannelReply(s: string) {
	if (
		/(?:пост[ыаов]*|коммент(?:арии|ы)?|ответы)[^.!?\n]{0,40}(?:прочитай|глянь|проверь|посмотри)|(?:посмотри|прочитай|глянь|проверь)[^.!?\n]{0,40}(?:ответы|комменты|реплаи)/iu.test(
			s,
		)
	)
		return true
	return /(?:тебе|там|тебя|канал\p{L}*|(?<!\p{L})пост\p{L}*)[^.\n]{0,62}(?:ответил|ответят|ответы|написал|упомянул|коммент)|(?:ответь|ответ (?:на|для)|ответил|реплаем|коммент|упомянул|прочитай|глянь|проверь|что там)[^.\n]{0,65}(?:тебе|тебя|там|канал|пост|тгк|@|коммент)|(?:ответ (?:на|для)|ответь|реплаем|в ответ|в коммент)/iu.test(
		s,
	)
}
export function createMaterials(now = Date.now) {
	const saved = new Map<string, Stored>()
	const errors = new Map<string, { at: number; id: number; note: string }>()
	function prune() {
		for (const collection of [saved, errors]) {
			for (const [k, v] of collection)
				if (now() < v.at || now() - v.at >= 600000) collection.delete(k)
			while (collection.size > 96) collection.delete(collection.keys().next().value!)
		}
	}
	function remember(p: GroupSource, receipt: number, bubble: string) {
		const k = key(p)
		if (!Number.isSafeInteger(receipt) || receipt <= p.message.id || !bubble.trim()) return
		prune()
		if (failed.test(bubble)) {
			saved.delete(k)
			const note = /подготовить пост/iu.test(bubble)
				? "черновик не получился, до отправки я даже не дошла"
				: /подтвердил публикацию/iu.test(bubble)
					? "я отправила запрос, но подтверждения нет. лучше сначала посмотреть сам канал"
					: /аватарк/iu.test(bubble)
						? "не удалось получить фото профиля, поэтому пост с фото не отправляла"
						: /право публикации/iu.test(bubble)
							? "не смогла сверить канал и права, отправку не запускала"
							: undefined
			if (note) errors.set(k, { at: now(), id: receipt, note })
			else errors.delete(k)
			return
		}
		errors.delete(k)
		const previous = saved.get(k)
		if (
			!/(?:пост|черновик|для (?:тгк|канала)|текст для публикации|подготовь|напиши текст)/iu.test(
				p.text,
			) ||
			refersToChannelReply(p.text)
		) {
			saved.delete(k)
			return
		}
		const { text, entities } = formatTelegramText(bubble)
		const links = linkTargets(entities)
		if (!text.trim() || dangerous.test(text)) {
			saved.delete(k)
			return
		}
		if (previous?.request === p.message.id) {
			if (previous.parts.length >= 20 || receipt <= previous.parts.at(-1)!.id) {
				saved.delete(k)
				return
			}
			previous.parts.push({ id: receipt, text, links })
		} else saved.set(k, { at: now(), parts: [{ id: receipt, text, links }], request: p.message.id })
	}
	function why(p: GroupSource) {
		prune()
		const e = errors.get(key(p))
		if (
			!e ||
			!/^(?:(?:юки|а|ну)[,\s]+)*(?:почему|а что случилось|почему не (?:получилось|вышло)|из-за чего|что не так|в ч[её]м (?:дело|причина|проблема))[?!. ]*$/iu.test(
				p.text.trim(),
			)
		)
			return
		const reply = localReplyId(p.message)
		if (reply)
			return reply === e.id &&
				p.parent?.id === reply &&
				p.parent.out &&
				String(p.parent.chatId) === p.chatId
				? e.note
				: undefined
		if (!p.message.replyTo && now() - e.at < 60000) return e.note
	}
	function select(p: GroupSource, channels: Publication[]) {
		prune()
		const raw = p.text.trim()
		const reply = localReplyId(p.message)
		const prior = saved.get(key(p))
		if (
			/(?:^|[\s,])(?:не (?:публикуй|запости|нужно|надо|выкладывай|отправляй)|если|например|шучу|завтра|через \d+|позже|отмена|пока не|только черновик)(?=[\s,!?.]|$)/iu.test(
				raw,
			) ||
			!publish.test(raw) ||
			/(?:^|[\s,])(?:сказал[аи]?|написал[аи]?|просил[аи]?|спросил[аи]?|цитирую|хотел[аи]? бы|допустим|почему|зачем|когда|можно ли|вдруг)(?!\p{L})|[«»“”"\x60]|^(?:>|\/)/iu.test(
				raw,
			) ||
			!namedChannel(raw, channels) ||
			/(?:t|telegram)\.me\/(?:c\/\d+|\w+)\/\d+/iu.test(raw) ||
			/:\s+\S|\n\s*\S/u.test(raw) ||
			composeNew.test(raw) ||
			refersToChannelReply(raw)
		)
			return
		const justDestination =
			/(?:запости|выложи|опубликуй|отправь|постни|закинь)\s+(?:в|на)\s+(?:канал\s+)?(?:@\w+|основной(?: канал)?|мейн|щитпост|шитпост|канал|тгк)[.! ]*$/iu.test(
				raw,
			)
		if (
			!pointer.test(raw) &&
			!(justDestination && (prior || reply)) &&
			!(reply && prior?.parts.some((item) => item.id === reply))
		)
			return
		if (
			!/^(?:(?:юки|yuki|ну|давай|пожалуйста|пж|а|и|вот|это)[, !]+)*(?:запости|опубликуй|выложи|отправь|постни|закинь)(?=\s|[,!]|$)/iu.test(
				raw,
			) &&
			!reply &&
			!prior
		)
			return
		const parent = p.parent
		let parts: Part[] | undefined
		if (reply) {
			if (
				!parent ||
				reply !== parent.id ||
				reply >= p.message.id ||
				!eligible(parent, p.chatId, p.senderId, p.threadId)
			)
				return "missing"
			const item = prior?.parts.find((row) => row.id === reply)
			if (item && (item.text !== parent.message || item.links !== linkTargets(parent.entities)))
				return "changed"
			if (item) {
				// The draft is the contiguous trimmed range of this turn; chat framing
				// bubbles around it are never published, and a framing-only reply has no draft.
				parts = trimFraming(prior!.parts)
				if (!parts.length) return "nodraft"
			} else {
				if (isFramingBubble(parent.message ?? "")) return "nodraft"
				parts = [{ id: reply, text: parent.message, links: linkTargets(parent.entities) }]
			}
		} else if (!p.message.replyTo && prior && prior.parts.every((row) => row.id < p.message.id)) {
			parts = trimFraming(prior.parts)
			if (!parts.length) return "nodraft"
		}
		if (!parts?.length) return "missing"
		return {
			parts: parts.map((row) => ({ ...row })),
			source: p.chatId,
			author: p.senderId,
			topic: p.threadId,
		}
	}
	return {
		remember,
		why,
		select,
		forget: (p: Scope) => {
			saved.delete(key(p))
			errors.delete(key(p))
		},
	}
}
export type MaterialFailure =
	"deleted" | "changed" | "entities" | "too-long" | "markup" | "unavailable"
export type MaterialCheck =
	{ ok: true; entities: Api.TypeMessageEntity[] } | { ok: false; reason: MaterialFailure }
export function materialLength(m: Material) {
	return (
		m.parts.reduce((sum, part) => sum + part.text.length, 0) + 2 * Math.max(0, m.parts.length - 1)
	)
}
export async function materialCurrent(
	client: TelegramClient,
	accountId: string,
	m: Material,
): Promise<MaterialCheck> {
	if (materialLength(m) > 4096) return { ok: false, reason: "too-long" }
	let rows: Api.Message[]
	try {
		const peer = await resolveHistoryPeer(client, accountId, m.source)
		rows = await client.getMessages(peer, { ids: m.parts.map((r) => r.id) })
	} catch {
		return { ok: false, reason: "unavailable" }
	}
	if (rows.length !== m.parts.length) return { ok: false, reason: "deleted" }
	const entities: Api.TypeMessageEntity[] = []
	let offset = 0
	for (const part of m.parts) {
		const row = rows.find((item) => item?.id === part.id)
		if (!row) return { ok: false, reason: "deleted" }
		if (row.message !== part.text || linkTargets(row.entities) !== part.links)
			return { ok: false, reason: "changed" }
		if (!eligible(row, m.source, m.author, m.topic)) return { ok: false, reason: "changed" }
		for (const e of row.entities ?? []) {
			if (e.offset < 0 || e.length < 1 || e.offset + e.length > part.text.length)
				return { ok: false, reason: "markup" }
			const copy = copyEntity(e, offset + e.offset, e.length)
			if (copy) {
				entities.push(copy)
				if (entities.length > 100) return { ok: false, reason: "entities" }
			} else if (e instanceof Api.MessageEntityTextUrl) return { ok: false, reason: "markup" }
		}
		offset += part.text.length + 2
	}
	return { ok: true, entities }
}
