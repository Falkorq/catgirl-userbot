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
			{ input: "__under line__", text: "under line", entity: Api.MessageEntityUnderline },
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
		assert.equal(result.text, "🐾 кот лапа важно __подчёркнуто__ удалить тайна")
		const types = result.entities.map((entity) => (entity as { className: string }).className)
		assert.deepEqual(types, [
			"MessageEntityItalic",
			"MessageEntityItalic",
			"MessageEntityBold",
			"MessageEntityStrike",
			"MessageEntitySpoiler",
		])
		assert.deepEqual(
			result.entities.map((entity) => sliceEntity(result.text, entity)),
			["кот", "лапа", "важно", "удалить", "тайна"],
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
		const result = formatTelegramText("> первая\n> вторая\n> третья")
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

	it("hides spaced and nested spoilers in the fallback text", () => {
		const bold = Array.from({ length: 101 }, (_, index) => `**б${index}**`).join(" ")
		const input = `${bold} до || **секрет** || после`
		const result = formatTelegramText(input)
		assert.deepEqual(result.entities, [])
		assert.equal(result.text.includes("||"), false)
		assert.equal(result.text.includes("секрет"), false)
		assert.equal(result.text.includes("**"), false)
		assert.ok(result.text.includes("[спойлер скрыт]"))
		assert.ok(result.text.endsWith(" после"))
	})
})

function slicesOf<T extends Api.TypeMessageEntity>(
	result: { text: string; entities: Api.TypeMessageEntity[] },
	type: abstract new (...args: any[]) => T,
): string[] {
	return result.entities
		.filter((entity): entity is T => entity instanceof type)
		.map((entity) => result.text.slice(entity.offset, entity.offset + entity.length))
}

