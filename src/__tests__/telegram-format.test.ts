import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { Api } from "telegram"

import { formatTelegramText } from "../telegram-format.js"

function sliceEntity(text: string, entity: Api.TypeMessageEntity): string {
	return text.slice(entity.offset, entity.offset + entity.length)
}

describe("formatTelegramText inline styles", () => {
	it("maps every marker pairing to its Telegram entity type", () => {
		const cases: Array<{
			input: string
			text: string
			entity: abstract new (...args: any[]) => Api.TypeMessageEntity
		}> = [
			{ input: "*italic*", text: "italic", entity: Api.MessageEntityItalic },
			{ input: "_italic_", text: "italic", entity: Api.MessageEntityItalic },
			{ input: "**bold**", text: "bold", entity: Api.MessageEntityBold },
			{ input: "__underline__", text: "underline", entity: Api.MessageEntityUnderline },
			{ input: "~~strike~~", text: "strike", entity: Api.MessageEntityStrike },
			{ input: "||spoiler||", text: "spoiler", entity: Api.MessageEntitySpoiler },
		]
		for (const { input, text, entity } of cases) {
			const result = formatTelegramText(input)
			assert.equal(result.text, text, input)
			assert.equal(result.entities.length, 1, input)
			assert.ok(result.entities[0] instanceof entity, input)
			assert.equal(result.entities[0].offset, 0, input)
			assert.equal(result.entities[0].length, text.length, input)
		}
	})

	it("keeps exact UTF-16 offsets around emoji and mixed markers", () => {
		const result = formatTelegramText(
			"🐾 *кот* _лапа_ **важно** __подчёркнуто__ ~~удалить~~ ||тайна||",
		)
		assert.equal(result.text, "🐾 кот лапа важно подчёркнуто удалить тайна")
		const types = result.entities.map((entity) => (entity as { className: string }).className)
		assert.deepEqual(types, [
			"MessageEntityItalic",
			"MessageEntityItalic",
			"MessageEntityBold",
			"MessageEntityUnderline",
			"MessageEntityStrike",
			"MessageEntitySpoiler",
		])
		assert.deepEqual(
			result.entities.map((entity) => sliceEntity(result.text, entity)),
			["кот", "лапа", "важно", "подчёркнуто", "удалить", "тайна"],
		)
		for (let index = 1; index < result.entities.length; index++) {
			const previous = result.entities[index - 1]
			const current = result.entities[index]
			assert.ok(previous.offset + previous.length <= current.offset, result.text)
		}
		assert.equal(result.entities[0].offset, "🐾 ".length)
	})

	it("leaves URLs, word-internal markers and malformed markers literal", () => {
		for (const sample of [
			"https://example.org/_a_/__b__?x=~~c~~&y=**d**",
			"www.example.org/_a_/__b__",
			"don't",
			"don't_touch_this",
			"a_b_c and foo*bar*baz",
			"__init__.py",
			"*не закрыто",
			"_не закрыто",
			"**не закрыто",
			"__не закрыто",
			"~~не закрыто",
			"||не закрыто",
			"||первая строка\nвторая строка",
			"5 * 3 * 2",
		]) {
			const result = formatTelegramText(sample)
			assert.equal(result.text, sample, sample)
			assert.equal(result.entities.length, 0, sample)
		}
	})
})

describe("formatTelegramText multiline spoilers", () => {
	it("covers a multiline spoiler with one entity including the newline", () => {
		const result = formatTelegramText("до ||первая строка\nвторая строка|| после")
		assert.equal(result.text, "до первая строка\nвторая строка после")
		assert.equal(result.entities.length, 1)
		const entity = result.entities[0]
		assert.ok(entity instanceof Api.MessageEntitySpoiler)
		assert.equal(sliceEntity(result.text, entity), "первая строка\nвторая строка")
		assert.equal(entity.offset, "до ".length)
		assert.equal(entity.length, "первая строка\nвторая строка".length)
	})

	it("keeps single-line spoilers working next to multiline ones", () => {
		const result = formatTelegramText("||один|| и ||два\nтри||")
		assert.equal(result.text, "один и два\nтри")
		assert.equal(result.entities.length, 2)
		assert.ok(result.entities.every((entity) => entity instanceof Api.MessageEntitySpoiler))
		assert.deepEqual(
			result.entities.map((entity) => sliceEntity(result.text, entity)),
			["один", "два\nтри"],
		)
	})
})

