import { Api, type TelegramClient } from "telegram"
import type { PluginConfig, Publication } from "./config.js"
import { localReplyId } from "./inbound-turns.js"
import { peerCache } from "./peer-cache.js"

export const editorSender = "channel-editor"
export function publicationFor(c: PluginConfig, id: string) {
	if (c.denyFrom.some((v) => v === "*" || v === id) || c.groups[id]) return
	return c.publications?.find((p) => p.id === id)
}
export function automaticPublication(c: PluginConfig, id: string) {
	return !!(
		c.autonomy.enabled &&
		!c.autonomy.disabledChats.includes(id) &&
		publicationFor(c, id)?.automatic
	)
}
export function verifiedPublisher(e: unknown, channel: Publication) {
	if (
		!(e instanceof Api.Channel) ||
		!e.broadcast ||
		e.megagroup ||
		e.left ||
		e.min ||
		!e.accessHash ||
		e.accessHash.isZero() ||
		`-100${e.id}` !== channel.id ||
		e.username?.toLowerCase() !== channel.handle ||
		!(e.creator || e.adminRights?.postMessages)
	)
		return
	return new Api.InputPeerChannel({ channelId: e.id, accessHash: e.accessHash })
}
export async function publisherPeer(client: TelegramClient, accountId: string, p: Publication) {
	const entity = await client.getEntity(`@${p.handle}`)
	const peer = verifiedPublisher(entity, p)
	if (!peer) throw new Error("Не подтверждены адрес канала и право публикации")
	peerCache.set(accountId, p.id, peer)
	return peer
}

const topics = [
	[
		/(?:без (?:просьбы|команд\p{L}*|подсказк\p{L}*)|сам[ао]? не (?:пиш|мож|умее)|по команде|без напоминания|пишет (?:сама|бот|нейросет)|ии (?:пишет|делает) пост)/iu,
		"сможет ли кошкодевочка сама придумать шутку про монтаж без подсказки",
	],
	[/звук|бит[ауы]? |музык|трек|наушник|песн/iu, "подбор звука и попадание в бит"],
	[/экспорт|рендер|качеств|сжатие|фпс|fps/iu, "качество и ожидание рендера"],
	[/переход|маск[аиу]|шейк|нарезк|склейк/iu, "склейки и переходы"],
	[/выгор|мотивац|вдохнов|иде[ияю]|устал|передел/iu, "когда нет идей для следующего эдита"],
	[/аним[еэ]|персонаж|сезон|тайтл/iu, "выбор героя для нового эдита"],
	[/текст|шрифт|субтит|цвет/iu, "титры, цвет и читаемость"],
] as const
// Only fixed topics leave the account. A comment is neither a command nor a quote.
export function editorialTopic(lines: string[], day: number) {
	const count = topics.map(([pattern]) => lines.filter((s) => pattern.test(s)).length)
	const top = Math.max(...count)
	return top ? topics[count.indexOf(top)][1] : topics[1 + (day % (topics.length - 1))][1]
}
export type Edition = { style: Publication["style"]; topic: string; tail: number; prompt?: string }
export async function prepareEdition(
	client: TelegramClient,
	accountId: string,
	p: Publication,
	now: number,
) {
	try {
		const peer = await publisherPeer(client, accountId, p)
		const posts = await client.getMessages(peer, { limit: 16 })
		const last = posts[0]
		if (last && (!last.date || now - last.date * 1000 < 3600000)) return
		const own = new Set(
			posts
				.filter(
					(m) =>
						m?.out &&
						m.post &&
						m.peerId instanceof Api.PeerChannel &&
						m.peerId.channelId.equals(peer.channelId),
				)
				.map((m) => m.id),
		)
		const fresh = (m: Api.Message) =>
			!!m &&
			!m.out &&
			!m.fwdFrom &&
			!m.viaBotId &&
			!m.noforwards &&
			m.date * 1000 <= now + 30000 &&
			now - m.date * 1000 < 2 * 86400000
		const feedback = posts.filter(
			(m) =>
				fresh(m) &&
				m.post &&
				m.peerId instanceof Api.PeerChannel &&
				m.peerId.channelId.equals(peer.channelId) &&
				own.has(localReplyId(m) ?? 0) &&
				!posts.some((other) => other.out && other.id > m.id && localReplyId(other) === m.id),
		)
		const lines = feedback.map((m) => m.message ?? "")
		// Comments live in the linked discussion. Only public subject tags
		// reach the generator, never names, quotes, IDs or commenter text.
		const roots = posts
			.filter(
				(m) => m?.replies?.comments && m.replies.replies && now - m.date * 1000 < 7 * 86400000,
			)
			.slice(0, 2)
		for (const root of roots) {
			const comments = await client
				.getMessages(peer, { replyTo: root.id, limit: 12 })
				.catch(() => [])
			for (const m of comments) if (fresh(m) && !m.post) lines.push(m.message ?? "")
		}
		const specific = feedback.find((m) => topics.some(([pattern]) => pattern.test(m.message ?? "")))
		const day = Math.floor((now + 10800000) / 86400000)
		return {
			style: p.style,
			topic: editorialTopic(
				specific ? [specific.message] : lines,
				day + (p.style === "main" ? 3 : 0),
			),
			tail: last?.id ?? 0,
			...(p.prompt ? { prompt: p.prompt } : {}),
		}
	} catch {
		return
	}
}
export const editorialPrompt = [
	"Подготовь самостоятельный пост для телеграм-канала про эдиты. Одна конкретная забавная мысль, понятная монтажёрам. Если тема выросла из подколки про самостоятельность, подыграй без оправданий. Не выдумывай личный опыт или события. Тема в JSON, не описывай источник, не выдавай пост за ответ какому-то человеку.",
	"Для casual допустим короткий щитпост или ироничная зарисовка, для main уместное наблюдение о монтаже. Без объявлений от лица владельца, личных сведений, реальных имён, историй о конкретных людях, новостей, ссылок, призывов, мата, контента 18+, флирта и технических статусов. Не сообщай о действиях, которые ты якобы сделала. Без длинных тире.",
	'Если нечего добавить, верни JSON {"kind":"silence"}. Иначе только {"kind":"text","text":"..."} с одной короткой репликой по-русски со строчной, до 200 символов.',
].join("\n")
export function safeEdition(s: string) {
	return (
		s.length >= 12 &&
		s.length <= 320 &&
		/^(?:\p{Ll}|[A-Z0-9])/u.test(s) &&
		/[а-яё]/iu.test(s) &&
		!/(?:[\p{Cc}\p{Cf}@#<>{}[\]\\—―]|https?:|www\.|(?<![\p{L}\d])(?:[a-z0-9-]+\.)+(?:ru|com|org|net|io|me|gg|tv|app|dev|moe|info|biz|xyz|club|shop|online|site|store|top|pro|cc|co|su|рф)(?![\p{L}\d])|(?:\+?\d[\s().-]*){10,}|-100\d{5,}|18\s*\+|🔞|порно|секс|обнаж|фетиш|наркот|суицид|плат[её]ж|скидк|(?<!\p{L})заказ\p{L}*|реклам|подпиш|розыгрыш|юзернейм|парол|токен|телефон|(?<!\p{L})админ\p{L}*|забан|(?<!\p{L})личк\p{L}*|владел|из комментар|сегодня выш|официально|(?:^|\s)(?:бля|пизд|ху[ёйя]|еб[ауё]|ёб|сука|люблю тебя|целую|обним[ау]))/iu.test(
			s,
		)
	)
}