describe("formatTelegramText technical text and nested emphasis", () => {
	it("keeps globs, paths and Python dunders literal", () => {
		for (const sample of [
			"исключи **/node_modules/** и **/dist/** из сборки",
			"src/**/test/**/*.ts",
			"__pycache__",
			"__init__.py",
			"__init__",
			"__post_init__",
			"__contains__",
			"__getstate__",
			"__reduce__",
			"__delitem__",
			"__match_args__",
			"__deepcopy__",
			"__dict__",
			"__underline__",
			"__подчёркнуто__",
			'if __name__ == "__main__":',
			"x __tests__ y",
			"**Жирный**текст",
			"Слово**жирное**",
		]) {
			const result = formatTelegramText(sample)
			assert.equal(result.text, sample, sample)
			assert.deepEqual(result.entities, [], sample)
		}
	})

	it("only underlines __phrase__ with whitespace, not single-word identifiers", () => {
		for (const sample of ["__underline__", "__word__", "__post_init__", "__foo_bar__"]) {
			const result = formatTelegramText(sample)
			assert.equal(result.text, sample, sample)
			assert.deepEqual(result.entities, [], sample)
		}
		const phrase = formatTelegramText("__подчёркнутый текст__")
		assert.equal(phrase.text, "подчёркнутый текст")
		assert.equal(phrase.entities.length, 1)
		assert.ok(phrase.entities[0] instanceof Api.MessageEntityUnderline)
		assert.equal(sliceEntity(phrase.text, phrase.entities[0]), "подчёркнутый текст")
	})

	it("handles bold-italic, nested emphasis and styled links/code without stray markers", () => {
		const cases: Array<{
			input: string
			text: string
			entities: Record<string, string[]>
			urls?: string[]
		}> = [
			{
				input: "***bold italic***",
				text: "bold italic",
				entities: { Bold: ["bold italic"], Italic: ["bold italic"] },
			},
			{
				input: "**bold and *italic***",
				text: "bold and italic",
				entities: { Bold: ["bold and italic"], Italic: ["italic"] },
			},
			{
				input: "*italic and **bold***",
				text: "italic and bold",
				entities: { Italic: ["italic and bold"], Bold: ["bold"] },
			},
			{
				input: "**[Скачать](https://example.com)**",
				text: "Скачать",
				entities: { Bold: ["Скачать"], TextUrl: ["Скачать"] },
				urls: ["https://example.com"],
			},
			{
				input: "**код `x` тут**",
				text: "код x тут",
				entities: { Bold: ["код x тут"], Code: ["x"] },
			},
			{
				input: "**важно ||секрет||**",
				text: "важно секрет",
				entities: { Bold: ["важно секрет"], Spoiler: ["секрет"] },
			},
			{
				input: "||**секрет**||",
				text: "секрет",
				entities: { Spoiler: ["секрет"], Bold: ["секрет"] },
			},
			{
				input: "||*секрет*||",
				text: "секрет",
				entities: { Spoiler: ["секрет"], Italic: ["секрет"] },
			},
			{
				input: "**bold\ntext**",
				text: "bold\ntext",
				entities: { Bold: ["bold\ntext"] },
			},
			{
				input: "_italic\ntext_",
				text: "italic\ntext",
				entities: { Italic: ["italic\ntext"] },
			},
			{
				input: "**https://example.com**",
				text: "https://example.com",
				entities: { Bold: ["https://example.com"] },
			},
			{
				input: "**bold and [ссылка](https://example.com) here**",
				text: "bold and ссылка here",
				entities: { Bold: ["bold and ссылка here"], TextUrl: ["ссылка"] },
				urls: ["https://example.com"],
			},
		]
		const types = {
			Bold: Api.MessageEntityBold,
			Italic: Api.MessageEntityItalic,
			Spoiler: Api.MessageEntitySpoiler,
			Code: Api.MessageEntityCode,
			TextUrl: Api.MessageEntityTextUrl,
		} as const
		for (const sample of cases) {
			const result = formatTelegramText(sample.input)
			assert.equal(result.text, sample.text, sample.input)
			assert.equal(result.text.includes("**"), false, sample.input)
			assert.equal(result.text.includes("||"), false, sample.input)
			for (const [name, expected] of Object.entries(sample.entities)) {
				assert.deepEqual(
					slicesOf(result, types[name as keyof typeof types]),
					expected,
					`${sample.input} ${name}`,
				)
			}
			if (sample.urls) {
				const urls = result.entities
					.filter(
						(entity): entity is Api.MessageEntityTextUrl =>
							entity instanceof Api.MessageEntityTextUrl,
					)
					.map((entity) => entity.url)
				assert.deepEqual(urls, sample.urls, sample.input)
			}
		}
	})
	it("supports nested spans directly adjacent to the outer marker and same-marker nesting", () => {
		const types = {
			Bold: Api.MessageEntityBold,
			Italic: Api.MessageEntityItalic,
			Underline: Api.MessageEntityUnderline,
			Strike: Api.MessageEntityStrike,
			Spoiler: Api.MessageEntitySpoiler,
		} as const
		const cases: Array<{ input: string; entities: Record<string, string[]> }> = [
			{ input: "**_a_**", entities: { Bold: ["a"], Italic: ["a"] } },
			{ input: "_**a**_", entities: { Italic: ["a"], Bold: ["a"] } },
			{ input: "__**a**__", entities: { Underline: ["a"], Bold: ["a"] } },
			{ input: "**~~a~~**", entities: { Bold: ["a"], Strike: ["a"] } },
			{ input: "**||a||**", entities: { Bold: ["a"], Spoiler: ["a"] } },
			{ input: "_||a||_", entities: { Italic: ["a"], Spoiler: ["a"] } },
			{ input: "**a **b** c**", entities: { Bold: ["a b c"] } },
			{ input: "*a *b* c*", entities: { Italic: ["a b c"] } },
			{ input: "~~a ~~b~~ c~~", entities: { Strike: ["a b c"] } },
			{ input: "**a *b* c**", entities: { Bold: ["a b c"], Italic: ["b"] } },
		]
		for (const sample of cases) {
			const result = formatTelegramText(sample.input)
			assert.ok(result.text === "a" || result.text === "a b c", sample.input)
			assert.equal(result.text.includes("**"), false, sample.input)
			assert.equal(result.text.includes("__"), false, sample.input)
			assert.equal(result.text.includes("||"), false, sample.input)
			assert.equal(result.text.includes("~~"), false, sample.input)
			for (const [name, expected] of Object.entries(sample.entities)) {
				assert.deepEqual(
					slicesOf(result, types[name as keyof typeof types]),
					expected,
					`${sample.input} ${name}`,
				)
			}
		}
	})
})

