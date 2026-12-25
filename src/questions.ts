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
	if (line.length > 150 || /[!！.。…]$/u.test(line) || /[«»"“”„‘’'\x60]/u.test(line)) return false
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
	if (clarification.test(core) || /^(?:а|и) (?:ты|вы|у тебя|у вас)$/u.test(line)) return true
	if (liParticle.test(core) && !liIdiom.test(core)) return true
	const clause = core.replace(
		/^(?:ты|вы|у тебя|у вас|тебе|вам|это|в|во|на|за|с|из|про|от|к|по) /u,
		"",
	)
	return questionWord.test(clause)
}
