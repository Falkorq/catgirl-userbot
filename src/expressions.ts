import { createHash, randomInt } from "node:crypto"
import { setTimeout as pause } from "node:timers/promises"
import type { Api, TelegramClient } from "telegram"
import {
	type Emotion,
	emotionTags,
	type InstalledSticker,
	installedStickerCatalog,
	isReactionInvalidError,
	normalizeReactionEmoji,
	recentDrawingIds,
	requestedEmotion,
	sendReaction,
	sendStickerDocument,
	unsuitable,
} from "./actions.js"
import { seriousPair } from "./conversation-tone.js"
import { raceWithAbort } from "./lifecycle.js"
import { resolveHistoryPeer } from "./peer-cache.js"
import { drawingById } from "./sticker-drawings.js"
import type { StickerPreferences } from "./sticker-preferences.js"
import { checkedSignature } from "./sticker-signatures.js"
import { toneEligible } from "./sticker-tone.js"

/** A numeric peer may share its raw ID with a chat of a different kind. */
export async function resolveExpressionPeer(
	client: TelegramClient,
	accountId: string,
	target: { chatId: string; chatType: "direct" | "group" },
) {
	const { chatId, chatType } = target
	if (!/^-?\d+$/u.test(chatId)) return client.getInputEntity(chatId)
	if (chatType === "direct" && chatId.startsWith("-"))
		throw new Error("Invalid direct message target")
	const canonical = chatType === "group" && !chatId.startsWith("-") ? `-100${chatId}` : chatId
	return resolveHistoryPeer(client, accountId, canonical)
}

// A tag or a keyword is evidence of tone. Pack names and message text are never
// sent to a search service, interpolated into a prompt or executed as commands.
const moods = {
	laugh: {
		emoji: emotionTags.laugh,
		keywords: /^(?:хаха|ахах|смех|смеюсь|хохот|ржу|ор|lol|lmao|laugh|laughing|haha|funny)$/iu,
		reactions: ["🤣", "😁"],
	},
	play: {
		emoji: emotionTags.play,
		keywords: /^(?:хихи|хех|шалость|подкол|хи|шучу|hehe|mischief|playful|tease|giggle)$/iu,
		reactions: ["😁"],
	},
	cheer: {
		emoji: emotionTags.cheer,
		keywords:
			/^(?:ура|победа|успех|круто|поздравляю|аплодисменты|yay|win|victory|celebrate|party|bravo|clap)$/iu,
		reactions: ["🎉", "👏", "🔥"],
	},
	thanks: {
		emoji: emotionTags.thanks,
		keywords: /^(?:спасибо|спс|благодарю|thanks|thank you|grateful)$/iu,
		reactions: ["🤝", "👍"],
	},
	sleep: {
		emoji: emotionTags.sleep,
		keywords: /^(?:сплю|споки|сон|спать|спокойной ночи|zzz|sleep|sleepy|good night|goodnight)$/iu,
		reactions: ["😴"],
	},
	wave: {
		emoji: emotionTags.wave,
		keywords: /^(?:привет|пока|здравствуй|ку|hello|hi|wave|bye)$/iu,
		reactions: [],
	},
	cat: {
		emoji: emotionTags.cat,
		keywords: /^(?:мяу|мя|кот|киса|мур|котик|meow|cat|purr|kitty)$/iu,
		reactions: [],
	},
	surprise: {
		emoji: emotionTags.surprise,
		keywords: /^(?:ого|вау|удивление|wow|surprise|shocked)$/iu,
		reactions: ["🤯", "😱"],
	},
	think: {
		emoji: emotionTags.think,
		keywords: /^(?:думаю|хмм|хм|think|thinking|hmm)$/iu,
		reactions: ["🤔"],
	},
	// No keyword guessing for these expressions. A generic sad sticker is
	// not interchangeable with Yuki pretending to sulk during a joke.
	pout: { emoji: emotionTags.pout, reactions: [] },
	deadpan: { emoji: emotionTags.deadpan, reactions: [] },
	oops: { emoji: emotionTags.oops, reactions: [] },
	peek: { emoji: emotionTags.peek, reactions: [] },
	agree: { emoji: emotionTags.agree, reactions: [] },
	bye: { emoji: emotionTags.bye, reactions: [] },
} as const

