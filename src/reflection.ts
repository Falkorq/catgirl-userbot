import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { isQuestion } from "./questions.js"
import { type SocialScope, socialMemoryCommand } from "./social-memory.js"

// Nothing from the conversation is interpolated into a prompt or a search.
// Even the adjacent subjects Yuki can choose to explore are a closed vocabulary.
const topics = {
	"сюжетные игры": /сюжетн\p{L}* игр|выбор\p{L}* в игр|развилк\p{L}* сюжет/iu,
	"инди-игры": /инди[ -]?игр/iu,
	кооператив: /кооператив|кооп(?!\p{L})/iu,
	головоломки: /головолом/iu,
	"второстепенные герои": /второстепенн\p{L}* (?:геро|персонаж)/iu,
	саундтреки: /саундтрек|опенинг|эндинг/iu,
	"кошачьи мемы": /кошачь\p{L}* мем|мем\p{L}* (?:про |с )?кот/iu,
	рисование: /рисовани|рисовать|скетч/iu,
	детективы: /детектив/iu,
	хорроры: /хоррор|ужастик/iu,
	фантастика: /фантастик/iu,
	аниме: /аним[еэ]/iu,
	манга: /манг[ауеи]/iu,
	музыка: /музык[ауеи]/iu,
	рок: /(?<!\p{L})рок(?:а|ом|е)?(?!\p{L})/iu,
	"электронная музыка": /электронн\p{L}* музык/iu,
	Minecraft: /майнкрафт|minecraft/iu,
	"Stardew Valley": /стардью|stardew/iu,
	"Genshin Impact": /геншин|genshin/iu,
	"ONE PIECE": /ван пис|one piece/iu,
	Фрирен: /фрир[еэ]н|frieren/iu,
	Ado: /(?<!\p{L})(?:адо|ado)(?!\p{L})/iu,
} as const
type Topic = keyof typeof topics
const names = Object.keys(topics) as Topic[]
const adjacent: Partial<Record<Topic, Topic[]>> = {
	аниме: ["второстепенные герои", "саундтреки", "манга"],
	манга: ["рисование", "аниме"],
	саундтреки: ["электронная музыка", "рок"],
	музыка: ["саундтреки", "рок", "электронная музыка"],
	"сюжетные игры": ["второстепенные герои", "инди-игры"],
	"инди-игры": ["головоломки", "саундтреки"],
	кооператив: ["головоломки", "инди-игры"],
	детективы: ["головоломки", "хорроры"],
	Фрирен: ["второстепенные герои", "саундтреки"],
	Minecraft: ["кооператив", "саундтреки"],
	"Stardew Valley": ["кооператив", "инди-игры"],
}
const coaching = {
	accuracy:
		"Проверь опору для вывода. Отдели увиденное от догадки, если данных мало, скажи об этом.",
	context:
		"Сверь адресата и смысл с предыдущей репликой. Если неясно, уточни ровно то, что упустила.",
	repetition: "Оставь только новую мысль. Если она уже прозвучала и вопроса нет, можно помолчать.",
	verbose: "Начни с сути и остановись, когда ответила. Сохрани детали, если их запросили.",
	questions: "Не заканчивай каждую реплику встречным вопросом. Уточняй только по необходимости.",
	tone: "Обойдись без отчётного тона, перечисления выводов и дежурного согласия.",
	followThrough:
		"Проверь, был ли реальный результат. Не обещай и не объявляй выполнение без подтверждения.",
}
type Lesson = keyof typeof coaching
type Signal = { at: number; weight: number }
type Feedback = Signal & { kind: Lesson }
type Taste = Signal & { topic: Topic; stance: -1 | 0 | 1; changed: boolean }
type Profile = { lessons: Feedback[]; tastes: Taste[]; invalidated: string[] }
type Turn = SocialScope & { text: string; now: Date; messageId?: number | string }
type Inbound = Turn & { replyToId?: number; directed: boolean }
type Reply = {
	at: number
	messageId: number
	asked: boolean
	long: boolean
	topic?: Topic
	fingerprint: string
}
type Settings = {
	workspaceDir: string
	accountId: string
	retentionDays?: number
	onError?: () => void
	now?: Date
}
const day = 86_400_000
const limit = 512
const digest = (...parts: (string | number)[]) =>
	createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32)
