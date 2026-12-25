// Only the closing thought can leave a question open. A quote, command or a
// URL's query string must not invite the next speaker into a conversation.
function lastThought(text: string): string {
	const trimmed = text
		.trim()
		.replace(/\x60{3}[\s\S]*?(?:\x60{3}|$)/gu, " ")
		.replace(/\x60[^\x60\n]*\x60/gu, " ")
		.trim()
	if (!trimmed) return ""
	let line = trimmed.slice(trimmed.lastIndexOf("\n") + 1).trim()
	if (/^[>/"«“„‘'\x60]/u.test(line)) return ""
	// A question mark attached to a trailing URL belongs to the link, not the sentence.
	const urlEndsQuestion = /(?:https?:\/\/|tg:\/\/|t\.me\/|www\.)[^\s<>"«»—–]*\?$/iu.test(line)
	line = line
		.replace(/(?:https?:\/\/|tg:\/\/|t\.me\/|www\.)[^\s<>"«»—–]*/giu, " ")
		.replace(/\s+/gu, " ")
		.trim()
	if (!line || (urlEndsQuestion && !/[?？]/u.test(line)) || !/[\p{L}\p{N}]/u.test(line)) return ""
	const last =
		line
			.split(/[.!?…！？]\s+/u)
			.at(-1)
			?.trim() ?? ""
	if (/^[>/"«“„‘'\x60]|(?:сказал[аи]?|спросил[аи]?|написал[аи]?)[ :]+[«"“„‘']/iu.test(last))
		return ""
	return last
		.toLowerCase()
		.replace(/ё/g, "е")
		.replace(/\s+/gu, " ")
		.replace(/[\s)]+$/u, "")
}

function conversationalCore(line: string): string {
	return line
		.replace(/[,!?？.]+$/u, "")
		.replace(/,\s*/gu, " ")
		.trim()
		.replace(/^(?:(?:а|и|ну|так|ой) +){1,2}/u, "")
}

const clarification =
	/^(?:(?:это )?ты |это )?(?:(?:про |о )(?:что|чем|кого|ком|какое время|какой момент)|в (?:какое время|каком смысле|смысле)|какое время|всм|за какое время|с какого (?:времени|момента)|(?:что|чо|че|шо|кого|где|когда|какое время) именно|(?:что|чо|че|шо) (?:ты )?(?:имел[а]?|имеешь) в виду)(?: именно| то)?$/u

/** Match clarification fragments, not a fully specified new question about the clock. */
export function isClarification(text: string): boolean {
	return clarification.test(conversationalCore(lastThought(text)))
}

const questionWord =
	/^(?:что|чо|че|шо|как|где|куда|откуда|почему|зачем|когда|кто|кого|кому|кем|чем|сколько|скока|скок|како[йме]|какого|какая|какие|какую|каких|который|чей|чья|чье|чьи|почем|what|how|why|where|when|who)(?: |$)/u
const exclamation =
	/^(?:как (?:же|будто|бы|раз|всегда|обычно|классно|здорово|хорошо|красиво|мило|жаль|мне нравится|я люблю)|что (?:ж|же делать|за прелесть|за милота|за бред)|кто (?:бы мог подумать|знает|ж его знает)|куда уж|какая (?:же|прелесть|милота|красота)|какой (?:же|милый|красивый|кошмар))(?= |$)/u
const liParticle = /(?<!\p{L})ли(?!\p{L})/u
const liIdiom = /(?<!\p{L})(?:вряд|едва|чуть|то)\s+ли(?!\p{L})/u
const statementLike =
	/^(?:как\s+(?:я|он|она|мы|вы|они)(?!\p{L})|когда\s+(?:я|ты|он|она|мы|вы|они)(?!\p{L})|как\s+(?:только|будто)(?!\p{L})|сколько\s+можно(?!\p{L})|(?:почему|зачем)\s+это(?!\p{L})|(?:что|чо|че|чё|шо)\s+за\s+(?:фигн\p{L}*|дел[ао]|хрень|ерунд\p{L}*|бред\p{L}*|милот\p{L}*|прелест\p{L}*|ужас\p{L}*|кошмар\p{L}*)(?:\s|$)|(?:ты|вы)\s+кто$)/iu
const explicitQuestion =
	/^(?:(?:ты|вы)\s+(?:бот|ии|иишка|нейросеть|нейронка|человек|робот)(?!\p{L})|(?:тебе|вам)\s+(?:нравится|нравятся|понравилось|понравилась|понравились|интересно|интересны)(?!\p{L})|у\s+(?:тебя|вас)\s+(?:вс[её]|все)\s+(?:хорошо|нормально|в порядке|ок|норм)(?!\p{L})|(?:кто(?:-нибудь|-то|-либо))\s+(?:знает|слышал|видел|помнит|понимает|может|умеет|подскажет|посоветует|ответит)(?!\p{L})|(?:what'?s|whats|what\s+is)\s+up\b|(?:can|could|would|will)\s+you\s+(?:help|show|tell|explain|give|check|find|send|look)\b)/iu
const englishQuestion = /^(?:what|how|why|where|when|who)(?: |$)/u
const verbLike =
	/^(?:[а-яё]{2,}(?:ть|ти|чь|ться|тся|л[аи]?|ла|ло|ли|ел|ала|али|ил|ила|или|ела|ели|ает|яет|ует|ирует|еет|ешь|ёшь|ишь|ете|ите|ет|ёт|ит|ем|им|ут|ют|ат|ят|ся|сь|ю|у))$/u
const secondPerson = /(?:^|\s)(?:ты|вы|тебе|тебя|тобой|вас|вам|вами)(?=\s|$)/u
const recommendationRequest =
	/(?:^|[,!\n.]\s*|^\s*(?:ребят[а]?|народ|друзья|привет|юки)\s+)(?:(?:вы|ты|мне|кто[- ]нибудь|пожалуйста)\s+){0,2}(?:(?:(?:можете|можешь|можно|не могли бы)\s+(?:(?:вы|мне|кто[- ]нибудь|плиз|пожалуйста)\s+){0,2}(?:порекомендовать|посоветовать|подсказать|объяснить|помочь|подобрать)|(?:посоветуйте|порекомендуйте|порекомендуете|подскажете|подскажите|подскажет)|(?<!\p{L})(?:кто[- ]нибудь|кто)\s+может\s+(?:(?:вы|мне|плиз|пожалуйста)\s+){0,2}(?:порекомендовать|посоветовать|подсказать|объяснить|помочь|подобрать|порекомендует|посоветует|подскажет|объяснит|поможет|подбер[её]т)(?!\p{L})|(?<!\p{L})может\s+(?:(?:вы|мне|плиз|пожалуйста)\s+){0,2}(?:кто[- ]нибудь|кто)\s+(?:порекомендовать|посоветовать|подсказать|объяснить|помочь|подобрать|порекомендует|посоветует|подскажет|объяснит|поможет|подбер[её]т)(?!\p{L})))(?=\s|[,!?.]|$)/iu

/** A conservative conversational signal. It never grants mention or command privileges. */
export function isQuestion(text: string): boolean {
	const line = lastThought(text)
	if (!line) return false
	// A recommendation request may start after a greeting and end in a
	// second line giving an example. A cancellation still closes the request.
	if (
		text.length <= 600 &&
		!/^(?:>|\/)|[\x60]|(?:сказал[аи]?|спросил[аи]?|написал[аи]?)[ ,:]+|(?:не надо|наш[её]л|нашла|разобрал(?:ся|ась|ись)|отмена|передумал|забей|уже вижу)/imu.test(
			text,
		) &&
		recommendationRequest.test(text.trim())
	)
		return true
	// Acknowledging a ping ("м?") doesn't ask the caller for information.
	if (/^(?:м+|мя+у+|мя+|мур+|угу|а)[?？! .]*$/u.test(line)) return false
	if (/[?？][?!！？.]*$/u.test(line)) return true
	if (
		line.length > 150 ||
		/[!！.。…]$/u.test(line) ||
		/["«»“”„‘’\x60]|(?:^|\s)'|'(?=\s|$)/u.test(line)
	)
		return false
	const core = conversationalCore(line)
	if (
		/^(?:(?:это|ты|он[ао]?)\s+)?(?:ии|иишка|бот|нейросеть|человек)\s+или\s+(?:нет|бот|ии|человек)$/iu.test(
			core,
		)
	)
		return true
	if (
		/^(?:кто[- ](?:нибудь|то) )?(?:(?:вы|ты|мне|можете|можешь) )?(?:посовету(?:й(?:те)?|е(?:те|шь))|порекоменду(?:й(?:те)?|е(?:те|шь))|подскаж(?:и(?:те)?|ете|ешь|ет)|объясни(?:те)?|помоги(?:те)?)(?: |$)/u.test(
			core,
		)
	)
		return true
	// A short lead-in often precedes the actual question, especially without punctuation.
	if (
		/^(?:если (?:выбирать|взять|говорить|сравнивать|брать|посмотреть)|из всех|среди всех|по твоему мнению|как думаешь|подскажи|скажи)(?: [\p{L}\d-]+){0,8} (?:како[йме]|какая|какую|какие|кто|что|когда|почему|сколько|где|чем|как)(?: |$)/u.test(
			core,
		)
	)
		return true
	if (!core || core.split(" ").length > 14 || exclamation.test(core)) return false
	if (statementLike.test(core)) return false
	if (explicitQuestion.test(core)) return true
	if (clarification.test(core) || /^(?:а|и) (?:ты|вы|у тебя|у вас)$/u.test(line)) return true
	if (liParticle.test(core) && !liIdiom.test(core)) return true
	const clause = core.replace(
		/^(?:ты|вы|у тебя|у вас|тебе|вам|это|в|во|на|за|с|из|про|от|к|по) /u,
		"",
	)
	if (!questionWord.test(clause)) return false
	const tokens = clause.split(" ")
	const rest = tokens.slice(1)
	if (rest.length === 0) return true
	if (core.split(" ").length <= 2 || englishQuestion.test(clause)) return true
	const first = tokens[0]
	if (
		rest[0] === "за" &&
		(first === "что" || first === "чо" || first === "че" || first === "чё" || first === "шо") &&
		rest.length >= 2
	)
		return true
	if (
		(first === "что" || first === "чо" || first === "че" || first === "чё" || first === "шо") &&
		/^(?:там|тут|с|со|по|про|у|на|в|за|о|об|из|от|к|для|без|при|над|под)$/u.test(rest[0] ?? "") &&
		rest.length >= 2
	)
		return true
	if (secondPerson.test(core)) return true
	const next = rest[0] ?? ""
	return verbLike.test(next) || /(?:ешь|ёшь|ишь|ете|ите)$/u.test(next)
}

/** Yuki's own delivered reply counts as a question only with a trailing question mark. */
export function asksQuestion(text: string): boolean {
	const line = lastThought(text)
	if (!line || /^(?:м+|мя+у+|мя+|мур+|угу|а)[?？! .]*$/u.test(line)) return false
	return /[?？][?!！？.)\s]*$/u.test(line)
}
