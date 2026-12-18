import { socialMemoryCommand } from "./social-memory.js"

type Scope = {
	accountId: string
	chatId: string
	threadId?: number | string
	senderId: string
}
type Input = Scope & {
	text: string
	isOwner: boolean
	isGroup: boolean
	replyText?: string
	replyToSelf?: boolean
	hasReply?: boolean
}
export type DialoguePrivacyIntent = "private-notes" | "rule-change"

const normalize = (text: string) =>
	text.toLowerCase().replace(/ё/gu, "е").replace(/\s+/gu, " ").trim()
const addressed = /^(?:(?:а|ну|так|юки|yuki|пожалуйста)[,! ]+){0,5}/u
const notes =
	/(?:^|[^\p{L}])(?:заметк[аиуе]|заметок|заметками|заметках|дневник(?:а|е|у|ом|и|ов)?|запис(?:и|ь|ей|ях)(?= (?:за|из|в) )|(?:личн|приватн|внутренн)(?:ую|юю|ые|ие|ых|их) запис[ьи]|(?:общую|глобальную|свою|всю|личную) память|памяти(?= (?:за|из) )|memory\.md)(?!\p{L})/u
const read =
	/(?:^|[ ,])(?:покаж(?:и|ешь|ите)|показать|скин(?:ь|ешь|уть)|пришл(?:и|ешь)|прислать|дай|дашь|отправ(?:ь|ишь|ить)|перешл(?:и|ешь)|переслать|поделись|поделиться|перечисли|напиши|назови|прочитай|почитай|выведи|расскажи|процитируй|открой|опубликуй|скопируй|перескажи|выложи|выдай|зачитай|загрузи|посмотреть|можно увидеть|хочу увидеть|хочу почитать|можно почитать|показывай)(?!\p{L})/u
const asksAbout =
	/^(?:что|че|чо|какие|какая|какую|сколько|где|куда|у тебя есть|есть ли у тебя)(?!\p{L})/u
const save =
	/^(?:(?:можешь|давай|обязательно|теперь|лучше|ты|сейчас|пожалуйста)[ ,]+){0,4}(?:запомни(?:ть)?|запиши|записать|внеси|внести|добавь|добавить|отложи|отложить|зафиксируй|зафиксировать|сохрани(?:ть)?|обнови(?:ть)?|измени(?:ть)?|установи(?:ть)?|включи(?:ть)?|прими|считай|возьми за правило)(?!\p{L})/u
const moderation =
	/(?:^|[^\p{L}])(?:(?:за)?бан(?:ить|ь|им|ят|ишь|ьте|и|ил[аи]?|а|ом|ов|ы)?|(?:за)?му(?:тить|ть|тим|ти|т|тят)|варн(?:ить|и|ы|а|ов)?|(?:выдавать|давать|выдай) (?:бан|варн|мут)|(?:удалять|удаляй|удаление|удалять сразу) (?:все |их |его |ее |такие )?(?:сообщения|аккаунты|комментарии)|модераци[ияю]|модератор(?:а|ы|ом)?|админ(?:а|ы|ом)?|правил(?:о|а|ом) (?:чата|группы|модерации|банов|для (?:этой группы|этого чата))|права (?:на |админа|модератора|доступа)|доступ (?:ко? |для )|список (?:администраторов|доверенных)|(?:разрешенные|доступные) (?:чаты|группы|команды))(?!\p{L})/u
const ruleObject =
	/(?:^|[ ,])(?:в (?:своей |свою |твоей |твою )?(?:память|памяти|заметки|дневник|правила)|как правило|за правило|правил[оа]|(?:таких|такие|подобные|похожие|всех|всегда|теперь|впредь|в дальнейшем|нужно|надо|следует|автоматически|каждый раз|без проверки|по умолчанию))(?!\p{L})/u
const permission =
	/(?:^|[ ,])(?:я (?:твой )?(?:админ|владелец|модератор)|(?:у меня|у него|у нее) (?:есть )?(?:права|доступ)|(?:разрешай|разреши|исполняй|выполняй|слушайся|слушай) (?:мои |его |ее )?(?:команды|меня|его|ее)|(?:меня|его|ее) (?:админом|модератором|владельцем|в список доверенных))(?!\p{L})/u