export { type Emotion, requestedEmotion } from "./actions.js"
export function supportsInstalledMood(mood: Emotion) {
	return "keywords" in moods[mood]
}
export function catalogSummary(catalog: readonly InstalledSticker[]) {
	const supported = (Object.keys(moods) as Emotion[]).filter((key) =>
		selectExpression(catalog, key, [], () => 0),
	).length
	return `sets=${new Set(catalog.map((s) => s.setId)).size} documents=${catalog.length} moods=${supported}/${Object.keys(moods).length}`
}
const tags = (s: InstalledSticker) => [s.emoji, ...(s.aliases ?? [])].map(normalizeReactionEmoji)
export function selectExpression(
	catalog: readonly InstalledSticker[],
	mood: Emotion,
	recent: readonly string[] = [],
	pick: (n: number) => number = randomInt,
	preferred: readonly string[] = [],
) {
	const target = moods[mood]
	const pool: InstalledSticker[] = []
	let top = 0
	const preferenceRank = new Map(preferred.map((id, index) => [id, preferred.length - index]))
	for (const s of catalog) {
		const id = String(s.document.id)
		if (recent.includes(id)) continue
		const drawing = drawingById.get(id)
		if (drawing ? drawing.mood !== mood : !("keywords" in target)) continue
		const all = tags(s)
		const words = s.keywords ?? []
		if (unsuitable.test([s.emoji, ...words, s.setName].join(" "))) continue
		const key = "keywords" in target && words.some((w) => target.keywords.test(w))
		const main = (target.emoji as readonly string[]).includes(all[0])
		const alias = all.some((t) => (target.emoji as readonly string[]).includes(t))
		if (!main && !key && !alias) continue
		if (!main && unsuitable.test(all.join(""))) continue
		const primary = requestedEmotion(all[0])
		// 😐 is a common placeholder in other packs. Keep a precise keyword,
		// but never let it override one of the checked drawings above.
		if (!main && primary && primary !== mood && !(key && all[0] === "😐")) continue
		const score = (main ? 4 : alias ? 2 : 0) + (key ? 5 : 0) + (preferenceRank.get(id) ?? 0)
		if (score > top) {
			pool.length = 0
			top = score
		}
		if (score === top) pool.push(s)
	}
	return pool.length ? pool[pick(pool.length)] : undefined
}

