// This gate only asks for a contextual review. It grants no permissions and
// must never be treated as evidence of a violation or an address to Yuki.
const QUOTED = /[«»„“”"‘’`]|(?:^|\n)\s*>|(?:^|\s)'[^'\n]+'/u
const LINK = /(?<![\p{L}\p{N}_])(?:https?:\/\/|www\.|t\.me\/|telegram\.me\/)\S+/gu
const HANDLE = /(?:^| )@[a-z][a-z0-9_]{3,31}(?: |$)/u

// Use whole words after punctuation folding. JS \b is unreliable for Cyrillic.
function phrase(...parts: RegExp[]): RegExp {
	return new RegExp(`(?:^| )(?:${parts.map((part) => part.source).join("|")})(?: |$)`, "u")
}

const REPORT_OR_COMMAND = phrase(
	/цитат[ауы]|пример(?:ы|ом)?|фраз[ауы]|пиш(?:ет|ут)|написал[аи]?|сказал[аи]?|ответил[аи]?|прислал[аи]?/,
	/спам(?:ер[аы]?|ят)?|скам(?:ер[аы]?)?|мошенник[аи]?|осторожно|не ведитесь/,
	/не переходи(?:те)?|не подписывай(?:ся|тесь)|не пиши(?:те)?|не заходи(?:те)?|не жми(?:те)?/,
	/(?:за)?бан(?:ь(?:те)?|ить|а|ят)?|(?:за)?мут(?:ь(?:те)?|ить|а)?|варн(?:а|ить)?/,
	/жалоб[ауые]|пожаловаться|правил[аоу]?|так можно|что делать|что делать если/,
)
const PRIVATE_PITCH = phrase(
	/(?:(?:на)?пиши(?:те)?|стучись|стучитесь)(?: мне| нам)? (?:в )?(?:лс|личку|личные сообщения)/,
)
const CALL_TO_ACTION = phrase(
	/переходи(?:те)?|заходи(?:те)?|подпишись|подпишитесь|подписывайся|подписывайтесь|вступай(?:те)?/,
	/жми(?:те)?|регистрируйся|регистрируйтесь|забирай(?:те)?|получи(?:те)?|покупай(?:те)?|закажи(?:те)?/,
)
const AD_OFFER = phrase(
	/заработ(?:ок|ка|ать|ай(?:те)?)|подработк[ауи]|доход(?:а|ом)?|без вложений|казино|ставки на спорт/,
	/бонус(?:ы|ов)?|промокод(?:у|ом)?|скидк[аиу]|распродаж[аеу]/,
	/\d+ (?:руб(?:лей)? |р |долларов )?(?:в|за) (?:день|час|сутки)/,
)
const SELF_PROMOTION = phrase(
	/(?:подпишись|подпишитесь|подписывайся|подписывайтесь|вступай(?:те)?|заходи(?:те)?) (?:в |на )?(?:мой|мою|наш|нашу)(?: новый| новую)? (?:канал|группу|паблик)/,
)

// An invitation, complaint or single ad keyword may warrant review but
// does not identify a solicitation. Exclude conversational and reported
// speech before testing the offer, rate and explicit call to action.
const DISCUSSION = phrase(
	/(?:реклам|спам|скам|мошеннич|обман|развод)\p{L}*/u,
	/пересла\p{L}*|предлагают|рассылк\p{L}*|сообщают|увидел[аи]?|видел[аи]?|показыва\p{L}*/u,
	/не|нет|никогда|например|если|удали(?:те)?|игнорируй(?:те)?|проверь(?:те)?|заблокируй(?:те)?/,
	/я|ты|тебе|у меня|у нас с тобой|нашел|нашла|ищу работу|моя работа/,
)
const VACANCY =
	/^(?:срочно |внимание )?(?:есть |требуется |предлагаем )?(?:работа на (?:сегодня|завтра|выходные)|вакансия|подработка|работа (?:без опыта|с ежедневной оплатой))(?: |$)/u
const PAY_RATE = phrase(
	/(?:[1-9]\d{2,5}|[1-9]\d{0,2} \d{3})(?: руб(?:лей|ля)?| р)? (?:за (?:выход|смену|день|час)|в (?:день|час|сутки))/,
)
const APPLY_PRIVATELY = phrase(/(?:на)?пишите(?: мне| нам)? в (?:лс|личку|личные сообщения)/)
const APPLY_TO_CONTACT = phrase(/пишите|напишите|откликайтесь|обращайтесь/)
// A short paid shift can quote a lump sum instead of an hourly rate. Keep
// the amount beside the payout and application so "к вечеру" is not money.
const SHIFT_AMOUNT =
	/(?:[1-9]\d? ?(?:[кk]|тыс(?:яч[аи]?)?)|[1-9]\d{2,5}|[1-9]\d? \d{3})(?: руб(?:лей|ля)?| р)?/u
const SHORT_SHIFT = new RegExp(
	[
		/^(?:добрый (?:день|вечер) |доброе утро |здравствуйте |привет |всем привет )?(?:на (?:сегодня|завтра|выходные|вечер)|(?:сегодня|завтра) вечером)/u
			.source,
		/(?:нужен человек|нужны люди) (?:есть )?подработка на (?:пару часов|несколько часов|[1-9] час(?:а|ов)?)/u
			.source,
		`(?:(?:оплачу|заплачу|оплата|расчет) (?:сразу )?после (?:работы|смены) ${SHIFT_AMOUNT.source}|(?:заплачу|заплатим|оплачу|оплатим) ${SHIFT_AMOUNT.source} за (?:работу|смену|выход))`,
		/(?:по всем вопросам )?(?:писать|(?:на)?пишите|обращайтесь|обращаться) в (?:лс|личку|личные сообщения)$/u
			.source,
	].join(" "),
	"u",
)
const COMMERCIAL_HEADER =
	/^(?:(?:акция|внимание|только сегодня|успейте|получи(?:те)?|забирай(?:те)?) )?(?:(?:онлайн )?казино|ставки на спорт|заработок без вложений|подработка без вложений|бонус (?:за регистрацию|на депозит)|промокод на скидку|скидк[аи] (?:до )?\d{1,3}|распродажа)(?: |$)/u
const CONTACT = /(?:^| )@[a-z][a-z0-9_]{4,31}(?: |$)/u
const PROMO_LINK =
	/(?<![\p{L}\p{N}_])(?:(?:https?:\/\/|www\.)[a-z0-9.-]+\.[a-z]{2,}(?=[/?#\s]|$)|(?:https?:\/\/)?(?:t\.me|telegram\.me)\/[+a-z0-9_])/u

function explicitPitch(words: string, raw: string, withoutLinks: string): boolean {
	if (/[?？]/u.test(withoutLinks) || DISCUSSION.test(words)) return false
	if (SHORT_SHIFT.test(words)) return true
	const contact = CONTACT.test(words) || PROMO_LINK.test(raw)
	if (VACANCY.test(words) && PAY_RATE.test(words))
		return APPLY_PRIVATELY.test(words) || (contact && APPLY_TO_CONTACT.test(words))
	return contact && COMMERCIAL_HEADER.test(words) && CALL_TO_ACTION.test(words)
}

function candidate(text: string) {
	const raw = text.trim().toLowerCase().replaceAll("ё", "е")
	if (!raw || raw.startsWith("/") || QUOTED.test(raw)) return
	const withoutLinks = raw.replace(LINK, " ")
	const words = withoutLinks.replace(/[^\p{L}\p{N}@_]+/gu, " ").trim()
	if (REPORT_OR_COMMAND.test(words)) return
	return { raw, withoutLinks, words }
}

/** Text classification only. Never grants permission to ban or delete. */
export function isExplicitSpamPitch(text: string): boolean {
	const item = candidate(text)
	return !!item && explicitPitch(item.words, item.raw, item.withoutLinks)
}

// Keep the addressee and predicate adjacent. A stray swear word, an argument
// about somebody else or "ты не ..." shouldn't trigger extra model turns.
const ADDRESSEE = /^(?:эй )?(?:@[a-z][a-z0-9_]{3,31} (?:ты )?|ты )(?:просто )?/u
const DIRECT_ABUSE = /^(?:сдохни|убейся|мразь|ублюдок|чмо|гнида)(?: |$)/u
const COMPOUND_ABUSE =
	/^(?:туп(?:ой|ая|ое)|ебан(?:ый|ая|ое)|кончен(?:ый|ая|ое)) (?:урод(?:ина)?|дебил(?:ка)?|идиот(?:ка)?|мразь|ублюдок|чмо|гнида|тварь)(?: |$)/u
// These short forms are high-confidence attacks even without a visible
// addressee. Mild insults remain contextual so a joke or quoted speech does
// not open a moderation turn.
const STANDALONE_ABUSE =
	/^(?:пош(?:е|ё)л[аи]? нахуй|иди убейся|сдохни|ебанашк[аиу]|идиоти[яе])(?:!|[. ]|$)/u
// Adjectives such as "тупой" or "конченый" describe things as often as people
// ("тупой вопрос", "конченый день"). They stay in contextual review, never in
// the deterministic warn path without an explicit addressee.
const REVIEW_ONLY_ABUSE = /^(?:туп(?:ой|ая|ое)|кончен(?:ый|ая|ое))(?:!|[. ]|$)/u
const ADDRESSED_SEVERE =
	/^(?:эй )?(?:@[a-z][a-z0-9_]{3,31} (?:ты )?|ты )(?:просто )?(?:туп(?:ой|ая|ое)|кончен(?:ый|ая|ое)|ебан(?:ый|ая|ое))(?: (?:урод(?:ина)?|дебил(?:ка)?|идиот(?:ка)?|мразь|ублюдок|чмо|гнида|тварь))?$/u

export function isStandaloneSevereAbuse(text: string): boolean {
	const item = candidate(text)
	return !!item && (STANDALONE_ABUSE.test(item.words) || ADDRESSED_SEVERE.test(item.words))
}

export function shouldReviewForModeration(text: string): boolean {
	const item = candidate(text)
	if (!item) return false
	const { raw, withoutLinks, words } = item
	if (explicitPitch(words, raw, withoutLinks)) return true
	if (STANDALONE_ABUSE.test(words) || ADDRESSED_SEVERE.test(words) || REVIEW_ONLY_ABUSE.test(words))
		return true
	const predicate = words.replace(ADDRESSEE, "")
	if (predicate !== words && (DIRECT_ABUSE.test(predicate) || COMPOUND_ABUSE.test(predicate)))
		return true

	const hasDestination = withoutLinks !== raw || HANDLE.test(words)
	if (hasDestination && SELF_PROMOTION.test(words)) return true
	return (
		AD_OFFER.test(words) &&
		(PRIVATE_PITCH.test(words) || (hasDestination && CALL_TO_ACTION.test(words)))
	)
}