describe("formatTelegramText blockquotes", () => {
	it("formats a single quoted line and strips the marker", () => {
		const result = formatTelegramText("> цитата")
		assert.equal(result.text, "цитата")
		assert.equal(result.entities.length, 1)
		assert.ok(result.entities[0] instanceof Api.MessageEntityBlockquote)
		assert.equal(result.entities[0].offset, 0)
		assert.equal(result.entities[0].length, "цитата".length)
	})

	it("merges consecutive quoted lines into one entity with internal newlines", () => {
		const result = formatTelegramText("> первая\n> вторая\n>третья")
		assert.equal(result.text, "первая\nвторая\nтретья")
		assert.equal(result.entities.length, 1)
		assert.ok(result.entities[0] instanceof Api.MessageEntityBlockquote)
		assert.equal(result.entities[0].offset, 0)
		assert.equal(result.entities[0].length, "первая\nвторая\nтретья".length)
		assert.equal(sliceEntity(result.text, result.entities[0]), "первая\nвторая\nтретья")
	})

	it("ends a quote on a non-quote line and starts a new one after it", () => {
		const result = formatTelegramText("до\n> раз\nобычная строка\n> два\nпосле")
		assert.equal(result.text, "до\nраз\nобычная строка\nдва\nпосле")
		const quotes = result.entities.filter(
			(entity): entity is Api.MessageEntityBlockquote =>
				entity instanceof Api.MessageEntityBlockquote,
		)
		assert.equal(quotes.length, 2)
		assert.deepEqual(
			quotes.map((quote) => sliceEntity(result.text, quote)),
			["раз", "два"],
		)
		const beforeSecond = "обычная строка\n"
		assert.equal(result.text.slice(quotes[0].offset - "до\n".length, quotes[0].offset), "до\n")
		assert.equal(
			result.text.slice(quotes[1].offset - beforeSecond.length, quotes[1].offset + 3),
			`${beforeSecond}два`,
		)
	})

	it("keeps inline styles inside quoted text with valid offsets", () => {
		const result = formatTelegramText("> **жирный** и *курсив*\n> ~~зачёркнуто~~")
		assert.equal(result.text, "жирный и курсив\nзачёркнуто")
		const quote = result.entities.find(
			(entity): entity is Api.MessageEntityBlockquote =>
				entity instanceof Api.MessageEntityBlockquote,
		)
		assert.ok(quote)
		assert.equal(quote.offset, 0)
		assert.equal(quote.length, result.text.length)
		const bold = result.entities.find(
			(entity): entity is Api.MessageEntityBold => entity instanceof Api.MessageEntityBold,
		)
		const italic = result.entities.find(
			(entity): entity is Api.MessageEntityItalic => entity instanceof Api.MessageEntityItalic,
		)
		const strike = result.entities.find(
			(entity): entity is Api.MessageEntityStrike => entity instanceof Api.MessageEntityStrike,
		)
		assert.ok(bold && italic && strike)
		assert.equal(sliceEntity(result.text, bold), "жирный")
		assert.equal(sliceEntity(result.text, italic), "курсив")
		assert.equal(sliceEntity(result.text, strike), "зачёркнуто")
		for (const entity of result.entities) {
			assert.ok(entity.offset >= 0)
			assert.ok(entity.offset + entity.length <= result.text.length)
			if (entity !== quote) {
				assert.ok(entity.offset >= quote.offset)
				assert.ok(entity.offset + entity.length <= quote.offset + quote.length)
			}
		}
	})

	it("does not treat mid-line greater-than signs as quotes", () => {
		const result = formatTelegramText("a > b")
		assert.equal(result.text, "a > b")
		assert.equal(result.entities.length, 0)
	})
})

describe("formatTelegramText entity limit fallback", () => {
	it("keeps messages with exactly 100 entities formatted", () => {
		const input = Array.from({ length: 100 }, (_, index) => `**б${index}**`).join(" ")
		const result = formatTelegramText(input)
		assert.equal(result.entities.length, 100)
		assert.equal(result.text, Array.from({ length: 100 }, (_, index) => `б${index}`).join(" "))
		assert.ok(result.entities.every((entity) => entity instanceof Api.MessageEntityBold))
	})

	it("hides spoiler content instead of exposing raw markup above 100 entities", () => {
		const bold = Array.from({ length: 101 }, (_, index) => `**б${index}**`).join(" ")
		const input = `${bold} ||секретный текст||`
		const result = formatTelegramText(input)
		assert.deepEqual(result.entities, [])
		assert.equal(result.text.includes("||"), false)
		assert.equal(result.text.includes("секретный текст"), false)
		assert.equal(result.text.includes("**"), false)
		assert.ok(result.text.includes("[спойлер скрыт]"))
		assert.ok(result.text.includes("б0"))
	})

	it("hides multiline spoilers in the fallback text as well", () => {
		const italic = Array.from({ length: 100 }, () => "*x*").join(" ")
		const input = `${italic} ||первая\nвторая||`
		const result = formatTelegramText(input)
		assert.deepEqual(result.entities, [])
		assert.equal(result.text.includes("||"), false)
		assert.equal(result.text.includes("первая"), false)
		assert.equal(result.text.includes("вторая"), false)
		assert.equal(result.text.includes("*"), false)
		assert.ok(result.text.startsWith("x x"))
		assert.ok(result.text.includes("[спойлер скрыт]"))
	})
})