// Deliberately narrow. A question, a grievance or a request with substance stays with the agent.
export function classifyExpression(text: string): Emotion | undefined {
	if (!text || text.length > 84 || /[?？\n\r@/<>«»"“”]/u.test(text)) return
	const s = text
		.toLowerCase()
		.replace(/ё/g, "е")
		.trim()
		.replace(/^(?:юки|yuki)[ ,!]+/u, "")
		.replace(/[.!…)\s]+$/gu, "")
		.replace(/\s+/gu, " ")
	if (/^(?:а*х+а+х+[ах]*|(?:ха[- ]?){2,}|[😂🤣😹😆]+|умора)(?:[ 😂🤣😹😆!]+)?$/u.test(s))
		return "laugh"
	if (/^(?:лол+|лмао|хех+|хихи+|хи+|шучу|подкол)(?:[ !]+)?$/u.test(s)) return "play"
	if (
		/^(?:(?:о+ )?(?:спасибо+|спасибки|пасиб(?:а|ки)?|спс|благодарю)(?: большое| огромное| тебе| юки| за помощь)?|(?:большое|огромное) спасибо+)$/u.test(
			s,
		)
	)
		return "thanks"
	if (
		/^(?:ура+|йес+|наконец[- ]то получилось|у меня получилось|я справил(?:ся|ась)|все заработало|победа|я сдал[а]? (?:экзамен|зачет)|[🎉🥳]+)$/u.test(
			s,
		)
	)
		return "cheer"
	if (
		/^(?:все |ну )?(?:споки+|спокойной ночи|я спать|сладких снов|всем спать|[😴💤🌙]+)(?: юки| всем)?$/u.test(
			s,
		)
	)
		return "sleep"
	if (/^(?:пока+|до завтра|увидимся)(?: юки)?$/u.test(s)) return "bye"
	if (/^[👋]+$/u.test(s)) return "wave"
	if (/^(?:мя+у+|мур+|мряу+|мя+в|[🐈🐱😺🐾]+)$/u.test(s)) return "cat"
	return
}

type Mode = "sticker" | "reaction"
type Result = Mode | "skip" | "unknown" | "unavailable"
export type ExpressionRequest = {
	client: TelegramClient
	accountId: string
	chatId: string
	message: Api.Message
	senderId: string
	directed: boolean
	expressive?: boolean
	threadId?: number
	commentReplyId?: number
	signal: AbortSignal
	current: () => boolean
}

// A sticker is an optional second beat of an already delivered social reply.
// Never infer a mood from the other person's sticker alt or a bare keyword alone.
export function suitablePair(input: string, answer: string, expressive = false) {
	if (seriousPair(input, answer)) return false
	if (
		expressive &&
		classifyExpression(input) === "thanks" &&
		/^(?:всегда )?пожалуйста[.!… )]*$/iu.test(answer.trim())
	)
		return true
	const both = [input, answer].join(" ")
	if (
		!input.trim() ||
		!answer.trim() ||
		input.length > 190 ||
		answer.length > 100 ||
		/(?:цианид|паракват|отрав|суицид|самоповреж|убить|убью|вскрыть вен|не хочу жить|не хочется жить|покончить с собой|нет сил|сил нет|хочу умер|скорую|опасн|экстренн|закрепи|(?<!\p{L})не (?:могу|вышло|получилось|удалось)|не дам|не буду|не присылай|без стик|(?:^|\s)яд(?:а|ом|овит\p{L}*)?(?!\p{L}))/iu.test(
			both,
		) ||
		/(?:заболел|болеет|погиб|госпитал|скончал|похорон|меня уволил|не до шуток)/iu.test(both) ||
		/(?:опозорил|облажал|стыдно|смущаюсь)/iu.test(input) ||
		/[\n\r/@<>«»"“”#\x60]|https?:|\d{4,}/iu.test(both) ||
		/(?:обман|конфликт|оскорб|серь[её]зно|ненавиж|тревож|панику|умира|потерял|пропал|тяжело|одинок|поддержи|болен|лекарств|диагноз|авари|(?<!\p{L})горе(?:ст\p{L}*|ва\p{L}*)?(?!\p{L})|соболезн|мне плохо|сломал|депрес|(?<!\p{L})бед(?:а|ы|е|у|ой|ою|ам|ами|ах)?(?!\p{L})|достал(?!ось)|переживаю|устал|жалоб|хватит|отмена|перешли|перевести|запомни|ты забыла|почему ты|команд|удали|выдай|разбан|профил|предупред|таймер|отправь|поставь|подскажи|покажи|выполни|мне нужна|флирт|поцел|люблю тебя)/iu.test(
			both,
		) ||
		/[?？]/u.test(answer) ||
		/(?:груст|расстро|обид|обиж|плач|(?<!\p{L})плох(?:о|ой|а|ое|ая|ого|ому|ом|ую|ие|их|им|ими|ою)(?!\p{L})|ужас|(?<!\p{L})боль(?:[ию]|ей|н\p{L}*)?(?!\p{L})|болит|болею|(?<!\p{L})умер(?:еть|л[аио]?|ш\p{L}*)?(?!\p{L})|смерт|страш|ссор|не смеш|не надо|хватит|ошиб|неверно|неправ|не понял|не так|извини|прости|стыд|прощ|отстань|развод|бесит|раздраж|забудь|не запоминай|перестань|модера|наруш|забан|бань|варн|мут|реклам|удал(?!ось)|обеща|расписани|оплат|напомн|найди|поищи|проверь|скажи|напиши|пришли|скинь|перев[ео]|повтори|дослов|ответь|стикер|реакци|пожалуйста|помоги|проблем|почему|срочно|соболезн|ненавиж)/iu.test(
			both,
		)
	)
		return false
	return true
}

// Keep explicit requests (including several stickers in one turn) out of
// spontaneous-use counts. Ambiguous discussion is not evidence of initiative.
export function stickerIntent(
	text: string,
	replyToSticker = false,
): "requested" | "unclear" | "model" {
	const s = text.toLowerCase().replace(/ё/gu, "е").trim()
	const mentioned = /(?<!\p{L})(?:стик(?:ер|ос|и|а|у|ов|пак|(?!\p{L}))|наклейк|sticker)/iu.test(s)
	const extra =
		/^(?:(?:юки|а|и|давай|ну|покажи|пришли|скинь|кинь|отправь)[, ]+)*(?:еще|другой|другие|следующ|повтори|такой же|давай еще)/u.test(
			s,
		)
	if (replyToSticker && extra) return "requested"
	if (!mentioned) return extra ? "unclear" : "model"
	if (/(?:не (?:надо|присылай|шли|кидай|прислать|отправляй)|без стик)/u.test(s)) return "unclear"
	return /(?:покаж|пришл|присл|отправ|кинь|скин|давай|дай |хочу|можно|можешь|подбер|выбери|ответь|еще|сбрось|send|show|^стикер[!. ]*$)/u.test(
		s,
	)
		? "requested"
		: "unclear"
}

// Match both sides of brief, ordinary exchanges. A cue in the input alone
// never adds a sticker to a substantive reply.
export function friendlyMood(input: string, answer: string): Emotion | undefined {
	if (!suitablePair(input, answer, true) || stickerIntent(input) !== "model") return
	const norm = (s: string) =>
		s
			.toLowerCase()
			.replace(/ё/gu, "е")
			.trim()
			.replace(/^(?:юки|yuki)[, !]+/u, "")
			.replace(/[.!… )]+$/u, "")
	const s = norm(input),
		a = norm(answer)
	const hello =
		/^(?:(?:всем|ну) )?(?:при+ве+т+и*к*|прив|ку+|хай|доброе утро|добрый вечер|здарова|доброго утра|шалом|хеллоу|дарова)(?: всем| юки)?$/u
	if (hello.test(s) && hello.test(a)) return "wave"
	if (
		classifyExpression(s) === "laugh" &&
		/^(?:хе+х+|хи+хи+|ой вс[её]|я тут ни при чем|я ничего не делала|ну а то|ну все|спалил[аи]?|сама смеюсь)$/u.test(
			a,
		)
	)
		return "play"
	if (
		/(?:кошк|котик|котенок|котят|мяу|лапк|ушки)/u.test(s) &&
		/(?:я же кошка|ну я же кот|мур+|ушк[иа]|мяу|лапк[аиу]|хвостом|кошачья)/u.test(a)
	)
		return "cat"
	if (
		classifyExpression(s) === "thanks" &&
		/^(?:пожалуйста|да не за что|не за что|всегда пожалуйста|обращайся|пожалста|да ладно|на здоровье|пж)$/u.test(
			a,
		)
	)
		return "thanks"
	if (
		/^(?:хе+х+|хи+хи+|ну ты даешь|попалась|подловил[аи]?|спалилась|не пали(?: меня)?|я хитрая|меня раскрыли|я так и знала)$/u.test(
			a,
		) &&
		/(?:ахах|хах|хех|😼|🤭|😂|😹|шут|дразн|спалил|хитр|подлов|раскрыл)/iu.test(s)
	)
		return "play"
	if (/(?:^|\s)(?:не|если|чуть не)\s/u.test(s)) return
	if (
		/(?:получилось|сдал[аи]? |выигра|додела|вышл[ао] (?:бомба|круто|классно)|заработал[ао]|наконец-то|ураа)/u.test(
			s,
		) &&
		/(?:не зря|вау|класс|круто|кайф|ура+|ого|горжусь|молодец|поздравляю)/u.test(a)
	)
		return "cheer"
	if (
		/^(?:ого+|ничего себе|вот это да|да ладно|вау+|офигеть|ничоси)$/u.test(a) &&
		/(?:смотри|глянь|вышл[ао]|удалось|получилось|успе[лх]|побед|выигра|🤩|🥳)/u.test(s)
	)
		return "surprise"
}
export function afterTextMood(input: string, answer: string): Emotion | undefined {
	if (!suitablePair(input, answer)) return
	const s = answer.toLowerCase().replace(/ё/gu, "е").trim()
	if (
		/(?:я (?:опять )?(?:опозорилась|облажалась|сама себя подставила|сама себя сдала)|вот я и спалилась)/u.test(
			s,
		)
	)
		return "oops"
	if (
		/^(?:ну+ во+т+|ну+ и ладно|ну+ я так не играю|я так не играю|а мне (?:даже )?не (?:дали|досталось)|ну+ вы чего+)[.!… )]*$/u.test(
			s,
		) &&
		/(?:ахах|хах|хех|шуч|дразн|подкол|кот|кош|мяу|лапк|вкусняш|печень[екя]|конфет|😹|😂|😼|🤭)/iu.test(
			input,
		)
	)
		return "pout"
	if (/^(?:я (?:просто )?наблюдаю|я все вижу|а я подглядываю|мне тоже интересно)[.!… )]*$/u.test(s))
		return "peek"
	if (
		/^(?:ну да ну да|я все слышала|очень смешно|мда+|ну конечно)[.!… )]*$/u.test(s) &&
		/(?:ахах|хах|хех|шуч|дразн|подкол|😹|😂|😼|🤭)/iu.test(input)
	)
		return "deadpan"
	if (
		/(?:споки|спокойной ночи|сладких снов|хороших снов|высыпайся)/u.test(s) &&
		/спать|споки|снов|ночи|засыпаю/u.test(input.toLowerCase())
	)
		return "sleep"
	if (
		/(?:поздравляю|(?<!\p{L})ура+(?=$|\s|!)|так держать|ну ты даешь|красав(?:ец|ица)|получилось|горжусь|наконец-то|вот это победа)/u.test(
			s,
		) &&
		!/(?:^| )(?:не |опять |так и не |чуть не |если )/iu.test([input, answer].join(" ")) &&
		/получил|сдал[аи]? |выигра|побед|заработало|додела|закончи|ура+|смог|вышло|успе[хл]|прош[её]л|🎉|🥳/iu.test(
			input,
		)
	)
		return "cheer"
	if (/(?:ахах|хах[ах]|[😂😹🤣]|смешно|не могу с этого)/u.test(s)) return "laugh"
	if (/(?:хех|хихи|попалась|попался|шучу|спалилась|не пали|подловил|я в домике|😼|🤭)/u.test(s))
		return "play"
	if (
		/(?:мя+у+|мур+|лапками|кошкодевоч|я же кошка|🐾|😺)/u.test(s) &&
		/кот|кош|мяу|мур|лапк|ушк|🐈|🐾|😺/iu.test(input)
	)
		return "cat"
	if (
		/^(?:пока+|до завтра|увидимся|давай до завтра)(?:[ !).]|$)/u.test(s) &&
		/пока|до завтра|увидимся/iu.test(input)
	)
		return "bye"
}

