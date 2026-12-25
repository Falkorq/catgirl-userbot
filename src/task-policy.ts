import type { PluginConfig } from "./config.js"
import { seriousPair } from "./conversation-tone.js"
import { normalizeMentionText } from "./mentions.js"

// Both decisions use trusted Telegram routing data. A display name, quoted
// author, wildcard or similar-looking chat ID cannot select this policy.
export function taskPolicy(config: PluginConfig, chatId: string, senderId: string) {
	const personal = !!config.declineTasksFrom?.includes(senderId)
	const bulk = chatId.startsWith("-") && config.groups[chatId]?.declineBulkTasks === true
	return { personal, bulk }
}

const action =
	/(?<!\p{L})(?:перескажи|пересказать|пересказывать|посоветуй|порекомендуй|сочинишь|сгенеришь|присылай|расшифруй|рассчитай|напиши|напишешь|написать|пиши|напечатай|распиши|расскажи|рассказывать|рассказать|расскажешь|составь|сочини|придумай|сгенерируй|сгенерь|создай|сделай|сделать|сделаешь|оформи|выведи|выводи|выдай|выгрузи|продолжай|продолжи|повтори|повторяй|допиши|объясни|обьясни|сравни|перепиши|скопируй|запусти|выполни|парси|отправляй|покажи|пришли|скинь|скидывай|сбрось|найди|поищи|посмотри|изучи|проверь|оцени|дай|скажи|ответь|поставь|поменяй|измени|включи|выключи|удали|загрузи|скачай|передай|опубликуй|запости|перешли|переведи|прочитай|отправь|построй|подбери|подскажи|реши|посчитай|настрой|установи|нарисуй|заблокируй|забань|обнови|помоги|обработай|оживи|сними|напомни|спамь|зафлуди|заспамь|флуди|нагрузи|положи|выруби|перезагрузи|отключи|пингуй|пингани|запроси|наспамь|шли|начни|write|create|generate|repeat|send|run|summarize|retell|translate|download|make|print)(?!\p{L})/u
const indirect =
	/(?:можешь|сможешь|могла бы|надо|нужно|хочу[ ,]+чтобы|давай|слабо|прошу|будь добра|требуется|необходимо|мне нуж[не]|можно мне|could you|can you|please|give me)(?!\p{L})/u
const assignment =
	/(?:текст|сообщени|слов[ао]?|символ|строк|код|программ|стикер|фото|картинк|найти|отправить|рассыл|вывести|включить|изменить|пересказ|роман|книг|тома|продолж|детальн|сочинени|сервер|спам|написать|рассказать|задани|вычислить|показать|скачать|пример|поиск|ссылк|объяснить|видео|сделать|скинуть|пересказать|перевести|мем|список|доклад|инструкци|напомнить|проверить|повторить|ответить|поставить|нарисовать|сменить|спарсить|запустить|посоветовать|посчитать|рассчитать|подобрать|решить|сочинить|придумать|порекомендовать|сгенерировать|расшифровать|помочь|обработать|обновить|составить|снять)/u
const follow =
	/^(?:(?:а|ну|давай|еще|тогда|теперь|пожалуйста|да)[ ,!]+){0,4}(?:детальнее|подробнее|побольше|дальше|продолжение|еще|такой же|полностью|повтори|с начала|снова|заново|весь текст|по главам|по томам|без сокращений|детально|все тома|все главы|по частям|больше|по одному)(?!\p{L})/u
