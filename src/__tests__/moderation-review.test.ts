import assert from "node:assert/strict"
import { describe, it } from "node:test"

import {
	isExplicitSpamPitch,
	isStandaloneSevereAbuse,
	shouldReviewForModeration,
} from "../moderation-review.js"

describe("high-confidence solicitations", () => {
	const eveningShift =
		"Привет,на вечер нужны люди ,есть подработка на пару часов ,заплачу 5 тысяч за работу ,по всем вопросам обращаться в лс"
	it("reviews short paid recruitment posts with a lump sum and an explicit private contact", () => {
		for (const text of [
			eveningShift,
			eveningShift
				.replace("5 тысяч", "4 тыс. рублей")
				.replace("обращаться в лс", "обращайтесь в личку"),
			"На выходные нужны люди. Подработка на 3 часа, заплатим 6 500 ₽ за смену, пишите в личные сообщения.",
			"Всем привет, сегодня вечером нужен человек! Есть подработка на несколько часов. Оплачу 3к за работу. Писать в ЛС",
			"Завтра вечером нужны люди, подработка на 2 часа, заплачу после работы 3500 руб. Напишите в личку.",
		]) {
			assert.equal(isExplicitSpamPitch(text), true, text)
			assert.equal(shouldReviewForModeration(text), true, text)
		}
	})

	it("keeps reported, disputed and incomplete evening jobs out of cleanup", () => {
		for (const text of [
			`«${eveningShift}»`,
			`> ${eveningShift}`,
			`Жалоба на человека. ${eveningShift}`,
			`Мне прислали ${eveningShift}`,
			`${eveningShift} это спам`,
			`${eveningShift}?`,
			eveningShift.replace("заплачу", "не заплачу"),
			eveningShift.replace("обращаться", "не обращаться"),
			eveningShift.replace("заплачу 5 тысяч за работу", "об оплате договоримся"),
			eveningShift.replace("5 тысяч", "5"),
			eveningShift.replace("5 тысяч за работу", "5 к вечеру за работу"),
			eveningShift.replace("за работу", "за аренду"),
			eveningShift.replace("подработка", "встреча"),
			eveningShift.replace("обращаться в лс", "спросите здесь"),
			eveningShift.split(",по всем вопросам")[0],
		]) {
			assert.equal(isExplicitSpamPitch(text), false, text)
			assert.equal(shouldReviewForModeration(text), false, text)
		}
	})

	const shortShift =
		"Добрый Вечер\nНа завтра нужен человек, есть подработка на пару часов\n,оплачу сразу после работы 3 к ,по всем вопросам писать в лс"
	it("recognizes a paid short shift with abbreviated wages and a private application", () => {
		for (const text of [
			shortShift,
			shortShift.replace("3 к", "3к"),
			"Добрый день! На сегодня нужен человек, подработка на 2 часа. Оплата после работы 4 000 ₽, напишите в личку.",
		]) {
			assert.equal(isExplicitSpamPitch(text), true, text)
			assert.equal(shouldReviewForModeration(text), true, text)
		}
	})

	it("skips quoted, disputed and incomplete short-shift offers", () => {
		for (const text of [
			`«${shortShift}»`,
			`Мне прислали: ${shortShift}`,
			`${shortShift} Это спам`,
			`${shortShift}?`,
			shortShift.replace("оплачу", "не оплачу"),
			shortShift.replace("3 к", "3"),
			shortShift.replace("писать в лс", "писать здесь"),
			shortShift.replace("подработка на пару часов", "встреча на пару часов"),
			shortShift.replace("оплачу сразу после работы 3 к", "обсудим оплату"),
			shortShift.replace("оплачу сразу после работы 3 к", "оплачу сразу после работы 3 к вечеру"),
		])
			assert.equal(isExplicitSpamPitch(text), false, text)
	})

	const job =
		"🔥 ЕСТЬ РАБОТА НА ЗАВТРА! 🔥\n\nОплата — 5 000 ₽ за выход 💸\n\nКто заинтересован — пишите в личные сообщения.\nВсе подробности и вопросы — в ЛС!\nКоличество мест ограничено!"
	it("offers every explicit pitch to contextual review, including a paid shift with a private call to action", () => {
		for (const text of [
			job,
			"Работа на завтра 5000 ₽ за выход, пишите в личные сообщения",
			"Вакансия. Оплата 5\u00a0000 рублей за смену. Обращайтесь @jobs_example",
			"Подработка! 10000 руб в день. Напишите в ЛС",
			"Заработок без вложений! Переходите https://example.org/promo?src=test",
			"Казино, забирай бонус ➡️ t.me/example",
			"Промокод на скидку! Жми @example",
			"Скидка 50%! Закажите на www.example.com",
		]) {
			assert.equal(isExplicitSpamPitch(text), true, text)
			assert.equal(shouldReviewForModeration(text), true, text)
		}
	})

	it("keeps questionable invitations, insults and weaker pitches in review only", () => {
		for (const text of [
			"подработка без вложений, пиши мне в лс",
			"10 000 ₽ в день! Напишите в личку",
			"Подпишитесь на наш новый канал https://t.me/example",
			"Заходи в мою группу t.me/+example",
			"ты мразь",
			"вот бонус, жми @example",
		]) {
			assert.equal(shouldReviewForModeration(text), true, text)
			assert.equal(isExplicitSpamPitch(text), false, text)
		}
	})

	it("does not classify discussion, personal replies, unsupported payments and missing contacts as a pitch", () => {
		for (const text of [
			"«Работа на завтра 5000 ₽ за выход, пишите в личные сообщения»",
			"> Работа на завтра 5000 ₽ за выход, пишите в личные сообщения",
			"мне прислали: работа на завтра 5000 ₽ за выход, пишите в личные сообщения",
			"Работа на завтра 5000 ₽ за выход, пишите в личные сообщения. Вот такой спам опять",
			"Работа на завтра 5000 ₽ за выход, пишите в личные сообщения. Это развод?",
			"Работа на завтра 5000 ₽ за выход, не пишите в личку",
			"Работа на завтра, оплата 5 000 за смену",
			"работа на завтра, пишите в личные сообщения",
			"у меня работа на завтра, платят 5000 за выход, пиши в лс",
			"работа на завтра — 5000 за выход, напиши мне в личку когда освободишься",
			"работа на завтра 5000 за выход, пишите в личные сообщения?",
			"Казино, забирай бонус",
			"Казино, забирай бонус https://",
			"Казино, забирай бонус foo@example.com",
			"Промокод на скидку, жми @x",
			"Промокод на скидку, жми @example, это реклама",
			"скидка 50, я тебе советую, закажи у @example",
			"Заработок без вложений https://example.org/переходите",
			"скам, казино, забирай бонус t.me/example",
			"/ban казино, забирай бонус t.me/example",
		])
			assert.equal(isExplicitSpamPitch(text), false, text)
	})
})

