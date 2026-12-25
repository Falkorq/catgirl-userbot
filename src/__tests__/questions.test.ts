import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { asksQuestion, isClarification, isQuestion } from "../questions.js"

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

	it("ignores links and code spans without blanking an otherwise valid question", () => {
		for (const text of [
			"Смотри https://example.com/page?x=1 — тебе нравится?",
			"https://example.com/page?x=1 — тебе нравится?",
			"Скажи, что делает `git status`?",
			"Скажи, что делает `git status`",
			"Скажи, что делает\n```\ngit status\n```",
			"Как дела?\n```\ncode\n```",
			"```\ncode\n```\nкак дела?",
		])
			assert.equal(isQuestion(text), true, text)
		for (const text of [
			"https://example.com/page?x=1",
			"`git status`",
			"`git status`?",
			"```\ngit status\n```",
			"```\nкак дела?\n```",
			"где ссылка https://example.org/?",
		])
			assert.equal(isQuestion(text), false, text)
	})

	it("treats subordinate clauses, statements and bare fragments as non-questions", () => {
		for (const text of [
			"Как я устал сегодня",
			"Когда я был маленьким…",
			"Когда я был маленьким я любил мультики",
			"Когда ты придёшь домой позвони",
			"Как только выйдет игра, сразу куплю",
			"Сколько можно ждать",
			"Почему это так работает",
			"что за фигня",
			"чё за дела",
			"ты кто",
		])
			assert.equal(isQuestion(text), false, text)
	})

	it("recognizes unpunctuated knowledge, status, bot and English questions", () => {
		for (const text of [
			"Кто-нибудь знает когда релиз",
			"Кто-то знает как это починить",
			"Тебе нравится аниме",
			"У тебя всё хорошо",
			"Ты бот",
			"Что ты умеешь",
			"what's up",
			"whats up",
			"can you help me",
		])
			assert.equal(isQuestion(text), true, text)
	})

	it("only treats a trailing question mark in Yuki's own delivered reply as a question", () => {
		for (const text of [
			"Когда я говорила про X, я имела в виду Y",
			"что ты делала всё это время",
			"смотри https://example.org/?x=1",
			"«а ты?»",
		])
			assert.equal(asksQuestion(text), false, text)
		for (const text of ["а ты?", "ты тут？", "Это точно?"])
			assert.equal(asksQuestion(text), true, text)
	})

	it("recognizes the particle ли in short questions without treating it as part of a word", () => {
		for (const text of ["можешь ли ты помочь", "будешь ли чай", "знаешь ли ты", "есть ли тут кто"])
			assert.equal(isQuestion(text), true, text)
		for (const text of [
			"если хочешь",
			"они были вчера",
			"вряд ли получится",
			"у меня лишний билет",
			"маленький кот",
			"недели две",
		])
			assert.equal(isQuestion(text), false, text)
	})

	it("recognizes short English questions without matching words that merely start with them", () => {
		for (const text of [
			"what is this",
			"how are you",
			"why not",
			"where is it",
			"when does it start",
			"who are you",
			"What is this?",
		])
			assert.equal(isQuestion(text), true, text)
		for (const text of [
			"whatever you want",
			"somehow it works",
			"whoever did it",
			"however you like",
			"somehow",
		])
			assert.equal(isQuestion(text), false, text)
	})

	it("treats statements like 'мне может помочь кофе' as statements, keeping help requests", () => {
		for (const text of ["мне может помочь кофе", "может помочь кофе", "он может помочь"])
			assert.equal(isQuestion(text), false, text)
		for (const text of [
			"можешь помочь?",
			"можете помочь",
			"можешь помочь",
			"мне можешь помочь",
			"может кто-нибудь помочь",
			"кто-нибудь может помочь",
		])
			assert.equal(isQuestion(text), true, text)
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