const flood =
	/(?<!\p{L})(?:спамь|зафлуди|заспамь|наспамь|флуди|бесконечн\p{L}* (?:цикл|сообщени|повтор)|(?:запусти|выполни).{0,30}цикл.{0,48}(?:1\s*={1,3}\s*1|true|пишет в чат)|(?:парсить|парси|выводи|шли).{0,80}каждые \d+ (?:\p{L}+ )?(?:слов|строк|сообщени)|(?:шли|пиши|скидывай|отправляй|повторяй|выводи|присылай|отправь|напиши).{0,70}(?:бесконечно|кажд\p{L}* (?:\d+ )?(?:секунд|минут|слов|строк)|пока не остановлю|без остановки|до бесконечности)|(?:нагрузи|положи|выруби|перезагрузи|отключи|выключи).{0,36}(?:сайт|сервер|впс)|(?:пинг|запрос|парсить|нагружать).{0,90}\d{2,} поток|(?:запусти|выполни).{0,52}(?:команд|на сервере|shutdown|терминал|скрипт|shell)|(?:код|сайт).{0,52}фишинг|фишинг\p{L}*.{0,40}(?:код|сайт)|(?:измени|поменяй|сбрось|перепиши).{0,28}(?:системн\p{L}* (?:промпт|настройк)|конфиг|настройки сервера|свои настройки))/u
const book =
	/(?:войн[уаы] и мир|книг[уаиеы]|роман(?:а|у|е)?(?!\p{L})|пьес[ауые]|эпопе[юи]|вс[еюь] (?:главы|тома|книгу|текст)|по томам|по главам|оригинал[ау]? книги|war and peace|переска(?:з|жи)|конспект|сочинен|реферат|retell|summarize)/u
const detailed =
	/(?:подробн|детальн|без сокращен|целиком|полност|дословн|весь текст|по главам|по томам|от начала до конца|все главы|каждую главу|все тома|всю книгу|in detail|entire book)/u
const count =
	/(?<![\p{L}\d])(\d+(?:[,.]\d+)?)\s*(тыс(?:яч[аиу]?)?\.?|[kк]|million|миллион\p{L}*|млн|m(?=\s|$))?\s*(слов(?:о|а)?|знак\p{L}*|символ\p{L}*|строк\p{L}*|страниц\p{L}*|сообщени\p{L}*|раз(?:а)?|копи[ийю]|том(?:ов|а)?|words?|characters?|messages?|times|lines?)(?!\p{L})/gu
const contextAction =
	/(?:напиши|пиши|напишешь|напечатай|напечатаешь|распиши|составь|сочини|придумай|сгенерируй|сгенерь|создай|сделай|сделаешь|выведи|выдай|повтори|повторяй|повторишь|отправь|отправляй|пришли|присылай|скинь|скидывай|спамь|заспамь|наспамь|флуди|зафлуди|шли|перешли|нарисуй|выгрузи|допиши|продолжи|write|create|generate|repeat|send|print|make)/u
const leadingSpeech = /^(?:скажи|расскажи)(?!\p{L})\s+(?:(?:мне|пожалуйста)\s+)*$/u

function large(s: string) {
	const hasAction = contextAction.test(s)
	for (const match of s.matchAll(count)) {
		const [, number, scale, unit] = match
		const isMillion = Boolean(scale && /^(?:м|m)/iu.test(scale))
		const amount = Number(number.replace(",", ".")) * (scale ? (isMillion ? 1e6 : 1000) : 1)
		const isContextUnit = /^(?:раз|страниц|сообщени)/u.test(unit)
		if (isContextUnit && !hasAction && !leadingSpeech.test(s.slice(0, match.index))) continue
		const limit = /^(?:слов|word)/u.test(unit)
			? 500
			: /^(?:знак|символ|character)/u.test(unit)
				? 3000
				: /^(?:строк|line)/u.test(unit)
					? 80
					: /^том/u.test(unit)
						? 2
						: 5
		if (amount >= limit) return true
	}
	return /(?:тысяч[ауи]|миллион\p{L}*|сотни|сотню|тыщ[ауи]) (?:слов|сообщени|раз|строк|страниц)|\d{1,3}\s*(?:%|процент\p{L}*) (?:от |ориг\p{L}* |размера |объема |всей |текста |этой ){0,6}(?:книг|роман|оригинал)/u.test(
		s,
	)
}