describe("conservative moderation review in a quiet group", () => {
	it("offers explicit commercial pitches and self-promotion for contextual review", () => {
		for (const text of [
			"🔥 ЗАРАБОТОК БЕЗ ВЛОЖЕНИЙ! ПЕРЕХОДИТЕ https://example.org/ad",
			"Казино, забирай бонус ➡️ t.me/example",
			"Промокод на скидку! Жми @example",
			"Подпишитесь на наш новый канал\nhttps://t.me/example",
			"Заходи в мою группу t.me/+example",
			"Подработка без вложений, пиши мне в лс",
			"10 000 ₽ в день! Напишите в личку",
		])
			assert.equal(shouldReviewForModeration(text), true, text)
	})

	it("recognizes strongly abusive direct address across case, punctuation and ё", () => {
		for (const text of [
			"@someone, сдохни!",
			"Эй, ты — конченый ублюдок",
			"@someone ты ёбаная тварь",
			"ты просто мразь",
			"ТЫ ТУПОЙ ДЕБИЛ!!!",
		])
			assert.equal(shouldReviewForModeration(text), true, text)
	})

	it("reviews high-confidence standalone abuse without requiring an explicit addressee", () => {
		for (const text of ["пошёл нахуй", "иди убейся", "ебанашка", "ИДИОТИЯ"]) {
			assert.equal(shouldReviewForModeration(text), true, text)
			assert.equal(isStandaloneSevereAbuse(text), true, text)
		}
		for (const text of ["мразь", "дура", "мама твоя", "ты дура?"]) {
			assert.equal(shouldReviewForModeration(text), false, text)
		}
	})

	it("never auto-warns for ordinary adjective phrases with no explicit addressee", () => {
		for (const text of [
			"тупой вопрос",
			"тупой баг",
			"тупая игра",
			"конченый день",
			"тупой",
			"тупая",
			"конченый",
			"тупой баг в боте",
			"Тупой вопрос, но всё же",
		]) {
			assert.equal(isStandaloneSevereAbuse(text), false, text)
			assert.equal(shouldReviewForModeration(text), true, text)
		}
	})

	it("keeps the deterministic severe path to explicit addressee or second-person insults", () => {
		for (const text of [
			"ты тупой",
			"Ты конченый!",
			"@someone, ты тупой",
			"Эй, ты — конченый ублюдок",
			"@someone ты просто тупая",
			"ТЫ ТУПОЙ ДЕБИЛ!!!",
		]) {
			assert.equal(shouldReviewForModeration(text), true, text)
			assert.equal(isStandaloneSevereAbuse(text), true, text)
		}
		for (const text of ["ты тупой вопрос задал", "у тебя тупой баг", "он тупой", "она тупая"]) {
			assert.equal(isStandaloneSevereAbuse(text), false, text)
		}
	})

	it("does not react to links, invitations, isolated insults or normal discussions", () => {
		for (const text of [
			"",
			"всем привет",
			"мразь",
			"дура",
			"ты дура?",
			"ну ты и кадр, ахах",
			"@someone, ты не мразь, не слушай их",
			"он конченый ублюдок",
			"ты мразька",
			"реклама",
			"скидка",
			"подработка",
			"пиши мне в лс",
			"подпишись на мой канал",
			"Пришли, пожалуйста, ссылку на наш канал",
			"Заходи в чат t.me/example",
			"заработок https://example.org",
			"скидки есть? @someone",
			"а ты в казино заходил?",
			"перейди по ссылке https://example.org",
			"вот https://example.org/казино/жми",
			"жми кнопку на сайте, там бонус",
			"переходите в другую тему @someone",
		])
			assert.equal(shouldReviewForModeration(text), false, text)
	})

	it("leaves quoted, reported or negated speech and sanction requests to their normal paths", () => {
		for (const text of [
			"«Ты конченый ублюдок»",
			"‘ты мразь’",
			"'ты мразь'",
			'"ты мразь"',
			"> ты мразь\nтак вообще можно?",
			"мне написали: ты мразь",
			"ты мразь — это пример",
			"Осторожно, мошенники! Заработок за час, пишите в лс",
			"Мне прислали такое: Подпишись на мой канал t.me/example",
			"не переходите в казино https://example.org",
			"спамят: 5000₽ в день, пиши в лс",
			"Юки, забань @someone",
			"/ban @someone казино жми https://example.org",
			"@someone, сдохни — за такое бан?",
			"варн за подработку без вложений, пишите в лс",
		])
			assert.equal(shouldReviewForModeration(text), false, text)
	})
})
