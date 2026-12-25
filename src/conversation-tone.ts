// Transient tone cues only. Nothing here changes permissions or decides
// whether a person needs help. No message content is kept.
const directDistress =
	/(?<!\p{L})(?:мне (?:очень |так |прям |реально |сейчас |ужасно )*(?:плохо|стыдно|страшно|тяжело|тревожно)|я (?:очень |так |прям |реально |сейчас |уже )*(?:в панике|в истерике|расстроен[а]?|в отчаянии)|я (?:очень |так |прям |сейчас )*(?:плачу|реву)(?!\s*(?:со|от)\s*(?:смех|хохот|радост|умилен))|меня (?:тряс[её]т|задело|унизили|травят)|страх (?:опозориться|настолько|такой|быть)|паническ\p{L}* атак\p{L}*|не до шуток|не хочу жить|не могу успокоиться|ненавижу себя|нет сил жить|никому не нуж(?:ен|на))(?!\p{L})/iu
const eventWorry =
	/(?<!\p{L})я (?:очень |так |прям |реально |сейчас |сильно )*(?:переживаю|боюсь)(?!\p{L})(?![ \t,]+(?:за|о|об|из-за|насч[её]т|по|что|чтобы|как|когда|успею|успеет|успеют|смогу|сможет|получится|ли)(?!\p{L}))/iu
const standaloneBreakdown =
	/(?<!\p{L})я (?:очень |так |прям |реально |сейчас |уже |больше )*не выдержу(?=$|[!?.…,;:)])/iu
const distressText = (text: string) =>
	directDistress.test(text) || eventWorry.test(text) || standaloneBreakdown.test(text)
const deathVerb =
	/(?:переед(?:ешь|ете|ет|ем|ут|у|и|ь)|переехать|задав(?:и(?:шь|т|те|м|ть|л[аи]?|в(?:ший|шая|шие)?)?|лю|ят|ленн(?:ый|ая|ое|ые))|пожертву(?:й(?:те)?|ю|[её]шь|[её]т|[её]м|[её]те|ют|ешь|ете|ем|ет)|собь(?:[её](?:шь|т|м|те)?|ют)|убь(?:[её](?:шь|т|м|те)?|ют)|умр(?:[её](?:шь|т|м|те)?|у(?:т)?)|погиб(?:нуть|ну|нешь|нет|нем|нете|нут|л[аи]?|ший|шая|шие)?|утоп(?:и(?:шь|т|м|те|ть|л[аи]?|в)?|лю|ят|ленн(?:ый|ая|ое|ые))|выжив(?:ешь|ет|ем|ете|ут|и|ший|шая|шие)?|выжил[аи]?|выжить)/iu
const deathAction =
	/(?:переед(?:ешь|ете|ет|ем|ут|у|и|ь)|задав(?:и(?:шь|те|т)?|лю|ят)|убь(?:[её](?:шь|те|т)?)|пожертву(?:ешь|ете|ет|й|йте))/iu
const trolleyDilemma =
	/(?:дилемм\p{L}*\s+(?:с\s+)?вагонетк|проблем\p{L}*\s+(?:с\s+)?вагонетк|trolley problem)/iu
const personalAlternative =
	/(?<!\p{L})(?:меня|тебя|нас|вас)\s+или(?!\p{L})|(?<![\p{L}])(?:(?:я|ты|мы|вы)\s+или\s+(?:я|ты|мы|вы|он|она|они|оно|его|ее|её|их|нас|вас)|(?:он|она|они|оно|его|ее|её|их)\s+или\s+(?:я|ты|мы|вы|он|она|они|оно|его|ее|её|их))|(?<![\p{L}])(?:кто из нас|кого из нас|кто из вас|кого из вас)(?!\p{L})/iu
const secondPersonChoice =
	/(?:^|[^\p{L}])(?:кем|кого|кому|кто)\s+(?:(?:ты|вы)\s+)?(?:переед|пожертв|убь[её]|умр[её]|задав|утоп|выжив|погибн)\p{L}*(?:ешь|ете|ишь|ите)(?!\p{L})|(?:^|[^\p{L}])(?:ты|вы)\s+(?:бы\s+)?(?:кого|кем|кому)(?![\p{L}-])/iu
const choiceInfinitive =
	/(?<!\p{L})(?:кого|кем|кому|чью|которого)\s+(?:переехать|задавить|пожертвовать|убить|сбить|утопить|прикончить)(?!\p{L})/iu
function isDeathDilemma(text: string) {
	if (trolleyDilemma.test(text)) return true
	if (!deathVerb.test(text) && !deathAction.test(text)) return false
	if (personalAlternative.test(text)) return true
	if (secondPersonChoice.test(text)) return true
	if (choiceInfinitive.test(text)) return true
	return false
}
const supporting =
	/(?:не запирайся|выйди (?:хоть )?(?:воды|попить|оттуда)|я (?:могу )?(?:тебя )?выслуша|с тобой вс[её] (?:хорошо|в порядке)|сочувствую|не вини себя|не оставайся (?:один|одна)|мне жаль|ты в безопасности)/iu

