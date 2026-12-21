import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { isClarification, isQuestion } from "../questions.js"

describe("chat questions", () => {
	it("recognizes compact, unpunctuated questions and ordinary punctuation", () => {
		for (const text of [
			"это ии или нет",
			"привет всем, можете порекомендовать что-нибудь на выходные\nнравятся детективы",
			"народ подскажите, что глянуть",
			"кто-нибудь подскажет хорошую игру",
			"ты бот или нет",
			"посоветуйте что посмотреть",
			"порекомендуете аниме в духе гиасса",
			"кто-нибудь может подсказать что посмотреть",
			"а ты чо не спишь",
			"А ты",
			"а ты?",
			"а где",
			"а шо за игру выбрал",
			"что делал всё это время",
			"в какое время",
			"и как получается",
			"и как, получается",
			"а у тебя как",
			"чё делаешь",
			"во сколько",
			"ты тут?",
			"доброе утро？",
			"а чо так))",
			"что с «Silver Palace»?",
			"how are you",
		])
			assert.equal(isQuestion(text), true, text)
	})

	it("reads the last thought instead of reopening a question already answered", () => {
		for (const text of [
			"день только начался. Что делал всё это время",
			"меня всё устраивает\nа у тебя как\n",
			"мне больше рыжий\r\nа ты",
			"аа\nи как получается",
		])
			assert.equal(isQuestion(text), true, text)
		for (const text of [
			"когда начнём?\nвсё, нашла",
			"а ты чо не спишь\nа понятно",
			"что там? ой уже вижу",
		])
			assert.equal(isQuestion(text), false, text)
	})

	it("skips exclamations, quoted or linked text, commands and unrelated speech", () => {
		for (const text of [
			"как же мне нравится этот кот",
			"можете порекомендовать книгу\nладно уже нашла",
			"он спросил, можете порекомендовать книгу",
			"> подскажите что смотреть\nя ответил",
			"как классно",
			"что за милота",
			"а ты молодец",
			"М?",
			"м?",
			"мя?",
			"ну тогда понятно",
			"какой же милый кот",
			"как обычно",
			"а чо ты орешь!",
			"я знаю почему",
			"он спросил «а ты чо не спишь?»",
			"«как дела»",
			"а вот цитата\n> ты тут?",
			"«ты тут»?",
			"/help ?",
			"https://example.org/about?now",
			"где ссылка https://example.org/?",
			"t.me/name?start=test",
			"как-то так",
			"чтобы понять",
			"",
		])
			assert.equal(isQuestion(text), false, text)
	})

	it("distinguishes a clarification from a new request for time", () => {
		for (const text of [
			"в какое время",
			"ты о чём",
			"в смысле",
			"это ты про что",
			"а ты про кого",
			"что именно?",
			"что ты имела в виду",
			"всм",
			"какое время именно",
			"а какое время",
		]) {
			assert.ok(isClarification(text), text)
			assert.ok(isQuestion(text), text)
		}
		for (const text of [
			"сколько сейчас времени",
			"который час",
			"в какое время выходит серия",
			"ты о чем-то другом",
			"это ты про что говорила вчера",
			"«в смысле»",
			"о чем фильм",
		]) {
			assert.equal(isClarification(text), false, text)
		}
	})
})
