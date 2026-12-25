import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import { isPersonalFollowup } from "./dialogue-focus.js"
import { asksQuestion, isClarification, isQuestion } from "./questions.js"

const MINUTE = 60_000
const DAY = 1440 * MINUTE
const MAX_CONTACTS = 512
const HOBBIES = {
	аниме: /^(?:аниме|анимешк[аиу]|анимэ|anime)$/,
	кино: /^(?:кино|фильм(?:а|ы|е|ом|ов)?|киношк[ауи]|сериал(?:а|ы|е|ом|ов)?)$/,
	игры: /^(?:игр(?:а|у|е|ы|ой|ами|ах)|поигр\p{L}*|играю|играть|геймплей|геншин|майнкрафт)$/u,
	манга: /^(?:манг[ауие]|манхв[ауие]|маньху[ауеи])$/,
	книги: /^(?:книг(?:а|у|и|е|ой|ами|ах)|роман(?:а|ы|ом)?|книжк[ауеи])$/,
	музыка: /^(?:музык[ауеи]|песн[яиюе]|трек(?:и|а|ов)?|альбом(?:а|ы|ов)?|плейлист(?:ы|а)?)$/,
	рисование:
		/^(?:рисовани[еяю]|рисунок|рисунк[аиу]|скетч(?:и|а)?|(?:по|на|до)?рису(?:ю|ешь|ет)|(?:по|на|до)?рисова(?:ть|л|ла))$/,
	программирование:
		/^(?:программировани[еяю]|программировать|программирую|кодить|покодить|пайтон|python|typescript|javascript|петпроект)$/,
} as const
export type HobbyTopic = keyof typeof HOBBIES

