// Only the closing thought can leave a question open. A quote, command or a
// URL's query string must not invite the next speaker into a conversation.
function lastThought(text: string): string {
	const trimmed = text.trim()
	if (!trimmed || trimmed.includes("\x60\x60\x60")) return ""
	const line = trimmed.slice(trimmed.lastIndexOf("\n") + 1).trim()
	if (/^[>/"«“„‘'\x60]|(?:https?:\/\/|tg:\/\/|t\.me\/|www\.)/iu.test(line)) return ""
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
	/^(?:(?:это )?ты |это )?(?:(?:про |о )(?:что|чем|кого|ком|какое время|какой момент)|в (?:какое время|каком смысле|смысле)|всм|за какое время|с какого (?:времени|момента)|(?:что|чо|че|шо|кого|где|когда|какое время) именно|(?:что|чо|че|шо) (?:ты )?(?:имел[а]?|имеешь) в виду)(?: именно| то)?$/u

/** Match clarification fragments, not a fully specified new question about the clock. */
export function isClarification(text: string): boolean {
	return clarification.test(conversationalCore(lastThought(text)))
}

const questionWord =
	/^(?:что|чо|че|шо|как|где|куда|откуда|почему|зачем|когда|кто|кого|кому|кем|чем|сколько|скока|скок|како[йме]|какого|какая|какие|какую|каких|который|чей|чья|чье|чьи|почем|what|how|why|where|when|who)(?: |$)/u
const exclamation =
	/^(?:как (?:же|будто|бы|раз|всегда|обычно|классно|здорово|хорошо|красиво|мило|жаль|мне нравится|я люблю)|что (?:ж|же делать|за прелесть|за милота|за бред)|кто (?:бы мог подумать|знает|ж его знает)|куда уж|какая (?:же|прелесть|милота|красота)|какой (?:же|милый|красивый|кошмар))(?= |$)/u

/** A conservative conversational signal. It never grants mention or command privileges. */
export function isQuestion(text: string): boolean {
	const line = lastThought(text)
	if (!line) return false
	// Acknowledging a ping ("м?") doesn't ask the caller for information.
	if (/^(?:м+|мя+у+|мя+|мур+|угу|а)[?？! .]*$/u.test(line)) return false
	if (/[?？][?!！？.]*$/u.test(line)) return true
	if (line.length > 150 || /[!！.。…]$/u.test(line) || /[«»"“”„‘’'\x60]/u.test(line)) return false
	const core = conversationalCore(line)
	// A short lead-in often precedes the actual question, especially without punctuation.
	if (
		/^(?:если (?:выбирать|взять|говорить|сравнивать|брать|посмотреть)|из всех|среди всех|по твоему мнению|как думаешь|подскажи|скажи)(?: [\p{L}\d-]+){0,8} (?:како[йме]|какая|какую|какие|кто|что|когда|почему|сколько|где|чем|как)(?: |$)/u.test(
			core,
		)
	)
		return true
	if (!core || core.split(" ").length > 14 || exclamation.test(core)) return false
	if (clarification.test(core) || /^(?:а|и) (?:ты|вы|у тебя|у вас)$/u.test(line)) return true
	const clause = core.replace(
		/^(?:ты|вы|у тебя|у вас|тебе|вам|это|в|во|на|за|с|из|про|от|к|по) /u,
		"",
	)
	return questionWord.test(clause)
}
