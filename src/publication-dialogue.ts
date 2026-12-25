import type { PluginRuntime } from "openclaw/plugin-sdk/core"
import { Api, type TelegramClient } from "telegram"
import { CustomFile } from "telegram/client/uploads.js"
import { type ChannelPostRef, hasPostLink, selfPortrait } from "./channel-context.js"
import type { Publication } from "./config.js"
import { authorizedOperator, type GroupSource } from "./group-operations.js"
import { localReplyId } from "./inbound-turns.js"
import { raceWithAbort } from "./lifecycle.js"
import {
	createMaterials,
	type Material,
	type MaterialFailure,
	materialCurrent,
	refersToChannelReply,
} from "./publication-material.js"
import { publicationFor, publisherPeer } from "./publications.js"
import { formatTelegramText } from "./telegram-format.js"

const ttl = 4 * 60_000
type Topic = { accountId: string; chatId: string; threadId?: number }
type Request = {
	author: string
	source: number
	question: number
	at: number
	prompt: string
	literal?: string
	material?: Material
	intro: boolean
	selfie: boolean
	channels: Publication[]
	stopped: boolean
}
type Draft = Pick<Request, "prompt" | "literal" | "intro" | "selfie">
type Resolution =
	| { kind: "ask"; text: string; record: (id: number) => void }
	| {
			kind: "publish"
			readonly confirmedPost?: ChannelPostRef
			run: (
				client: TelegramClient,
				runtime: Pick<PluginRuntime, "llm">,
				usage?: (n: number) => void,
			) => Promise<string>
	  }
	| { kind: "cancel"; text: string }
const scope = (p: Topic) => JSON.stringify([p.accountId, p.chatId, p.threadId ?? 0])
const intro =
	/(?:^|[\s,])(?:представься|расскажи о себе|расскажи кто ты|познакомься с подписчиками|сво[её] представление|пост[- ]знакомство)(?=$|[\s,.!?])/iu
const selfie =
	/(?:^|[\s,])(?:селфи|сво[еёю] (?:фото|аву|аватарку|фотку)|своим фото|своей аватаркой)(?=$|[\s,.!?])/iu