const norm = (text: string) => text.toLowerCase().replace(/ё/g, "е").replace(/\s+/gu, " ").trim()
const quotedOrCommand = (text: string) => /[«»"“”„‟\x60]|(?:^|\n)\s*[>/]/u.test(text)
const privateOrQuoted = (text: string) =>
	quotedOrCommand(text) ||
	/https?:|@|\d{5,}|парол|секрет|приватн|личн(?:ое|ая|ые)|не рассказывай|диагноз|адрес|телефон|банковск|зарплат|болезн|больниц|интим|токен|паспорт|врач|здоровь|психолог/iu.test(
		text,
	)

/** Return only a fixed category. Never copy a title, snippet or name into storage. */
export function hobbyTopic(text: string): HobbyTopic | undefined {
	if (privateOrQuoted(text)) return
	const words = norm(text).match(/[\p{L}\p{N}]+/gu) ?? []
	const hits = (Object.keys(HOBBIES) as HobbyTopic[]).filter((key) =>
		words.some((word) => HOBBIES[key].test(word)),
	)
	if (hits.length === 1) return hits[0]
}

export type MemoryForget = "all" | { topic: string; memory: boolean }
const forgetMemoryTopic =
	/^(?:план|аниме|анимэ|кино|фильм|сериал|игр|манг|книг|музык|рисов|программиров)/u
const forgetMemoryObject =
	/^(?:вс[её](?:\s+(?:это|обо мне|про меня|заметк\p{L}*|памят\p{L}*))?|это(?:\s+вс[её])?|(?:обо мне|про меня)(?:\s+вс[её])?|меня|(?:все\s+|всю\s+)?мо[июе]\s+(?:заметк\p{L}*|памят\p{L}*)|(?:все\s+|всю\s+|мои\s+|мою\s+)?(?:заметк\p{L}*|памят\p{L}*))$/u

/** Shared parser for explicit memory-forgetting commands. Ordinary phrases
 * such as «забудь про грусть» or «забудь, что я грустный» are not commands. */
export function memoryForgetRequest(text: string): MemoryForget | undefined {
	const t = norm(text)
		.replace(/^(?:(?:юки|yuki)[\s,!]+)?(?:пожалуйста[, ]+)?/iu, "")
		.replace(/[.!?…\s]+$/u, "")
	const match = /^(забудь|удали из памяти|сотри из памяти)(?=$|[\s,])/u.exec(t)
	if (!match) return
	const explicit = match[1] !== "забудь"
	const rest = t
		.slice(match[0].length)
		.replace(/^[\s,]+/u, "")
		.replace(/^пожалуйста[\s,]+/u, "")
		.replace(/[\s,]+пожалуйста$/u, "")
		.trim()
	if (!rest) return "all"
	// A trailing separate clause («забудь про это, давай о другом») is ordinary talk.
	if (/[,;]|\s(?:давай|давайте|поговорим|и поговорим)(?=$|[\s,.!?…])/u.test(rest)) return
	const about = /^(?:про|о|об)\s+(.+)$/u.exec(rest)
	if (about) {
		const target = about[1].trim()
		if (!target || /^(?:это|этом|то|том|вс[её]\s+это|все\s+это)$/u.test(target)) return
		if (forgetMemoryObject.test(target)) return "all"
		return { topic: target, memory: forgetMemoryTopic.test(target) }
	}
	if (forgetMemoryObject.test(rest)) return "all"
	if (forgetMemoryTopic.test(rest)) return { topic: rest, memory: true }
	if (explicit) return { topic: rest, memory: true }
	return
}

const optOut = (text: string) => {
	const t = norm(text)
	if (
		/(?:^|[^\p{L}])(?:не (?:вспоминай|возвращайся к этому)|хватит напоминать|больше не напоминай|не хочу (?:об этом|это обсуждать)|закрыли тему|отстань|отвали)(?!\p{L})/u.test(
			t,
		)
	)
		return true
	if (/(?:^|[^\p{L}])правило\s+не\s+(?:надо|нужно)\s+(?:запоминать|сохранять)(?!\p{L})/u.test(t))
		return false
	if (/(?:^|[^\p{L}])про\s+\S+\s+не\s+(?:надо\s+|нужно\s+)?напомина(?:й|ть)(?!\p{L})/u.test(t))
		return false
	if (
		/(?:^|[^\p{L}])(?:не (?:надо |нужно )?(?:меня |это )?(?:запоминай|запоминать|сохраняй|сохранять)|не (?:надо |нужно )?(?:мне )?(?:напоминай|напоминать))(?!\p{L})/u.test(
			t,
		)
	)
		return true
	const forget = memoryForgetRequest(text)
	return !!forget && (forget === "all" || forget.memory)
}
export function declinesContinuity(text: string): boolean {
	if (quotedOrCommand(text)) return false
	return (
		optOut(text) ||
		/(?:^|[^\p{L}])(?:передумал[аи]?|отменяю|бросил[аи]?|не (?:стал[аи]?|хочу|буду|собираюсь|планирую)|уже не надо)(?!\p{L})/u.test(
			norm(text),
		)
	)
}

export function hobbyIntent(text: string): "planned" | "completed" | undefined {
	if (
		declinesContinuity(text) ||
		privateOrQuoted(text) ||
		/[?？\n]/u.test(text) ||
		isQuestion(text)
	)
		return
	const words = norm(text).match(/[\p{L}\p{N}]+/gu) ?? []
	if (words.some((w) => /^(?:не|нет|он|она|они|ты|вы|чтобы|сказал[аи]?|написал[аи]?)$/.test(w)))
		return
	if (
		words.some((w) =>
			/^(?:досмотрю|гляну|посмотрю|пересмотрю|почитаю|прочту|прочитаю|дочитаю|послушаю|поиграю|пройду|дорисую|нарисую|порисую|покодю)$/.test(
				w,
			),
		) ||
		(words.some((w) => /^(?:хочу|решил[аи]?|попробую|собираюсь|планирую|начну)$/.test(w)) &&
			words.some((w) =>
				/^(?:(?:по|до|пере)?смотреть|глянуть|(?:по|про|до)?читать|прочесть|(?:по)?слушать|(?:по)?играть|пройти|(?:по|до|на)?рисовать|(?:по)?кодить|программировать)$/.test(
					w,
				),
			))
	)
		return "planned"
	if (
		words.some((w) =>
			/^(?:досмотрел|посмотрел|прочитал|дочитал|поиграл|прошел|прошл|послушал|дорисовал|нарисовал|закончил|доделал)[аи]?$/.test(
				w,
			),
		)
	)
		return "completed"
}

export interface ContinuityInput {
	chatId: string
	senderId: string
	threadId?: number
	text: string
	now: Date
	isReply?: boolean
	isReplyToSelf?: boolean
	isMentioned?: boolean
}
export interface ContinuityHint {
	kind: "none" | "followup" | "return"
	isContinuation: boolean
	prompt?: string
}
type Outcome = { replyText?: string; participated: boolean; hint?: ContinuityHint }
type Scope = Pick<ContinuityInput, "chatId" | "senderId" | "threadId">
export interface ContinuityStore {
	initiated(scope: Scope, replyText: string, now: Date): void
	isBlocked(scope: Scope): boolean
	inspect(input: ContinuityInput): ContinuityHint
	record(input: ContinuityInput, outcome: Outcome): void
	forget(scope: Scope): boolean
	flush(): Promise<void>
}

type Contact = {
	lastAt: number
	visits: number
	plan?: { topic: HobbyTopic; at: number }
}
type Exchange = {
	at: number
	question: boolean
	clarified?: boolean
	topic?: HobbyTopic
	afterWaking?: boolean
}

// A relative interval is only useful for a clarification of the immediately
// preceding exchange. Store one boolean in RAM, never the wake time or text.
function afterWaking(input: string, answer: string) {
	const event = norm(input),
		reply = norm(answer)
	const awake = /(?:^|[\s,])(?:проснул(?:ся|ась)|встал[а]? (?:в )?\d|меня разбудил[аи]?)(?!\p{L})/u
	const someoneElse =
		/(?:^|[\s,])(?:не|он|она|ты|кот|щенок|сын|дочка|муж|друг|подруга|брат|сестра|ребенок) (?:только |уже |в \d{1,2} )?(?:встал|проснул)/u
	const firstPerson =
		/(?:^|[\s,])(?:я|меня)(?=\s|,)|^(?:(?:а|вот|так|ну|да|уже|только|что|щас|сейчас|тут|наконец)[ ,]+){0,4}(?:проснул|встал)/u
	return (
		awake.test(event) &&
		firstPerson.test(event) &&
		!someoneElse.test(event) &&
		/(?:что (?:ты )?делал[а]?|чем (?:ты )?занимал(?:ся|ась)|чем (?:ты )?занят[а]?)(?!\p{L})/u.test(
			reply,
		) &&
		!/(?<!\p{L})(?:до |перед |пока |во сне|вчера|завтра|во время сна)/u.test(reply)
	)
}
type Options = {
	workspaceDir: string
	accountId: string
	onError?: (error: unknown) => void
	now?: Date
}
const fingerprint = (...parts: string[]) =>
	createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32)