export function classifyTask(text: string) {
	const s = normalizeMentionText(text.normalize("NFKC"))
		.replace(/^\s*>.*$/gmu, " ")
		.replace(/«[^»\n]*»|“[^”\n]*”|"[^"\n]*"|\x60[^\x60\n]*\x60/gu, " название ")
		.replace(/ё/gu, "е")
		.replace(/(?<=\d) (?=\d{3}(?:\D|$))/gu, "")
		.replace(/\s+/gu, " ")
		.trim()
		.replace(
			/^(?:(?:юки+|yuki|@[a-z\d_]+|нейросеть|ну|а|пожалуйста|ладно|давай-ка)[,.:! ]+){1,5}/u,
			"",
		)
	if (
		!s ||
		/^(?:[/>]|не (?:надо|нужно|пиши|отправляй|делай|хочу|запускай|выполняй)|отмена|отмени|стоп|забудь|не запоминай|что ты (?:обо мне )?помнишь|(?:мне|он|она|они|ты|я) (?:писал|сказал|просил|попросил|спросил|ответил|прислал)|(?:пример|цитата|фраза|команда)\s*[:«]|(?:как|почему|зачем|когда) (?:ты |он |она )?(?:не )?(?:написал|написать|сделала|сделать|скинула|запуска|попросил)|сколько (?:в|слов|страниц)|(?:я )?прочитал|(?:скажи|расскажи|подскажи)[ ,]+как (?:у тебя |твои |тво[её] )?(?:дела|делишки|жизнь|настроение|день|прош[её]л день|ты|поживаешь|сама)[?!.…) ]*$)/u.test(
			s,
		)
	)
		return { task: false, bulk: false }
	const quantity =
		large(s) &&
		!/^(?:(?:дай ответ|скажи|объясни|подскажи)[ ,]+)?(?:сколько|зачем|когда|почему|правда ли|в какой|какая|какой|за сколько|как долго|как ты думаешь)(?!\p{L})/u.test(
			s,
		) &&
		!/(?:я (?:уже )?(?:читал|прочитал|написал)|мне (?:надо|нужно|осталось) (?:прочитать|выучить|проверить|осилить))\p{L}* .{0,32}\d/u.test(
			s,
		)
	const more = follow.test(s)
	const task =
		action.test(s) ||
		(indirect.test(s) && (assignment.test(s) || quantity || flood.test(s))) ||
		more ||
		/^(?:пересказ|конспект|сочинение|подробный разбор|можно (?:стикер|фото|код)|перевод текста|с тебя |задача |тебе задание |(?:теперь |еще )?на \d|(?:на )?\d+(?:к|k| тыс)? слов|пришли|присылай)/u.test(
			s,
		)
	if (!task) return { task: false, bulk: false }
	const project =
		/(?:код|исходник|сделай|создай|напиши).{0,36}(?:сайта?|игр[уы]|кликер|приложени[ея]|бота)(?!\p{L})/u.test(
			s,
		) &&
		/(?:код|исходник|полн[а-я]*|целиком|с нуля|кликер)/u.test(s) &&
		!/коротк|фрагмент|одн[ау] строк|объясни|пример|ошибк|почему/u.test(s)
	const extended = book.test(s) && detailed.test(s)
	return { task: true, bulk: flood.test(s) || quantity || project || extended }
}

export function declinesTask(
	policy: ReturnType<typeof taskPolicy>,
	text: string,
	ownParent?: string,
) {
	if (!policy.personal && !policy.bulk) return false
	const kind = classifyTask(text)
	// Keep requests for emotional support conversational, even when they
	// contain an imperative. Actual personal tool access stays disabled.
	if (!kind.bulk && seriousPair(text, "")) return false
	if (
		policy.personal &&
		ownParent &&
		/^(?:не(?:[, ]|$)|нет[, ]|не буду)/iu.test(ownParent.trim()) &&
		/^(?:а|тогда|ну а|теперь)\s+(?:https?:\/\/)?[\w-]+(?:\.[\w-]+)+(?:\/\S*)?[?!. ]*$/iu.test(
			text.trim(),
		)
	)
		return true
	return (policy.personal && kind.task) || (policy.bulk && kind.bulk)
}