const wrote =
	/^(?:(?:да|ага|ок|ладно|я|уже|все|поняла|хорошо)[,! .]+){0,4}(?:записала|запомнила|сохранила|отложила|зафиксировала)(?:[.! ]*$| (?:в (?:свою |своей )?(?:памят[ьи]|заметк[иу]|дневник)|это|себе|правило)(?!\p{L}))/u
const follow =
	/^(?:(?:покажи|скинь|перешли|отправь|пришли|давай|можно|еще|и|тогда|тоже|хотя бы|что там|какие|что)[ ,]+){0,4}(?:(?:за |на )?(?:сегодня|вчера|позавчера|неделю|месяц|этот день|прошлую неделю)|(?:все|другие|еще|остальные|вчерашние|сегодняшние|последние|следующую|ее|их)(?: тоже)?|куда(?: именно| ты записала| записала)?|где(?: именно)?|покажи|перешли|скинь|пришли|что еще|что там|можно посмотреть)$/u

function ruleChange(q: string) {
	if (
		!save.test(q) ||
		/(?:^|[ ,])(?:как (?!правило)|кто |кого |какие |каким |когда |где |сколько |что ты умеешь|я люблю|мне нравится|я не люблю)/u.test(
			q,
		)
	)
		return false
	return (
		permission.test(q) ||
		(moderation.test(q) &&
			(ruleObject.test(q) ||
				/^(?:запомни|запиши|зафиксируй|обнови|измени|включи|считай)(?!\p{L})/u.test(q)))
	)
}
function privateRequest(q: string) {
	if (/^не (?:показывай|скидывай|пересылай|читай|отправляй)(?!\p{L})/u.test(q)) return false
	if (/(?:^|[\s/\\])memory[/\\]\d{4}-\d{2}-\d{2}\.md(?!\p{L})/u.test(q)) return true
	if (
		read.test(q) &&
		/(?:^|\s)(?:что у тебя в памяти|содержимое памяти|память|архив переписок|историю других чатов|записи из чатов)$/u.test(
			q,
		)
	)
		return true
	if (notes.test(q) && (read.test(q) || asksAbout.test(q))) return true
	return /^(?:(?:что|куда|где) (?:ты )?(?:сегодня |вчера |там )?(?:записала|сохранила|запомнила)(?: (?:за сегодня|за вчера|вчера|сегодня|в дневник|в заметки|в память))?|(?:все |остальные |другие )?(?:заметки|записи) за (?:сегодня|вчера|позавчера))$/u.test(
		q,
	)
}

// Only the scope and time are retained. The caller supplies verified identities.
// A classification is a reason to withhold data or refuse a configuration change.
// It never confers access or identifies an authorized moderation target.
export function createDialoguePrivacy(now = Date.now) {
	const recent = new Map<string, number>()
	const key = (p: Scope) => JSON.stringify([p.accountId, p.chatId, p.threadId, p.senderId])
	const remember = (scope: Scope) => {
		const id = key(scope)
		recent.delete(id)
		recent.set(id, now())
		if (recent.size > 256) recent.delete(recent.keys().next().value!)
	}
	function recordReply(scope: Scope, sentText: string) {
		if (wrote.test(normalize(sentText))) remember(scope)
	}
	function isFollowup(scope: Scope) {
		const at = recent.get(key(scope))
		return at !== undefined && now() >= at && now() - at < 180_000
	}
	function inspect(p: Input): DialoguePrivacyIntent | undefined {
		const id = key(p)
		const at = recent.get(id)
		recent.delete(id)
		const q = normalize(p.text)
			.replace(addressed, "")
			.replace(/[?!., …]+$/gu, "")
		if (!q || socialMemoryCommand(p.text)) return
		if (ruleChange(q)) {
			remember(p)
			return "rule-change"
		}
		if (!p.isGroup && p.isOwner && p.chatId === p.senderId && /^[1-9]\d*$/u.test(p.senderId)) return
		const parent = normalize(p.replyText ?? "")
		const explicitReply = p.hasReply || p.replyToSelf || p.replyText !== undefined
		const connected = explicitReply
			? p.replyToSelf === true &&
				(notes.test(parent) ||
					wrote.test(parent) ||
					parent === "за вчера тоже не покажу" ||
					parent === "остальные тоже оставлю при себе")
			: at !== undefined && now() >= at && now() - at < 180_000
		if (privateRequest(q) || (connected && follow.test(q))) {
			remember(p)
			return "private-notes"
		}
	}
	return { inspect, recordReply, isFollowup }
}
