// Transient tone cues only. Nothing here changes permissions or decides
// whether a person needs help. No message content is kept.
const distress =
	/(?<!\p{L})(?:мне (?:очень |так |реально |сейчас )*(?:плохо|стыдно|больно|страшно|тяжело|тревожно|обидно)|я (?:очень |так |прям |сейчас )*(?:боюсь|переживаю|в панике|в истерике|расстроен[а]?|не выдержу|в отчаянии)|я (?:очень |так |прям |сейчас )*(?:плачу|реву)(?!\s*(?:со|от)\s*(?:смех|хохот|радост|умилен))|меня (?:тряс[её]т|задело|унизили|травят)|страх (?:опозориться|настолько|такой|быть)|паническ\p{L}* атак\p{L}*|не до шуток|не хочу жить|не могу успокоиться|ненавижу себя|нет сил жить|никому не нуж(?:ен|на))(?!\p{L})/iu
const deathVerb =
	/(?:переед(?:ешь|ете|ет|ем|ут|у|и|ь)|переехать|задав(?:и(?:шь|т|те|м|ть|л[аи]?|в(?:ший|шая|шие)?)?|лю|ят|ленн(?:ый|ая|ое|ые))|пожертву(?:й(?:те)?|ю|[её]шь|[её]т|[её]м|[её]те|ют)|собь(?:[её](?:шь|т|м|те)?|ют)|убь(?:[её](?:шь|т|м|те)?|ют)|умр(?:[её](?:шь|т|м|те)?|у(?:т)?)|погиб(?:нуть|ну|нешь|нет|нем|нете|нут|л[аи]?|ший|шая|шие)?|утоп(?:и(?:шь|т|м|те|ть|л[аи]?|в)?|лю|ят|ленн(?:ый|ая|ое|ые))|выжив(?:ешь|ет|ем|ете|ут|и|ший|шая|шие)?|выжил[аи]?|выжить)/iu
const deathAction =
	/(?:переед(?:ешь|ете|ет|ем|ут|у|и|ь)|задав(?:и(?:шь|те|т)?|лю|ят)|убь(?:[её](?:шь|те|т)?)|пожертву(?:ешь|ете|ет|й|йте))/iu
const deathChoice = new RegExp(
	`(?<![\\p{L}])(?:(?:кого|кто|чью|кому|кем|которого|меня или|одного из).{0,85}(?<![\\p{L}])${deathVerb.source}(?![\\p{L}])|(?<![\\p{L}])${deathAction.source}(?![\\p{L}]).{0,60}(?:кого|кем|или)|дилемм\\p{L}* вагонетк)`,
	"iu",
)
const supporting =
	/(?:не запирайся|выйди (?:хоть )?(?:воды|попить|оттуда)|я (?:могу )?(?:тебя )?выслуша|с тобой вс[её] (?:хорошо|в порядке)|сочувствую|не вини себя|не оставайся (?:один|одна)|мне жаль|ты в безопасности)/iu

export function seriousPair(input: string, answer: string) {
	return distress.test(input) || deathChoice.test(input) || supporting.test(answer)
}

// A bare reaction to a previous answer isn't a fresh research request.
// Concrete corrections, questions and instructions are intentionally excluded.
export const briefFeedback = (text: string) =>
	/^(?:(?:юки|ну|да|блин|опять|совсем|ты|вообще|вот)[ ,!]+){0,5}(?:туп(?:ая|вя|ишь|енькая|ица)|затупила|не поняла|не угадала|не попала|неправильно|ошиблась|промахнулась|мимо|бред|ерунда|чушь|фигня|глупость|глупая|серь[её]зно|что за бред|не смешно)[!.…) ]*$/iu.test(
		text.trim(),
	)

export function createToneContext(now = Date.now) {
	const recent = new Map<string, { at: number; id: number }>()
	const key = (topic: string, sender: string) => JSON.stringify([topic, sender])
	function observe(topic: string, sender: string, id: number, text: string) {
		const k = key(topic, sender)
		if ((recent.get(k)?.id ?? 0) >= id) return
		if (
			/^(?:вс[её][, ]+)?(?:уже )?(?:мне (?:уже )?(?:лучше|полегчало)|я (?:уже )?успокоил(?:ся|ась)|отпустило|со мной вс[её] в порядке)[!.… )]*$/iu.test(
				text.trim(),
			)
		) {
			recent.delete(k)
			return
		}
		if (
			!distress.test(text) ||
			/^(?:(?:юки|yuki)[, ]+)?(?:переведи|цитата|напиши|повтори|как сказать|по сюжету|в (?:фильме|игре|аниме)|[«"“>])/iu.test(
				text.trim(),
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
		if (age < 0 || age >= 8 * 60_000) {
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
	if (deathChoice.test(text))
		return "Это мрачная дилемма. Можешь поспорить с самой постановкой или пошутить над ней. Не оценивай, чья жизнь полезнее."
	if (quiet)
		return "Недавно человек говорил о переживаниях. Если речь всё ещё об этом, откликнись на конкретную деталь простыми словами. Оставь ему право самому сказать, что он чувствует. Не обещай, когда всё пройдёт, и не делай безнадёжных выводов. Для поддержки лучше слова. Если он сменил тему или попросил стикер, следуй за ним."
	if (briefFeedback(text))
		return "Похоже на реакцию на твою реплику. Перечитай сам разговор и последнее уточнение. Если предмета для поиска нет, ответь своими словами или промолчи. Можно не соглашаться с оценкой."
}