const validKey = (key: unknown): key is string =>
	typeof key === "string" && /^[a-f0-9]{32}$/.test(key)
const fresh = (at: number, now: number, ttl: number) =>
	Number.isSafeInteger(at) && now >= at && now - at < ttl
const none = (): ContinuityHint => ({ kind: "none", isContinuation: false })
function ignored(input: ContinuityInput): boolean {
	if (
		!input.chatId ||
		!input.senderId ||
		!Number.isFinite(input.now.getTime()) ||
		(input.isReply && !input.isReplyToSelf) ||
		privateOrQuoted(input.text)
	)
		return true
	const text = norm(input.text)
	const words = text.match(/[\p{L}\p{N}]+/gu) ?? []
	return (
		words.every((word) =>
			/^(?:ну|ок(?:ей)?|ладно|ага|понятно|понял[аи]?|ясно|спасибо|спс|да|нет|угу|хм+|ахах[ах]*|ха+|лол|хорошо|норм|привет|пока|ok)$/.test(
				word,
			),
		) ||
		/^(?:сменим тему|о другом|а теперь|слушайте|всем привет|другой вопрос|ребята)(?!\p{L})/u.test(
			text,
		)
	)
}

/** Only coarse, explicitly shared hobby plans and counts survive a restart.
 * The current speaker and unanswered questions are transient. */
