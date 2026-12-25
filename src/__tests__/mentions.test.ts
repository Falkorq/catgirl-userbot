import assert from "node:assert/strict"
import { describe, it } from "node:test"

import {
	buildLocalMentionRegexes,
	collectMentionPatterns,
	groupAddressText,
	matchesLocalMention,
} from "../mentions.js"

describe("group mention patterns", () => {
	it("matches the built-in persona name", () => {
		assert.equal(matchesLocalMention("привет, юки!", ["юки"]), true)
		assert.equal(matchesLocalMention("ЮКИ, ты тут?", ["юки"]), true)
	})

	it("recognizes the default English and stretched Russian name variants with word boundaries", () => {
		const patterns = collectMentionPatterns({ configuredPatterns: [] })
		for (const text of ["юки", "юкиии", "Yuki", "yuki, ты тут?", "привет юкиии!"])
			assert.equal(matchesLocalMention(text, patterns), true, text)
		for (const text of ["Yukiko", "yukihira", "myuki", "yuki_demo", "@yukiko", "юкии", "клюки"])
			assert.equal(matchesLocalMention(text, patterns), false, text)
		assert.equal(groupAddressText([{ message: "Yuki, help" }]), "yuki, help")
		assert.equal(groupAddressText([{ message: "юкиии, ты тут?" }]), "юкиии, ты тут?")
	})

	it("keeps an English apostrophe while still masking quoted spans", () => {
		const text = "I don't know, 'quote' later"
		const visible = groupAddressText([{ message: text }])
		assert.match(visible, /i don't know, /u)
		assert.doesNotMatch(visible, /quote/u)
		assert.equal(visible.length, text.length)
		const withName = groupAddressText([{ message: "I don't know, 'Yuki' later" }])
		assert.match(withName, /don't/u)
		assert.doesNotMatch(withName, /yuki/u)
		assert.equal(
			matchesLocalMention(withName, collectMentionPatterns({ configuredPatterns: [] })),
			false,
		)
		assert.equal(groupAddressText([{ message: "'Yuki' ping" }]).trim(), "ping")
	})

	it("keeps an explicit question to Yuki while suppressing third-person references", () => {
		const patterns = collectMentionPatterns({ configuredPatterns: [] })
		for (const text of ["вопрос к Юки", "у меня вопрос к Юки", "вопросик к юки?"]) {
			const visible = groupAddressText([{ message: text }])
			assert.match(visible, /юки/u, text)
			assert.equal(matchesLocalMention(visible, patterns), true, text)
		}
		for (const text of [
			"а юки еще не на сервере?",
			"это пост Юки про котов",
			"куратор, спроси у юки",
			"он про юки?",
			"что там у Yuki",
			"скажи юки спасибо",
		])
			assert.equal(
				matchesLocalMention(groupAddressText([{ message: text }]), patterns),
				false,
				text,
			)
	})

	it("recognizes third-person verbs and direct questions without a comma", () => {
		const patterns = collectMentionPatterns({ configuredPatterns: [] })
		const matches = (text: string) =>
			matchesLocalMention(groupAddressText([{ message: text }]), patterns)
		for (const text of [
			"Я вчера видел Юки, она смешно упала",
			"Я вчера видела Юки",
			"Я вижу Юки",
			"Я люблю Юки",
			"Я обожаю Юки",
			"Я ненавижу Юки",
			"Я сказал Юки, что это плохая идея",
			"Она сказала Юки",
			"Он говорил Юки",
			"Я спросил Юки",
			"Он позвал Юки, но она не пришла",
			"Она звала Юки",
			"Я передал Юки, что ты звала",
			"Я знаю Юки",
			"Он знает Юки",
			"Я слышал Юки",
			"расскажи про Юки",
			"расскажи о Юки",
		])
			assert.equal(matches(text), false, text)
		for (const text of [
			"Юки может помочь?",
			"Юки может?",
			"Юки не знает?",
			"Юки знает?",
			"Юки на сервере?",
			"Юки в онлайне?",
			"Юки пишет?",
			"Юки, можешь помочь?",
			"Юки не спит?",
			"Юки тут?",
			"а Юки может помочь?",
		])
			assert.equal(matches(text), true, text)
		for (const text of [
			"а юки еще не на сервере?",
			"почему юки не видит сообщения?",
			"а Юки вообще может заходить в профили?",
			"Юки не отвечает",
			"юки сказала что посмотрит",
		])
			assert.equal(matches(text), false, text)
	})

	it("does not match a substring inside another word", () => {
		assert.equal(matchesLocalMention("это клюки, а не юки", ["юки"]), true)
		assert.equal(matchesLocalMention("это клюки", ["юки"]), false)
	})

	it("matches @username and account names", () => {
		assert.equal(matchesLocalMention("@yuki_demo ping", ["@yuki_demo"]), true)
		assert.equal(matchesLocalMention("Yuki, help", ["Yuki"]), true)
		assert.equal(matchesLocalMention("Yuki<3", ["Yuki <3"]), false)
	})

	it("combines configured, group and identity patterns", () => {
		const patterns = collectMentionPatterns({
			configuredPatterns: ["бот"],
			groupPatterns: ["ассистент"],
			identity: { id: "1", username: "yuki_demo", names: ["Yuki"] },
		})
		assert.equal(matchesLocalMention("юки", patterns), true)
		assert.equal(matchesLocalMention("бот", patterns), true)
		assert.equal(matchesLocalMention("ассистент", patterns), true)
		assert.equal(matchesLocalMention("@yuki_demo", patterns), true)
		assert.equal(matchesLocalMention("Yuki", patterns), true)
	})

	it("ignores too-short patterns", () => {
		assert.deepEqual(buildLocalMentionRegexes(["я", "@"]), [])
	})
})