describe("formatTelegramText spoiler forms", () => {
	it("allows spaces inside spoiler markers", () => {
		for (const input of ["|| секрет||", "||секрет ||", "|| секрет ||"]) {
			const result = formatTelegramText(input)
			assert.equal(result.text, "секрет", input)
			assert.equal(slicesOf(result, Api.MessageEntitySpoiler).join(""), "секрет", input)
		}
		const inline = formatTelegramText("до || секрет || после")
		assert.equal(inline.text, "до секрет после")
		assert.equal(inline.text.includes("||"), false)
		assert.deepEqual(slicesOf(inline, Api.MessageEntitySpoiler), ["секрет"])
	})

	it("supports URLs, code and extra pipes inside spoilers without exposing them", () => {
		const withUrl = formatTelegramText("||секрет https://x.com||")
		assert.equal(withUrl.text, "секрет https://x.com")
		assert.equal(slicesOf(withUrl, Api.MessageEntitySpoiler).join(""), "секрет https://x.com")

		const withCode = formatTelegramText("||секрет `код`||")
		assert.equal(withCode.text, "секрет код")
		assert.equal(withCode.text.includes("||"), false)
		assert.deepEqual(slicesOf(withCode, Api.MessageEntitySpoiler), ["секрет код"])
		assert.deepEqual(slicesOf(withCode, Api.MessageEntityCode), ["код"])

		for (const input of ["||a || b||", "||a ||b||"]) {
			const result = formatTelegramText(input)
			assert.equal(result.text.includes("||"), false, input)
			const spoilers = slicesOf(result, Api.MessageEntitySpoiler)
			assert.ok(spoilers.length >= 1, input)
			const hidden = spoilers.join("")
			assert.ok(hidden.includes("a"), input)
			assert.ok(hidden.includes("b"), input)
			const covered = result.entities
				.filter((entity) => entity instanceof Api.MessageEntitySpoiler)
				.reduce((sum, entity) => sum + entity.length, 0)
			assert.equal(covered, result.text.length, input)
		}
	})
})

describe("formatTelegramText quote detection", () => {
	it("does not turn kaomoji or word-adjacent greater-than signs into quotes", () => {
		for (const sample of [">~<", ">_<", ">_< мяу", ">ω<", ">^..^<", ">> вложенная", ">третья"]) {
			const result = formatTelegramText(sample)
			assert.equal(result.text, sample, sample)
			assert.deepEqual(result.entities, [], sample)
		}
	})

	it("keeps lone greater-than markers as non-empty literal text", () => {
		for (const input of [">", "> "]) {
			const result = formatTelegramText(input)
			assert.ok(result.text.trim().length > 0, input)
			assert.equal(result.entities.length, 0, input)
		}
		assert.equal(formatTelegramText(">").text, ">")
	})

	it("normalizes markdown headings and * / + bullets", () => {
		const heading = formatTelegramText("### Итог")
		assert.equal(heading.text, "Итог")
		assert.deepEqual(slicesOf(heading, Api.MessageEntityBold), ["Итог"])

		const bullets = formatTelegramText("* первый\n+ второй")
		assert.equal(bullets.text, "• первый\n• второй")
		assert.deepEqual(bullets.entities, [])
	})
})