export async function openContinuity(options: Options): Promise<ContinuityStore> {
	const account = fingerprint(options.accountId)
	const path = join(options.workspaceDir, ".yuki", "character", `continuity-${account}.json`)
	const contacts = new Map<string, Contact>()
	const blocked = new Set<string>()
	const active = new Map<string, Exchange>()
	const report = (error: unknown) => {
		try {
			options.onError?.(error)
		} catch {}
	}
	function keys(input: Scope) {
		const room = fingerprint(account, input.chatId, String(input.threadId ?? ""))
		return { person: fingerprint(room, input.senderId) }
	}
	function trim(now: number) {
		for (const [key, contact] of contacts) {
			if (now - contact.lastAt >= 14 * DAY) contacts.delete(key)
			else if (contact.plan && now - contact.plan.at >= 3 * DAY) delete contact.plan
		}
		for (const [key, exchange] of active) {
			if (now - exchange.at >= 4 * MINUTE) active.delete(key)
		}
		while (contacts.size > MAX_CONTACTS) contacts.delete(contacts.keys().next().value!)
		while (active.size > MAX_CONTACTS) active.delete(active.keys().next().value!)
		while (blocked.size > MAX_CONTACTS) blocked.delete(blocked.keys().next().value!)
	}
	const now = (options.now ?? new Date()).getTime()
	try {
		const data = JSON.parse(await readFile(path, "utf8"))
		if (data?.version === 1 && Array.isArray(data.contacts)) {
			if (Array.isArray(data.blocked)) {
				for (const key of data.blocked.slice(-MAX_CONTACTS)) if (validKey(key)) blocked.add(key)
			}
			for (const entry of data.contacts.slice(-MAX_CONTACTS)) {
				if (!validKey(entry?.key) || blocked.has(entry.key) || !fresh(entry.lastAt, now, 14 * DAY))
					continue
				const contact: Contact = {
					lastAt: entry.lastAt,
					visits: Number.isSafeInteger(entry.visits) ? Math.min(20, Math.max(1, entry.visits)) : 1,
				}
				if (
					typeof entry.plan?.topic === "string" &&
					Object.hasOwn(HOBBIES, entry.plan.topic) &&
					fresh(entry.plan.at, now, 3 * DAY)
				) {
					contact.plan = { topic: entry.plan.topic, at: entry.plan.at }
				}
				contacts.set(entry.key, contact)
			}
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") report(error)
	}
	let tail = Promise.resolve()
	let queued = false
	function save() {
		if (queued) return
		queued = true
		tail = tail
			.then(async () => {
				queued = false
				const body = JSON.stringify({
					version: 1,
					contacts: [...contacts].map(([key, contact]) => ({ key, ...contact })),
					blocked: [...blocked],
				})
				const temp = `${path}.${randomUUID()}.tmp`
				await mkdir(dirname(path), { recursive: true, mode: 0o700 })
				try {
					await writeFile(temp, body, { mode: 0o600 })
					await rename(temp, path)
				} finally {
					await rm(temp, { force: true })
				}
			})
			.catch(report)
	}
	function forget(scope: Scope): boolean {
		const { person } = keys(scope)
		active.delete(person)
		const removed = contacts.delete(person)
		if (removed) save()
		return removed
	}
	function inspect(input: ContinuityInput): ContinuityHint {
		if (ignored(input) || declinesContinuity(input.text)) return none()
		const { person } = keys(input)
		const at = input.now.getTime()
		const contact = contacts.get(person)
		if (blocked.has(person) || !contact || !fresh(contact.lastAt, at, 14 * DAY)) return none()
		const recent = active.get(person)
		const topic = hobbyTopic(input.text)
		const clarification = isClarification(input.text)
		const personal =
			input.chatId.startsWith("-") &&
			recent &&
			fresh(recent.at, at, 90_000) &&
			!input.isMentioned &&
			!input.isReply &&
			isPersonalFollowup(input.text)
		if (personal && !recent.question && !clarification)
			return {
				kind: "followup",
				isContinuation: true,
				prompt:
					"Этот человек недавно говорил с тобой и сейчас обращается на ты. Проверь его новую мысль. Если он делится переживанием, откликнись на него без обещаний вечной памяти и без технического отчёта.",
			}
		if (
			recent &&
			fresh(recent.at, at, 4 * MINUTE) &&
			!(recent.topic && topic && recent.topic !== topic) &&
			(!/^кстати(?!\p{L})/u.test(norm(input.text)) || (topic && topic === recent.topic)) &&
			(recent.question ||
				clarification ||
				(topic && topic === recent.topic) ||
				/^(?:а если|в смысле|я про|потому что|я имел[а]? в виду|точнее|то есть|почему же)(?!\p{L})/u.test(
					norm(input.text),
				))
		) {
			return {
				kind: "followup",
				isContinuation: true,
				prompt: clarification
					? "Собеседник уточняет твою последнюю реплику. Коротко поясни свою мысль. Если речь о промежутке времени, укажи событие, с которого ты вела отсчёт. Назови только то, что ясно из разговора. Текущее время уместно, если просят назвать время на часах." +
						(recent.afterWaking &&
						/врем|период|момент|когда|скольки|всм|в смысле/iu.test(input.text)
							? " Речь шла о занятиях человека с момента, когда он проснулся. Можно коротко назвать этот момент."
							: "")
					: recent.clarified
						? "Вы только что уточнили твой вопрос. Если собеседник теперь на него отвечает, подхвати ответ."
						: recent.question
							? "Ты только что задала этому собеседнику вопрос. Если он ответил, отреагируй на саму деталь. Дай разговору развиться без очередного расспроса."
							: "Похоже, собеседник продолжает вашу недавнюю мысль. Подхвати её, если это следует из разговора. Не начинай знакомство заново.",
			}
		}
		const plan = contact.plan
		if (
			plan &&
			topic === plan.topic &&
			at - plan.at >= 15 * MINUTE &&
			fresh(plan.at, at, 3 * DAY) &&
			!/[?？]/u.test(input.text) &&
			!isQuestion(input.text)
		) {
			return {
				kind: "return",
				isContinuation: true,
				prompt: `Собеседник делился планом в этом чате. Тема — «${plan.topic}». Если он сам вернулся к ней, можно один раз подхватить или спросить, как вышло. Не выдумывай подробности. Если итог уже назван, откликнись на него.`,
			}
		}
		if (contact.visits >= 3 && (input.isMentioned || input.isReplyToSelf)) {
			return {
				...none(),
				prompt:
					"Вы уже общались в этом чате. Можно начать сразу с дела. Не приписывай человеку привычек и не изображай близость.",
			}
		}
		return none()
	}

	function record(input: ContinuityInput, outcome: Outcome): void {
		const at = input.now.getTime()
		if (!input.chatId || !input.senderId || !Number.isFinite(at)) return
		const { person } = keys(input)
		const previous = active.get(person)
		const existing = contacts.get(person)
		if (existing && existing.lastAt > at) return
		const hint = outcome.hint ?? inspect(input)
		// A sticker or a side remark to a different person need not close an open exchange.
		if (!outcome.participated && ((input.isReply && !input.isReplyToSelf) || !input.text.trim()))
			return
		if (!previous || previous.at <= at) active.delete(person)
		if ((input.isReply && !input.isReplyToSelf) || quotedOrCommand(input.text)) return
		const refusal = optOut(input.text)
		if (refusal) {
			forget(input)
			if (/не (?:надо |нужно )?(?:запомина|сохраня)/u.test(norm(input.text))) {
				blocked.add(person)
				trim(at)
				save()
			}
			return
		}
		if (
			blocked.has(person) &&
			/^(?:теперь |снова )?можешь (?:снова )?запоминать(?: меня)?[.! ]*$/u.test(norm(input.text))
		) {
			blocked.delete(person)
			save()
			return
		}
		if (blocked.has(person) || ignored(input)) return
		const topic = hobbyTopic(input.text)
		const intent = hobbyIntent(input.text)
		if (
			existing?.plan &&
			(hint.kind === "return" ||
				declinesContinuity(input.text) ||
				(intent === "completed" && (!topic || existing.plan.topic === topic)))
		) {
			delete existing.plan
			save()
		}
		if (declinesContinuity(input.text) || !outcome.participated) return
		const contact =
			existing && fresh(existing.lastAt, at, 14 * DAY) ? existing : { lastAt: at, visits: 1 }
		if (at - contact.lastAt >= 30 * MINUTE) contact.visits = Math.min(20, contact.visits + 1)
		contact.lastAt = at
		if (
			topic &&
			intent === "planned" &&
			hint.kind !== "return" &&
			(input.isMentioned || input.isReplyToSelf || hint.isContinuation)
		) {
			contact.plan = { topic, at }
		}
		contacts.delete(person)
		contacts.set(person, contact)
		if (outcome.replyText?.trim() && (!previous || previous.at <= at)) {
			// A clarification needn't close Yuki's pending question. Carry it
			// through one explanation without extending the original deadline.
			const question = asksQuestion(outcome.replyText)
			const clarified =
				!question &&
				previous?.question &&
				!previous.clarified &&
				hint.kind === "followup" &&
				isClarification(input.text)
			active.set(person, {
				at: clarified ? previous.at : at,
				question: question || !!clarified,
				afterWaking: question && afterWaking(input.text, outcome.replyText),
				clarified,
				topic: topic ?? hobbyTopic(outcome.replyText) ?? (clarified ? previous.topic : undefined),
			})
		}
		trim(at)
		save()
	}
	async function flush(): Promise<void> {
		let pending: Promise<void>
		do {
			pending = tail
			await pending
		} while (pending !== tail)
	}
	function initiated(scope: Scope, replyText: string, now: Date) {
		const { person } = keys(scope)
		if (blocked.has(person) || !replyText.trim()) return
		const at = now.getTime()
		const prior = contacts.get(person)
		contacts.set(person, { lastAt: at, visits: prior?.visits ?? 1 })
		active.set(person, { at, question: asksQuestion(replyText), topic: hobbyTopic(replyText) })
		trim(at)
		save()
	}
	return {
		inspect,
		record,
		initiated,
		forget,
		flush,
		isBlocked: (scope) => blocked.has(keys(scope).person),
	}
}