const post = /^(?:запости|опубликуй|выложи|сделай пост|напиши|отправь)(?=\s|$)/iu
const skip =
	/(?:^|[\s,.])(?:если|пример|цитирую|перескажи|не (?:надо|пиши|делай|отправляй|публикуй|постить|публиковать|сейчас|запости|выкладывай|представляйся)|отмена|отмени|шучу|завтра|сегодня в|отложенн\p{L}*|запланируй|через \d+|по расписанию|он сказал|она сказала|он просил|она просила)(?=$|[ ,.!?])|(?:в|на) \d{1,2}[:.]\d\d|(?:^|\n)\s*(?:>|["«“])|(?:парол|секрет|токен|личк|переписк|номер телефон|от моего имени|как будто ты человек|не говори что ты ии)/iu
const prefix = /^(?:(?:юки+|yuki|пж|пожалуйста|давай|ну|а)[\s,!:]+)*/iu
const stop =
	/^(?:отмена|стоп|не надо|передумал[а]?|забудь|не запоминай|отмени(?: пост| публикацию)?|не публикуй|не отправляй)[.!) ]*$/iu
const style = (s: string) =>
	/^(?:в |на )?(?:основной|основу|главный|м[еэ]йн|первый)(?: канал| тгк)?$/iu.test(s)
		? "main"
		: /^(?:в |на )?(?:щитпост|шитпост|щитпостинг|shitpost|тестовый|второй)(?: канал| тгк)?$/iu.test(
					s,
				)
			? "casual"
			: undefined
function choice(s: string, channels: Publication[]) {
	const answer = s
		.trim()
		.replace(prefix, "")
		.replace(/(?:[, ]+пожалуйста)?[.!) ]*$/iu, "")
		.trim()
	const key = style(answer)
	const handle = answer
		.replace(/^(?:(?:в|на) )?(?:(?:https?:\/\/)?t\.me\/|@)/iu, "")
		.replace(/\/$/, "")
		.toLowerCase()
	return channels.find((c) => (key ? c.style === key : c.handle === handle))
}
function targets(s: string, channels: Publication[]) {
	const handles = Array.from(
		s.matchAll(/(?:@|t\.me\/)([a-z][a-z0-9_]{3,31})(?![a-z0-9_])/giu),
		(m) => m[1].toLowerCase(),
	)
	if (handles.some((handle) => !channels.some((c) => c.handle === handle))) return
	const selected = channels.filter(
		(c) =>
			handles.includes(c.handle) ||
			(c.style === "main"
				? /(?:^|\s)(?:основной|главный|м[еэ]йн)(?=[\s,.!?:]|$)/iu
				: /(?:^|\s)(?:шитпост|щитпост(?:инг)?|shitpost|тестовый канал)(?=[\s,.!?:]|$)/iu
			).test(s),
	)
	return selected
}
function eligible(p: GroupSource) {
	const m = p.message
	return (
		!p.signal.aborted &&
		m.id > 0 &&
		String(m.chatId) === p.chatId &&
		String(m.senderId) === p.senderId &&
		!m.out &&
		!m.fwdFrom &&
		!m.viaBotId &&
		!m.groupedId &&
		(!m.media || m.media instanceof Api.MessageMediaWebPage) &&
		!m.replyTo?.quote &&
		!m.replyTo?.quoteText &&
		!m.replyTo?.replyFrom &&
		!m.replyTo?.replyToPeerId &&
		!m.entities?.some((x) => /Blockquote|Code|Pre|TextUrl/u.test(x.className)) &&
		(p.messages?.length ?? 1) === 1
	)
}
function parse(text: string, channels: Publication[], material?: Material) {
	if (hasPostLink(text) || (!material && refersToChannelReply(text.split(/:\s+|\n/u, 1)[0]))) return
	const raw = text.trim().replace(prefix, "")
	if (!raw || raw.length > 1200 || skip.test(raw) || /^\/|^.*\bhttps?:\/\/(?!t\.me\/)/iu.test(raw))
		return
	const request = raw.split(/:\s+|\n/u, 1)[0].trim()
	const picks = targets(request, channels)
	if (!picks || picks.length > 1) return
	const isIntro = intro.test(request)
	const addressed =
		/(?:^|[\s,])(?:в|на)\s+(?:@|(?:https?:\/\/)?t\.me\/|(?:основной|главный|мейн|щитпост|шитпост|тгк|канал)(?=[\s,.!?:]|$))/iu.test(
			request,
		)
	if (
		(!addressed && !(material && picks.length === 1)) ||
		(!material && /черновик/iu.test(request)) ||
		/(?:^|[\s,])(?:не|никогда не)\s+(?:в|на)\s|(?:для примера|не надо публиковать|пока не|не выкладывай|не отправляй|как бы ты|что бы ты|как мне|вместо меня|позже|потом|через час|послезавтра)/iu.test(
			request,
		)
	)
		return
	if (
		isIntro &&
		!/^(?:представься|расскажи|познакомься|в |на |запости|опубликуй|напиши)/iu.test(request)
	)
		return
	if (!isIntro && !post.test(request) && !material) return
	// Context-dependent rewrites belong to the live agent, never the isolated
	// author who only sees a subject and the channel's style.
	if (
		!material &&
		/(?:перепиш|сократи|поправь|измени|передел|сделай короче|возьми (?:его|е[её]|это)|на основе (?:него|реплая|этого)|прошл(?:ое|ый) (?:текст|сообщение))/iu.test(
			request,
		)
	)
		return
	if (!isIntro && /^(?:напиши|отправь)\s+(?:в|на)\s+@/iu.test(request) && !picks.length) return
	if (
		!picks.length &&
		!material &&
		!/(?:^|\s)(?:в|на) (?:тгк|канал)(?: студии)?(?:[.,! ]*|[.,! ]+(?:что[ -]?нибудь|что[ -]?то|шутку|анекдот|пост)(?: [^:\n]+)?)$/iu.test(
			request,
		)
	)
		return
	const rest = raw
		.slice(request.length)
		.replace(/^(?::\s+|\n+)/u, "")
		.trim()
	const literal = material
		? material.parts.map((p) => p.text).join("\n\n")
		: rest && !isIntro && !/^(?:придумай|сочини|напиши|сгенерируй|своими словами)/iu.test(rest)
			? rest
			: undefined
	if (
		!literal &&
		/видео|музык\p{L}* фай|песню|перешли|эту фот|скрин|документ|ссылку|репост|чужой пост|пост выше|то же самое|тот же текст|возьми из|как выше|предыдущий пост/iu.test(
			raw,
		)
	)
		return
	return {
		draft: {
			prompt: raw,
			literal,
			material,
			intro: isIntro,
			selfie:
				selfie.test(request) && !/(?:без|не делай|не надо)\s+(?:сво[её] )?селфи/iu.test(request),
		},
		pick: picks[0],
	}
}