export function seriousPair(input: string, answer: string) {
	return distressText(input) || isDeathDilemma(input) || supporting.test(answer)
}

// A bare reaction to a previous answer isn't a fresh research request.
// Concrete corrections, questions and instructions are intentionally excluded.
export const briefFeedback = (text: string) =>
	/^(?:(?:юки|ну|да|блин|опять|совсем|ты|вообще|вот)[ ,!]+){0,5}(?:туп(?:ая|вя|ишь|енькая|ица)|затупила|не поняла|не угадала|не попала|неправильно|ошиблась|промахнулась|мимо|бред|ерунда|чушь|фигня|глупость|глупая|серь[её]зно|что за бред|не смешно)[!.…) ]*$/iu.test(
		text.trim(),
	)

const resetLaughter =
	/(?:^|[^\p{L}])(?:ахах\p{L}*|хаха\p{L}*|хах\p{L}*|хех\p{L}*|хихи\p{L}*|пхах\p{L}*|ржу|лол|кек|😂|🤣|😹|😆)(?!\p{L})/iu
const resetJoke = /(?:^|[^\p{L}])(?:шучу|шутка|смешно|смех\p{L}*)(?!\p{L})/iu
const resetTopicShift =
	/^(?:(?:ладно|ну|ок|хорошо)[, ]+)?(?:кстати|а теперь|теперь|давай(?:те)? (?:о|про)|сменим тему|другой вопрос|хватит об этом|проехали|о другом)(?!\p{L})/iu
function isResetCue(text: string) {
	if (resetLaughter.test(text) || resetTopicShift.test(text)) return true
	const positive = text.replace(
		/(?:^|[^\p{L}])не\s+(?:шучу|шутка|смешно|смех\p{L}*)(?!\p{L})/giu,
		" ",
	)
	return resetJoke.test(positive)
}

export function createToneContext(now = Date.now) {
	const recent = new Map<string, { at: number; id: number }>()
	const key = (topic: string, sender: string) => JSON.stringify([topic, sender])
	const TONE_TTL_MS = 3 * 60_000
	const recovery =
		/^(?:вс[её][, ]+)?(?:уже )?(?:мне (?:уже )?(?:лучше|полегчало)|я (?:уже )?успокоил(?:ся|ась)|отпустило|со мной вс[её] в порядке)[!.… )]*$/iu
	const feelingTopic =
		/(?:чувств|настроен|пережива|плохо|груст|страш|тревог|боль|обид|плач|себя|паник|истер|отчаян|нерв|тяжело|устал)/iu
	function observe(topic: string, sender: string, id: number, text: string) {
		const k = key(topic, sender)
		if ((recent.get(k)?.id ?? 0) >= id) return
		const trimmed = text.trim()
		const distress = distressText(text)
		if (
			recovery.test(trimmed) ||
			isResetCue(trimmed) ||
			(!distress && /[?？][\s.!…]*$/u.test(trimmed) && !feelingTopic.test(trimmed))
		) {
			recent.delete(k)
			return
		}
		if (
			!distress ||
			/^(?:(?:юки|yuki)[, ]+)?(?:переведи|цитата|напиши|повтори|как сказать|по сюжету|в (?:фильме|игре|аниме)|[«"“>])/iu.test(
				trimmed,
			)
		)
			return
		recent.delete(k)
		recent.set(k, { at: now(), id })
		if (recent.size > 192) recent.delete(recent.keys().next().value!)
	}
	function active(topic: string, sender: string, id: number) {
		const k = key(topic, sender),
			hit = recent.get(k)
		if (!hit) return false
		const age = now() - hit.at
		if (age < 0 || age >= TONE_TTL_MS) {
			recent.delete(k)
			return false
		}
		return hit.id <= id
	}
	return {
		observe,
		active,
		forget: (topic: string, sender: string) => recent.delete(key(topic, sender)),
	}
}

export function toneGuidance(text: string, quiet: boolean) {
	if (isDeathDilemma(text))
		return "Это мрачная дилемма. Можешь поспорить с самой постановкой или пошутить над ней. Не оценивай, чья жизнь полезнее."
	if (quiet)
		return "Недавно человек говорил о переживаниях. Если речь всё ещё об этом, откликнись на конкретную деталь простыми словами. Оставь ему право самому сказать, что он чувствует. Не обещай, когда всё пройдёт, и не делай безнадёжных выводов. Для поддержки лучше слова. Если он сменил тему или попросил стикер, следуй за ним."
	if (briefFeedback(text))
		return "Похоже на реакцию на твою реплику. Перечитай сам разговор и последнее уточнение. Если предмета для поиска нет, ответь своими словами или промолчи. Можно не соглашаться с оценкой."
}