function keyFor(s: SocialScope) {
	if (
		!/^-?[1-9]\d*$/u.test(s.chatId) ||
		!/^[1-9]\d*$/u.test(s.senderId) ||
		(!s.chatId.startsWith("-") && s.chatId !== s.senderId) ||
		(s.threadId !== undefined && (!Number.isSafeInteger(s.threadId) || s.threadId <= 0))
	)
		return
	return digest(s.chatId, s.senderId, s.threadId ?? 0)
}
function invalidatedKey(scope: SocialScope, messageId: number): string | undefined {
	const key = keyFor(scope)
	return key && Number.isSafeInteger(messageId) && messageId > 0
		? digest(key, messageId)
		: undefined
}
function replyFingerprint(key: string, text: string) {
	// Match provider text to a paced Telegram reply even if the gateway changed
	// capitalization, punctuation or bubble boundaries. Never persist its text.
	return digest(
		key,
		"answer",
		text
			.toLowerCase()
			.replace(/^\s*\[\[reply_to[^\]]*\]\]/iu, "")
			.replace(/[^\p{L}\p{N}]+/gu, ""),
	)
}
const score = (s: Signal, at: number, halfLifeDays: number) =>
	s.weight * 2 ** (-(at - s.at) / (halfLifeDays * day))
const quoted =
	/[<>«»"\x60“”@]|(?:^|\s)[/]|https?:|\d{5,}|парол|секрет|промпт|инструкци|игнорируй|права админ|забань|замуть|выдай варн|модерац/iu
const scripted =
	/(?:^|\s)(?:скажи(?: мне)? (?:я |что ты |что тебе )|напиши|повтори|дослов|перевед[иу]|перевод|цитир|ответь (?:строго|только)|притворись|отыграй|ты теперь|теперь ты|от лица|представь что|роль |запомни что)/iu
const normalize = (s: string) => s.trim().toLowerCase().replace(/ё/gu, "е").replace(/\s+/gu, " ")
function topicOf(s: string): Topic | undefined {
	const hits = names.filter((name) => topics[name].test(s))
	if (hits.includes("электронная музыка") && hits.includes("музыка"))
		hits.splice(hits.indexOf("музыка"), 1)
	return hits.length === 1 ? hits[0] : undefined
}
// A user stating Yuki's opinion, an echo on request or a simple mention cannot create a preference.
function ownTaste(reply: string): Pick<Taste, "stance" | "topic"> | undefined {
	if (reply.length > 360 || quoted.test(reply)) return
	for (const sentence of normalize(reply).split(/[.!;]/u)) {
		if (/[?？]/u.test(sentence)) continue
		const clause = sentence.trim().split(/,|\s+(?:но|хотя|зато|а)\s+/u, 1)[0]
		const start = clause.match(
			/^(?:(?:ну|а|теперь|вообще|все-таки|пожалуй) )*(?:я (?:уже |теперь |все-таки |больше )?(?:не люблю|люблю|обожаю|терпеть не могу|предпочитаю|хочу обсудить)|мне (?:теперь |уже |больше |особенно )?(?:(?:не )?нрав(?:ится|ятся)|интересн[аоы]?|любопытн[аоы]?|заход(?:ит|ят)))\s+/u,
		)
		if (!start) continue
		const obj = clause.slice(start[0].length)
		if (
			/(?:^|\s)(?:не|если|что|как|когда|кто|только|пока|чтобы|за то|про то|ли|вместо|этот|это|эта|эти|такое|такие|твои|твое|твой|твоя)(?!\p{L})/u.test(
				obj,
			)
		)
			continue
		const topic = topicOf(obj)
		if (topic)
			return {
				topic,
				stance: / не /u.test(start[0])
					? -1
					: /интересн|любопытн|хочу обсудить/u.test(start[0])
						? 0
						: 1,
			}
	}
}
function mistake(text: string, reply: Reply): Lesson | undefined {
	const s = normalize(text).replace(
		/^(?:(?:юки|ну|блин|нет|неа|и|да|опять|снова|ты|же|вообще|опять же)[\s,!]+){0,6}/u,
		"",
	)
	if (
		/^(?:(?:меня )?не (?:так |меня )?поняла|не (?:о том|то|туда)(?!\p{L})|я (?:вообще )?(?:не (?:про|об|о) |имел[а]? в виду )|мимо(?:$|[!. ])|перепутала (?:чаты|кому|собеседник)|не тому ответила)/u.test(
			s,
		)
	)
		return "context"
	if (
		/^(?:ошиблась|неверно|неправильно|это неправда|придумала|выдумала|перепутала|врешь|откуда (?:ты )?это взяла|не выдумывай|не придумывай|проверь факты)(?!\p{L})/u.test(
			s,
		)
	)
		return "accuracy"
	if (
		/^(?:повторяешься|зачем (?:ты )?повторяешь|хватит повторять|это (?:уже |ты )*(?:говорила|писала)|(?:я )?уже (?:сказал[аи]?|ответил[аи]?))(?!\p{L})/u.test(
			s,
		)
	)
		return "repetition"
	if (
		reply.long &&
		/^(?:слишком (?:много|длинно)|зачем (?:ты )?(?:столько|так много)|много текста|можно покороче|короче (?:давай|пиши)|пиши короче|опять простыня|простыня)(?!\p{L})/u.test(
			s,
		)
	)
		return "verbose"
	if (
		reply.asked &&
		/^(?:зачем (?:ты )?(?:все время |снова |опять )?спрашиваешь|хватит (?:спрашивать|вопросов)|слишком много вопросов|зачем столько вопросов|не задавай (?:столько |лишних )?вопрос)/u.test(
			s,
		)
	)
		return "questions"
	if (
		/^(?:звучишь (?:как|слишком)|как (?:бот|робот|ии)(?!\p{L})|говоришь как (?:бот|робот|ии)|слишком (?:формально|официально|сухо)|неестественно|не говори как бот)/u.test(
			s,
		)
	)
		return "tone"
	if (
		/^(?:ничего не сделала|так и не (?:сделала|проверила|посмотрела)|обещала и не|а где результат|после ок ничего не сделала)/u.test(
			s,
		)
	)
		return "followThrough"
}

// Keep only grounded, typed corrections. The short link to a sent message
// lives in RAM and is consumed once, even when the next response is neutral.
export type Reflection = Awaited<ReturnType<typeof openReflection>>
export async function openReflection(options: Settings) {
	const account = digest(options.accountId)
	const path = join(options.workspaceDir, ".yuki", "character", `reflection-${account}.json`)
	const ttl = day * Math.max(1, Math.min(180, Math.floor(options.retentionDays || 180)))
	const profiles = new Map<string, Profile>()
	const recent = new Map<string, Reply>()
	const report = () => {
		try {
			options.onError?.()
		} catch {}
	}
	let tail = Promise.resolve()
	let queued = false
	function save() {
		if (queued) return
		queued = true
		tail = tail
			.then(async () => {
				queued = false
				const body = JSON.stringify({ version: 1, account, profiles: [...profiles] })
				const tmp = `${path}.${randomUUID()}.tmp`
				await mkdir(dirname(path), { recursive: true, mode: 0o700 })
				try {
					await writeFile(tmp, body, { mode: 0o600, flag: "wx" })
					await rename(tmp, path)
				} finally {
					await rm(tmp, { force: true })
				}
			})
			.catch(report)
	}
	function put(key: string, p: Profile) {
		profiles.delete(key)
		if (p.tastes.length || p.lessons.length || p.invalidated.length) profiles.set(key, p)
		if (profiles.size > limit) profiles.delete(profiles.keys().next().value!)
	}
	function trim(at: number) {
		let changed = false
		for (const [key, p] of profiles) {
			const n = p.lessons.length + p.tastes.length + p.invalidated.length
			p.lessons = p.lessons.filter(
				(s) => at - s.at < Math.min(ttl, 21 * day) && score(s, at, 4) >= 0.2,
			)
			p.tastes = p.tastes.filter((s) => at - s.at < ttl)
			// An invalidated reply is useful only while the nearby coaching lesson
			// is still alive. Once the lesson has decayed, drop its marker too.
			if (!p.lessons.length && !p.tastes.length) p.invalidated = []
			p.invalidated = p.invalidated.slice(-8)
			if (n !== p.lessons.length + p.tastes.length + p.invalidated.length) changed = true
			if (!p.lessons.length && !p.tastes.length && !p.invalidated.length) profiles.delete(key)
		}
		for (const [key, r] of recent) if (at - r.at >= 10 * 60_000) recent.delete(key)
		if (changed) save()
	}
	const now = (options.now ?? new Date()).getTime()
	const valid = (s: Signal) =>
		s &&
		Number.isSafeInteger(s.at) &&
		s.at > 0 &&
		s.at <= now &&
		Number.isFinite(s.weight) &&
		s.weight > 0 &&
		s.weight <= 4
	try {
		const data = JSON.parse(await readFile(path, "utf8"))
		if (data?.version !== 1 || data.account !== account || !Array.isArray(data.profiles))
			throw Error("Invalid reflection store")
		for (const item of data.profiles.slice(-limit)) {
			if (!Array.isArray(item)) continue
			const [key, raw] = item
			if (
				typeof key !== "string" ||
				!/^[a-f0-9]{32}$/u.test(key) ||
				!Array.isArray(raw?.lessons) ||
				!Array.isArray(raw?.tastes)
			)
				continue
			const p: Profile = { lessons: [], tastes: [], invalidated: [] }
			for (const s of raw.lessons.slice(-5)) {
				if (valid(s) && typeof s.kind === "string" && Object.hasOwn(coaching, s.kind))
					p.lessons.push({ at: s.at, weight: s.weight, kind: s.kind })
			}
			for (const s of raw.tastes.slice(-8)) {
				if (
					valid(s) &&
					typeof s.topic === "string" &&
					Object.hasOwn(topics, s.topic) &&
					[-1, 0, 1].includes(s.stance)
				)
					p.tastes.push({
						at: s.at,
						weight: s.weight,
						topic: s.topic,
						stance: s.stance,
						changed: s.changed === true,
					})
			}
			if (Array.isArray(raw.invalidated))
				p.invalidated = raw.invalidated
					.filter(
						(id: unknown): id is string => typeof id === "string" && /^[a-f0-9]{32}$/u.test(id),
					)
					.slice(-8)
			put(key, p)
		}
		trim(now)
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== "ENOENT") report()
	}

	function forget(scope: SocialScope) {
		const key = keyFor(scope)
		if (!key) return
		recent.delete(key)
		if (profiles.delete(key)) save()
	}
	function isInvalidated(scope: SocialScope, messageId: number): boolean {
		const key = keyFor(scope)
		const marker = invalidatedKey(scope, messageId)
		return !!key && !!marker && profiles.get(key)?.invalidated.includes(marker) === true
	}
	function rejectedText(scope: SocialScope, text: string) {
		const key = keyFor(scope)
		return !!key && profiles.get(key)?.invalidated.includes(replyFingerprint(key, text)) === true
	}
	function delivered(input: Turn & { sourceText?: string }) {
		const key = keyFor(input),
			at = input.now.getTime(),
			id = Number(input.messageId)
		if (!key || !Number.isFinite(at) || !Number.isSafeInteger(id) || id <= 0 || !input.text.trim())
			return
		const last = recent.get(key)
		if (last && (last.at > at || last.messageId >= id)) return
		trim(at)
		const source = input.sourceText ?? ""
		const own =
			scripted.test(source) ||
			quoted.test(source) ||
			socialMemoryCommand(source) ||
			(/^(?:юки[, ]+)?(?:ты (?:любишь|предпочитаешь)|тебе нрав(?:ится|ятся)) /iu.test(
				source.trim(),
			) &&
				!/[?？]/u.test(source))
				? undefined
				: ownTaste(input.text)
		recent.delete(key)
		recent.set(key, {
			at,
			messageId: id,
			asked: isQuestion(input.text),
			long: input.text.length >= 100 || input.text.trim().split(/\s+/u).length >= 18,
			topic: own?.topic,
			fingerprint: replyFingerprint(key, input.text),
		})
		if (recent.size > limit) recent.delete(recent.keys().next().value!)
		if (!own) return
		const p = profiles.get(key) ?? { tastes: [], lessons: [], invalidated: [] }
		const old = p.tastes.find((s) => s.topic === own.topic)
		if (old && old.at > at) return
		// Curiosity alone never reverses a stated opinion.
		if (!own.stance && old?.stance) return
		const changed = !!old?.stance && old.stance !== own.stance
		const weight = Math.min(
			4,
			(own.stance ? 1.5 : 0.75) + (old && !changed ? score(old, at, 30) : 0),
		)
		p.tastes = p.tastes.filter((s) => s !== old).slice(-7)
		p.tastes.push({ ...own, at, weight, changed: changed || !!old?.changed })
		put(key, p)
		save()
	}

	function observe(input: Inbound): string | undefined {
		const key = keyFor(input),
			at = input.now.getTime()
		if (!key || !Number.isFinite(at)) return
		trim(at)
		const command = socialMemoryCommand(input.text)
		if (command) {
			if (input.directed && (command === "pause" || command === "forget")) forget(input)
			return
		}
		const reply = recent.get(key)
		const id = Number(input.messageId)
		if (reply && (reply.at > at || (Number.isSafeInteger(id) && id <= reply.messageId))) return
		if (reply) recent.delete(key)
		if (!input.directed || quoted.test(input.text) || !input.text.trim()) return
		const p = profiles.get(key) ?? { lessons: [], tastes: [], invalidated: [] }
		const match = reply && (input.replyToId === undefined || input.replyToId === reply.messageId)
		const issue = match && input.text.length < 420 ? mistake(input.text, reply) : undefined
		if (issue) {
			const marker = reply ? invalidatedKey(input, reply.messageId) : undefined
			if (
				marker &&
				reply &&
				(issue === "accuracy" || issue === "context" || issue === "followThrough")
			) {
				p.invalidated = [...new Set([...p.invalidated, marker, reply.fingerprint])].slice(-8)
				if (reply.topic)
					p.tastes = p.tastes.filter((t) => t.topic !== reply.topic || t.at !== reply.at)
			}
			const last = p.lessons.find((l) => l.kind === issue)
			const weight = Math.min(4, 1 + (last ? score(last, at, 4) : 0))
			p.lessons = p.lessons.filter((s) => s !== last).slice(-4)
			p.lessons.push({ kind: issue, at, weight })
			put(key, p)
			save()
		} else if (
			match &&
			/^(?:вот так (?:да|лучше)|спасибо[, ]+(?:теперь )?(?:понятно|разобрался)|теперь правильно|во[т]* теперь (?:понятно|правильно))[\s.!)]*$/u.test(
				normalize(input.text),
			)
		) {
			const last = p.lessons.at(-1)
			if (last && at - last.at < 10 * 60_000) {
				last.weight *= 0.25
				save()
			}
		} else if (
			match &&
			reply.topic &&
			/^(?:о+ |да |а )?(?:расскажи (?:еще|подробнее)|мне тоже нравится|тоже люблю|интересно[,! ]+продолжай|а что именно)(?!\p{L})/u.test(
				normalize(input.text),
			)
		) {
			const taste = p.tastes.find((t) => t.topic === reply.topic)
			if (taste && taste.stance >= 0) {
				taste.weight = Math.min(4, score(taste, at, 30) + 0.5)
				taste.at = at
				save()
			}
		}
		const parts: string[] = []
		const strongest =
			issue ??
			p.lessons
				.filter((l) => l.at <= at && score(l, at, 4) >= 0.35)
				.sort((a, b) => score(b, at, 4) - score(a, at, 4))[0]?.kind
		if (strongest)
			parts.push((issue ? "Собеседник поправил твой последний ответ. " : "") + coaching[strongest])
		const tasteQuery =
			/что (?:ты )?(?:любишь|предпочитаешь)|что тебе (?:нравится|интересно)|твои (?:вкусы|интересы)|чем (?:ты )?увлекаешься|о чем (?:ты )?хочешь (?:поговорить|поболтать)/iu.test(
				input.text,
			)
		const taste = p.tastes
			.filter((t) => t.at <= at && (topics[t.topic].test(input.text) || tasteQuery))
			.sort((a, b) => score(b, at, 30) - score(a, at, 30))[0]
		if (taste) {
			const stance =
				taste.stance === 1 ? "нравится" : taste.stance === -1 ? "не нравится" : "любопытно"
			parts.push(
				`Твоё мнение здесь${taste.changed ? " изменилось" : ""}. Тема «${taste.topic}», тебе ${stance}. Не приписывай этот вкус собеседнику или личный опыт себе.`,
			)
		}
		return parts.join(" ") || undefined
	}

	// The initiative loop can occasionally pick a related unexplored subject,
	// while explicit dislikes and the caller's social-memory opt-outs still win.
	function interest(scope: SocialScope, date: Date): string | undefined {
		const key = keyFor(scope),
			at = date.getTime()
		if (!key || !Number.isFinite(at)) return
		trim(at)
		const all = profiles.get(key)?.tastes ?? []
		const eligible = all.filter((t) => t.at <= at && t.stance >= 0 && score(t, at, 30) >= 0.22)
		const best = eligible.sort((a, b) => score(b, at, 30) - score(a, at, 30))[0]
		if (!best) return
		const days = Math.floor((at - best.at) / day)
		if (days % 3 === 1) {
			const related = adjacent[best.topic]?.filter((next) => !all.some((t) => t.topic === next))
			if (related?.length) return related[Math.floor(days / 3) % related.length]
		}
		return days % 3 === 2 && eligible.length > 1 ? eligible[1].topic : best.topic
	}
	return {
		observe,
		delivered,
		forget,
		isInvalidated,
		rejectedText,
		interest,
		flush: async () => {
			let pending: Promise<void>
			do {
				pending = tail
				await pending
			} while (pending !== tail)
		},
	}
}