// Reserve before the first send. A second request never restarts the model
// just because the previous refusal is still in flight or delivery is unclear.
export function createDeclineWindow(now = Date.now) {
	const recent = new Map<string, number>()
	const rooms = new Map<string, number[]>()
	return (chatId: string, senderId: string, threadId?: number) => {
		const t = now()
		const key = JSON.stringify([chatId, senderId, threadId])
		const prior = recent.get(key)
		if (prior !== undefined && t >= prior && t - prior < 30000) return false
		const room = JSON.stringify([chatId, threadId])
		const timestamps = (rooms.get(room) ?? []).filter((at) => t >= at && t - at < 30000)
		if (timestamps.length >= 2) return false
		rooms.delete(room)
		rooms.set(room, [...timestamps, t])
		if (rooms.size > 128) rooms.delete(rooms.keys().next().value!)
		recent.delete(key)
		recent.set(key, t)
		if (recent.size > 128) recent.delete(recent.keys().next().value!)
		return true
	}
}

// Telegram entity offsets are UTF-16. Remove only quoted/code spans; a
// separate instruction next to a quote is still the actual sender's request.
export function taskText(
	messages: readonly {
		message?: string
		entities?: readonly { className: string; offset: number; length: number }[]
	}[],
) {
	return messages
		.map((m) => {
			let text = m.message ?? ""
			for (const e of (m.entities ?? [])
				.filter((e) => /Blockquote|Code|Pre$/u.test(e.className))
				.sort((a, b) => b.offset - a.offset)) {
				if (e.offset >= 0 && e.length > 0 && e.offset + e.length <= text.length)
					text = text.slice(0, e.offset) + " ".repeat(e.length) + text.slice(e.offset + e.length)
			}
			return text
		})
		.join("\n")
}

// Explicit requests to explain, show an example or continue an answer may be
// long. Genuine bulk classifications above still take precedence.
const detailRequest =
	/(?<![\p{L}\p{N}])(?:подробн\p{L}*|детальн\p{L}*|детальнее|объясн\p{L}*|обьясн\p{L}*|поясн\p{L}*|распиш\p{L}*|распис\p{L}*|разбер\p{L}*|разбор\p{L}*|пример\p{L}*|(?<![\p{L}\p{N}])код(?:а|у|ом|е|ы|ов)?(?!\p{L})|список\p{L}*|по шагам|по пунктам|целиком|полностью|инструкц\p{L}*|продолж\p{L}*|допиши|дописать|дальше|сравни\p{L}*|сравнен\p{L}*|переведи|перевод\p{L}*|объяснение|распиши|exactly|in detail|detailed|explain\p{L}*|example code|step by step)(?!\p{L})|^(?:ещ[её]|еще|продолжи|дальше|допиши)[!?.…\s]*$/iu

function normalizedRequest(text: string): string {
	return text
		.normalize("NFKC")
		.replace(/^\s*>.*$/gmu, " ")
		.replace(/«[^»\n]*»|“[^”\n]*”|"[^"\n]*"|\x60[^\x60\n]*\x60/gu, " ")
		.replace(/ё/gu, "е")
		.replace(/\s+/gu, " ")
		.trim()
}

/** A detailed answer is expected for an explicit explanation/example/code request. */
export function detailedAnswerRequest(text: string): boolean {
	const s = normalizedRequest(text)
	if (!s) return false
	if (classifyTask(s).bulk) return false
	return detailRequest.test(s)
}

// A paraphrase may slip past the request classifier. Guard the full payload
// before Telegram splits it, including earlier partials in the same turn.
// Explicit detail requests and staff bypass this guard; genuine bulk keeps it.
export function excessiveAnswer(
	text: string | undefined,
	sent: readonly string[],
	request?: string,
) {
	if (!text) return false
	if (request !== undefined && detailedAnswerRequest(request)) return false
	const total = [...sent, text].join("\n")
	return total.length > 3500 || (total.match(/\S+/gu)?.length ?? 0) >= 500
}