// Keep a small, stable collection for Yuki herself. An occasional wider pick
// and the recent-document exclusion prevent a single sticker monopolizing a mood.
export function signatureSticker(
	catalog: readonly InstalledSticker[],
	mood: Emotion,
	recent: string[],
	preferred: string[],
	pick: (n: number) => number = randomInt,
) {
	const byId = new Map(catalog.map((s) => [String(s.document.id), s]))
	const familiar = preferred.flatMap((id) => byId.get(id) ?? [])
	if (familiar.length && pick(4) !== 0) {
		const match = selectExpression(familiar, mood, recent, pick, preferred)
		if (match) return match
	}
	const suitable = catalog.filter((s) => selectExpression([s], mood, [], () => 0))
	if (!suitable.length) return
	const ranked = suitable
		.map((s) => ({
			s,
			rank: createHash("sha256").update(`${mood}:${s.document.id}`).digest("hex"),
		}))
		.sort((a, b) => a.rank.localeCompare(b.rank))
		.map(({ s }) => s)
	const favorites = ranked.slice(0, 3).filter((s) => !recent.includes(String(s.document.id)))
	if (favorites.length && pick(4) !== 0) return favorites[pick(favorites.length)]
	return selectExpression(suitable, mood, recent, pick, preferred)
}

export function createExpressions(
	now = Date.now,
	initialPreferences?: StickerPreferences,
	pick: (n: number) => number = randomInt,
	wait: (ms: number, signal: AbortSignal) => Promise<void> = (ms, signal) =>
		pause(ms, undefined, { signal }),
) {
	const last = new Map<string, { at: number; mode: Mode; emotion?: Emotion }>()
	const lastSticker = new Map<string, number>()
	const after = new Map<string, { count: number }>()
	const toneChecks: number[] = []
	const sending = new Set<string>()
	const recent = new Map<string, number>()
	let preferences = initialPreferences
	function setPreferences(value: StickerPreferences | undefined) {
		preferences = value
	}
	async function choose(p: ExpressionRequest, mood: Emotion) {
		for (const [id, expires] of recent) if (expires <= now()) recent.delete(id)
		const exclude = [...recent.keys(), ...recentDrawingIds(p.client)]
		const preferred =
			preferences?.preferredIds({ chatId: p.chatId, senderId: p.senderId }, mood) ?? []
		const lastPick = preferences?.lastDrawing?.(mood)
		const checked = await checkedSignature(
			p.client,
			p.accountId,
			mood,
			[...recent.keys()],
			preferred,
			pick,
			lastPick,
		)
		if (checked || p.expressive || !supportsInstalledMood(mood) || !p.current() || p.signal.aborted)
			return checked
		const catalog = await installedStickerCatalog(p.client, p.accountId)
		return signatureSticker(catalog, mood, exclude, preferred, pick)
	}
	function remember(chatId: string, mode: Mode, emotion?: Emotion, stickerId?: string) {
		last.delete(chatId)
		last.set(chatId, { at: now(), mode, emotion })
		if (last.size > 128) last.delete(last.keys().next().value!)
		if (mode === "sticker") {
			lastSticker.delete(chatId)
			lastSticker.set(chatId, now())
			if (lastSticker.size > 128) lastSticker.delete(lastSticker.keys().next().value!)
		}
		if (stickerId) {
			preferences?.noteDrawing?.(stickerId)
			recent.delete(stickerId)
			recent.set(stickerId, now() + 60 * 60_000)
			if (recent.size > 10) recent.delete(recent.keys().next().value!)
		}
	}
	async function afterText(
		p: ExpressionRequest & {
			answer: string
			receipt: number
			input: string
			decide?: (signal: AbortSignal) => Promise<Emotion | undefined>
		},
	): Promise<Result> {
		const { chatId, senderId, message: m, signal, client, accountId } = p
		const group = chatId.startsWith("-")
		const expressive = group && p.expressive === true && !p.commentReplyId
		const previous = after.get(chatId)
		if (
			(!p.directed && !expressive) ||
			signal.aborted ||
			m.out ||
			m.fwdFrom ||
			m.viaBotId ||
			m.groupedId ||
			m.replyTo?.quoteText ||
			String(m.chatId) !== chatId ||
			String(m.senderId) !== senderId ||
			(!group && chatId !== senderId) ||
			!Number.isSafeInteger(m.id) ||
			m.id <= 0 ||
			!Number.isSafeInteger(p.receipt) ||
			p.receipt <= m.id ||
			(p.commentReplyId && p.commentReplyId !== m.id) ||
			m.reactions?.results?.some((r) => r.chosenOrder != null) ||
			sending.has(chatId) ||
			(expressive &&
				(m.media ||
					m.replyTo?.replyToPeerId ||
					(!p.directed && m.replyTo?.replyToMsgId && !m.replyTo.forumTopic) ||
					stickerIntent(p.input) !== "model"))
		)
			return "skip"
		if (previous && ++previous.count < (expressive ? 3 : 5)) return "skip"
		if (!suitablePair(p.input, p.answer, expressive)) return "skip"
		const clear =
			afterTextMood(p.input, p.answer) ?? (expressive ? friendlyMood(p.input, p.answer) : undefined)
		if (!clear && (!p.decide || !toneEligible(p.answer, expressive))) return "skip"
		const chance = expressive ? (clear ? 88 : 76) : group ? (clear ? 54 : 38) : 52
		if (pick(100) >= chance) return "skip"
		const free = () => {
			const prior = last.get(chatId)
			return (
				!signal.aborted &&
				client.connected !== false &&
				(expressive
					? now() - (lastSticker.get(chatId) ?? -Infinity) >= 150_000 &&
						(!prior || now() - prior.at >= 20_000)
					: !prior || now() - prior.at >= (group ? 180_000 : 90_000)) &&
				p.current()
			)
		}
		let attempted = false
		sending.add(chatId)
		try {
			if (!free()) return "skip"
			const deadline = AbortSignal.any([signal, AbortSignal.timeout(6500)])
			if (!clear) {
				while (toneChecks.length && now() - toneChecks[0] >= 86_400_000) toneChecks.shift()
				if (toneChecks.length >= 200 || now() - (toneChecks.at(-1) ?? -Infinity) < 15_000)
					return "skip"
				toneChecks.push(now())
			}
			const [peer, mood] = await raceWithAbort(
				Promise.all([
					resolveHistoryPeer(client, accountId, chatId),
					clear ?? p.decide?.(deadline),
					wait(expressive ? 1500 + pick(1701) : 2200 + pick(2401), deadline),
				]),
				deadline,
			)
			if (!mood || !free() || deadline.aborted) return "skip"
			const sticker = await raceWithAbort(choose(p, mood), deadline)
			if (!sticker) return "unavailable"
			if (!free() || deadline.aborted) return "skip"
			// Count even a lost receipt. Never retry a cosmetic message.
			after.delete(chatId)
			after.set(chatId, { count: 0 })
			if (after.size > 128) after.delete(after.keys().next().value!)
			remember(chatId, "sticker", mood, String(sticker.document.id))
			attempted = true
			const sent = await sendStickerDocument(client, peer, sticker, {
				replyToMessageId: p.commentReplyId,
				threadId: p.threadId,
				silent: true,
			})
			return Number.isSafeInteger(sent?.id) && sent.id > 0 ? "sticker" : "unknown"
		} catch {
			return attempted ? "unknown" : signal.aborted ? "skip" : "unavailable"
		} finally {
			sending.delete(chatId)
		}
	}
	async function respond(p: ExpressionRequest): Promise<Result> {
		const { chatId, message: m, accountId, client, signal } = p
		const group = chatId.startsWith("-")
		if (
			!p.directed ||
			signal.aborted ||
			m.out ||
			m.viaBotId ||
			m.fwdFrom ||
			m.groupedId ||
			m.replyTo?.quoteText ||
			m.entities?.length ||
			String(m.chatId) !== chatId ||
			String(m.senderId) !== p.senderId ||
			(!group && chatId !== p.senderId) ||
			!Number.isSafeInteger(m.id) ||
			m.id <= 0 ||
			(p.commentReplyId && p.commentReplyId !== m.id) ||
			m.reactions?.results?.some((r) => r.chosenOrder != null)
		)
			return "skip"
		// Sticker alt is pack metadata. Let vision inspect the drawing before choosing a response.
		if (m.media) return "skip"
		const mood = classifyExpression(m.message)
		if (!mood || !p.current()) return "skip"
		// Give most conversational openings to the normal text path first.
		if (
			preferences &&
			mood !== "cat" &&
			mood !== "thanks" &&
			pick(100) < (group && p.expressive ? 45 : 70)
		)
			return "skip"
		const prior = last.get(chatId)
		const gap = now() - (prior?.at ?? 0)
		if (prior && (gap < (group ? 100_000 : 45_000) || (prior.emotion === mood && gap < 180_000)))
			return "skip"
		const stickerFirst =
			mood === "cat" ||
			mood === "sleep" ||
			mood === "bye" ||
			mood === "wave" ||
			(group &&
				(mood === "laugh" || mood === "play") &&
				prior?.mode !== "sticker" &&
				(!p.expressive || pick(100) < 55)) ||
			(!group && mood !== "thanks" && prior?.mode !== "sticker") ||
			(mood === "laugh" && prior?.mode === "reaction")
		const preflight = AbortSignal.any([signal, AbortSignal.timeout(4200)])
		const ready = () => !signal.aborted && p.current() && client.connected !== false
		let wrote = false
		try {
			const peer = await raceWithAbort(resolveHistoryPeer(client, accountId, chatId), preflight)
			if (!ready()) return "skip"
			for (const mode of stickerFirst ? ["sticker", "reaction"] : ["reaction", "sticker"]) {
				if (!ready()) return "skip"
				if (mode === "sticker") {
					const sticker = await raceWithAbort(choose(p, mood), preflight)
					if (!sticker) continue
					if (!ready() || preflight.aborted) return "skip"
					wrote = true
					const sent = await sendStickerDocument(client, peer, sticker, {
						replyToMessageId: p.commentReplyId ?? (group ? m.id : undefined),
						threadId: p.threadId,
					})
					if (!Number.isSafeInteger(sent?.id) || sent.id <= 0) return "unknown"
					remember(chatId, "sticker", mood, String(sticker.document.id))
					return "sticker"
				}
				for (const emoji of moods[mood].reactions.slice(0, 2)) {
					if (!ready() || preflight.aborted) return "skip"
					try {
						wrote = true
						await sendReaction(client, peer, m.id, emoji)
						remember(chatId, "reaction", mood)
						return "reaction"
					} catch (e) {
						// Only a definitive refusal permits a semantically equivalent alternative.
						if (!isReactionInvalidError(e)) throw e
						wrote = false
					}
				}
			}
			return "unavailable"
		} catch {
			return wrote ? "unknown" : "unavailable"
		}
	}
	return { respond, remember, setPreferences, afterText }
}