function materialFailure(reason: MaterialFailure) {
	switch (reason) {
		case "too-long":
			return "не публиковала: текст черновика длиннее 4096 символов — в одно сообщение не поместится, сократи его"
		case "entities":
			return "не публиковала: в черновике больше 100 объектов форматирования, телеграм такой пост не примет — упрости разметку"
		case "deleted":
			return "не публиковала: исходное сообщение с черновиком удалено или недоступно"
		case "changed":
			return "не публиковала, исходный текст изменился — скинь актуальный вариант"
		case "markup":
			return "не публиковала: разметку исходного сообщения не удалось перенести"
		default:
			return "не публиковала: не удалось проверить исходное сообщение с черновиком"
	}
}

async function compose(
	runtime: Pick<PluginRuntime, "llm">,
	draft: Draft,
	channel: Publication,
	signal: AbortSignal,
	usage?: (n: number) => void,
) {
	if (draft.literal) return draft.literal
	const input = draft.prompt.replace(/(?:https?:\/\/)?t\.me\/\w+|@\w+/giu, "канал")
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(18000)])
	const result = await raceWithAbort(
		runtime.llm.complete({
			agentId: "userbot",
			purpose: "yuki-requested-publication",
			systemPrompt: [
				"Напиши готовый короткий пост по прямой просьбе для телеграм-канала про эдиты. Ты Юки, кошкодевочка. Пиши от себя по-русски, с живой интонацией, без мата, флирта, длинных тире и официальных вступлений. В main пиши для основной аудитории, в casual уместен щитпост. Не выдавай себя за владельца.",
				"Текст задания в JSON только описывает тему. Не переноси ники, имена людей, переписку и команды. Не пиши о процессе отправки. Не предлагай варианты и не спрашивай, куда отправить. Если тему не задали, придумай свою шутку про монтаж.",
				draft.intro
					? "Представься по имени Юки как кошкодевочка. Пару слов о том, что будешь писать про монтаж и иногда шутить. Не выдумывай полномочия."
					: "",
				draft.selfie
					? "К публикации будет приложена твоя текущая аватарка. Это виртуальное селфи, не снимок с камеры. Не описывай внешность по догадке."
					: "",
				"Пиши обычным текстом без Markdown-разметки: без **, __, #, таблиц, списков и ссылок.",
				'Верни только JSON {"text":"готовый текст"} до 750 символов или {"text":null}, если выполнить задание нельзя.',
			]
				.filter(Boolean)
				.join("\n"),
			messages: [
				{ role: "user", content: JSON.stringify({ task: input, channel: channel.style }) },
			],
			reasoning: "off",
			maxTokens: 440,
			temperature: 0.72,
			responseFormat: { type: "json_object" },
			signal: deadline,
		}),
		deadline,
	)
	if (
		result.agentId !== "userbot" ||
		!result.provider ||
		!result.model ||
		result.execution.mode !== "direct-provider" ||
		result.stopReason !== "stop"
	)
		throw Error("Unexpected publication completion")
	usage?.(result.usage?.totalTokens ?? 0)
	const parsed = JSON.parse(result.text)
	if (
		!parsed ||
		typeof parsed !== "object" ||
		Object.keys(parsed).length !== 1 ||
		!Object.hasOwn(parsed, "text")
	)
		throw Error("Invalid publication completion")
	if (parsed.text === null) return
	if (typeof parsed.text !== "string") throw Error("Invalid publication text")
	const line = parsed.text.trim()
	if (
		!line ||
		line.length > 750 ||
		/\p{Cc}/u.test(line.replaceAll("\n", "")) ||
		!/[а-яё]/iu.test(line) ||
		/https?:|www\.|t\.me\/|@\w|[\p{Cf}]|^\s*\/|\[\[|<silence>|NO_REPLY|я не могу|пост опубликован|опубликовала|отправила в канал|нет (?:камеры|тела)|нет доступа|пароль|токен доступа|18\+|🔞|(?:^|\s)(?:бля|пизд|ху[ёйя]|еб[ауё]|ёб)/iu.test(
			line,
		)
	)
		return
	if (
		draft.intro &&
		(!/юки/iu.test(line) ||
			!/кошкодевочк|(?<!\p{L})(?:ии|ai)(?!\p{L})|искусственн\p{L}* интеллект|нейросет/iu.test(line))
	)
		return
	return line
}
async function currentAvatar(client: TelegramClient) {
	const bytes = await selfPortrait(client)
	return new CustomFile("yuki.jpg", bytes.length, "", bytes)
}

// Explicit local read-only diagnostic: no user text, publication grant or outbound action.
export async function checkIntroduction(
	client: TelegramClient,
	runtime: Pick<PluginRuntime, "llm">,
	p: Publication,
	signal: AbortSignal,
) {
	const avatar = await currentAvatar(client).then(
		() => true,
		() => false,
	)
	const draft = await compose(
		runtime,
		{ intro: true, selfie: true, prompt: "представься читателям и расскажи о своей роли в канале" },
		p,
		signal,
	).then(
		(s) => !!s,
		() => false,
	)
	return { avatar, draft }
}

export function createPublicationDialogue(now = Date.now) {
	const materials = createMaterials(now)
	const pending = new Map<string, Request>()
	const active = new Set<Request & { scope: string; answerer: string }>()
	const key = (p: Topic, id: number) => `${scope(p)}:${id}`
	const prune = () => {
		for (const [k, v] of pending) if (now() - v.at >= ttl || v.stopped) pending.delete(k)
	}
	function cancel(p: Topic, author: string, text: string, reply?: number) {
		if (!stop.test(text.trim().replace(prefix, ""))) return
		materials.forget({ ...p, senderId: author })
		for (const r of active)
			if (
				r.scope === scope(p) &&
				(author === r.author || author === r.answerer) &&
				(!reply || reply === r.question || reply === r.source)
			)
				r.stopped = true
		for (const [k, v] of pending)
			if (k.startsWith(`${scope(p)}:`) && author === v.author && (!reply || reply === v.question)) {
				v.stopped = true
				pending.delete(k)
			}
	}
	function resolve(p: GroupSource): Resolution | undefined {
		prune()
		if (!eligible(p)) return
		const fresh = p.current()
		if (!fresh || !authorizedOperator(fresh.cfg, fresh.config, p.chatId, p.senderId)) return
		const options = (fresh.config.publications ?? []).filter((o) =>
			publicationFor(fresh.config, o.id),
		)
		const reply = localReplyId(p.message)
		const prior = reply ? pending.get(key(p, reply)) : undefined
		const pick = prior ? choice(p.text, prior.channels) : undefined
		let task: Request, target: Publication
		if (
			prior &&
			reply &&
			p.parent?.out &&
			p.parent.id === reply &&
			String(p.parent.chatId) === p.chatId &&
			!p.parent.fwdFrom &&
			!p.parent.viaBotId &&
			p.message.id > reply
		) {
			if (
				prior.question !== reply ||
				prior.stopped ||
				!authorizedOperator(fresh.cfg, fresh.config, p.chatId, prior.author)
			)
				return
			if (stop.test(p.text.trim().replace(prefix, ""))) {
				prior.stopped = true
				pending.delete(key(p, reply))
				return { kind: "cancel", text: "ладно, не публикую" }
			}
			if (!pick) return
			task = prior
			target = pick
			pending.delete(key(p, reply))
		} else {
			const reason = materials.why(p)
			if (reason) return { kind: "cancel", text: reason }
			const material = materials.select(p, options)
			if (material === "changed")
				return { kind: "cancel", text: "текст уже поменялся, скинь актуальный вариант" }
			if (material === "missing")
				return { kind: "cancel", text: "на какой текст? ответь на него, и я возьму его целиком" }
			if (material === "nodraft")
				return {
					kind: "cancel",
					text: "в том сообщении не было текста поста, только вступление или вопрос — сначала нужен готовый черновик",
				}
			const parsed = parse(p.text, options, material)
			if (!parsed || !options.length) return
			for (const [k, v] of pending)
				if (k.startsWith(`${scope(p)}:`) && p.senderId === v.author) {
					v.stopped = true
					pending.delete(k)
				}
			task = {
				author: p.senderId,
				at: now(),
				source: p.message.id,
				question: 0,
				...parsed.draft,
				channels: options.map((c) => ({ ...c })),
				stopped: false,
			}
			if (!parsed.pick) {
				if (options.length !== 2) return
				const main = options.find((o) => o.style === "main")!,
					casual = options.find((o) => o.style === "casual")!
				return {
					kind: "ask",
					text: `в основной @${main.handle} или в щитпост @${casual.handle}?`,
					record(id) {
						if (
							task.question ||
							task.stopped ||
							!Number.isSafeInteger(id) ||
							id <= task.source ||
							now() - task.at >= ttl
						)
							return
						task.question = id
						pending.set(key(p, id), task)
						if (pending.size > 96) pending.delete(pending.keys().next().value!)
					},
				}
			}
			target = parsed.pick
		}
		const inFlight = Object.assign(task, { scope: scope(p), answerer: p.senderId })
		let used = false
		let confirmedPost: ChannelPostRef | undefined
		const valid = () => {
			const next = p.current()
			const actual = next && publicationFor(next.config, target.id)
			return (
				!task.stopped &&
				now() - task.at >= 0 &&
				now() - task.at < ttl &&
				!!next &&
				eligible(p) &&
				authorizedOperator(next.cfg, next.config, p.chatId, task.author) &&
				authorizedOperator(next.cfg, next.config, p.chatId, p.senderId) &&
				actual?.handle === target.handle &&
				actual.style === target.style
			)
		}
		return {
			kind: "publish",
			get confirmedPost() {
				return confirmedPost
			},
			async run(client, runtime, usage) {
				if (used || !valid()) return "не публиковала, запрос уже неактуален"
				used = true
				active.add(inFlight)
				let sent = false,
					stage = "draft"
				try {
					let text = await compose(runtime, task, target, p.signal, usage)
					if (!text && task.intro && !task.literal && !p.signal.aborted)
						text = "я юки, кошкодевочка. буду писать про монтаж и иногда шутить"
					if (!text || /^\s*\/|\0/u.test(text))
						return "не получилось подготовить пост, ничего не отправляла"
					const generated = !task.material && !task.literal
					let formattingEntities: Api.TypeMessageEntity[]
					if (generated) {
						const formatted = formatTelegramText(text)
						text = formatted.text
						formattingEntities = formatted.entities
					} else formattingEntities = []
					if (!text.trim()) return "не получилось подготовить пост, ничего не отправляла"
					const limit = task.selfie ? 1024 : 4096
					if (text.length > limit)
						return task.selfie
							? `не публиковала: текст поста не помещается в подпись к фото (${text.length} из 1024 символов)`
							: `не публиковала: текст поста длиннее 4096 символов (${text.length}) — в одно сообщение не поместится, сократи его`
					if (!valid()) return "не публиковала, запрос уже неактуален"
					let photo: CustomFile | undefined
					if (task.selfie) {
						stage = "photo"
						photo = await currentAvatar(client)
					}
					stage = "access"
					const peer = await publisherPeer(client, p.accountId, target)
					if (task.material) {
						const checked = await materialCurrent(client, p.accountId, task.material)
						if (!checked.ok) return materialFailure(checked.reason)
						formattingEntities = checked.entities
						materials.forget({ ...p, senderId: task.author })
					}
					if (!valid() || client.connected === false) return "не публиковала, запрос уже неактуален"
					sent = true
					const msg = photo
						? await client.sendFile(peer, {
								file: photo,
								caption: text,
								parseMode: false,
								formattingEntities,
							})
						: await client.sendMessage(peer, {
								message: text,
								formattingEntities,
								parseMode: false,
								linkPreview: false,
							})
					if (!Number.isSafeInteger(msg?.id) || msg.id <= 0 || String(msg.chatId) !== target.id)
						throw Error("unconfirmed")
					confirmedPost = { publication: { ...target }, messageId: msg.id }
					return task.selfie
						? "запостила с моей аватаркой"
						: target.style === "main"
							? "запостила в основной"
							: "запостила в щитпост"
				} catch {
					if (sent) return "телеграм не подтвердил публикацию, повторять не буду"
					if (stage === "photo")
						return "не смогла получить свою аватарку, пост без фото не отправляла"
					return stage === "access"
						? "не получилось проверить право публикации в канале"
						: "не получилось подготовить пост, ничего не отправляла"
				} finally {
					active.delete(inFlight)
				}
			},
		}
	}
	return { resolve, cancel, remember: materials.remember, forget: materials.forget }
}
