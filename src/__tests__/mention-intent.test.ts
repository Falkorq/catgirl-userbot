import assert from "node:assert/strict"
import { it } from "node:test"
import type { Api } from "telegram"
import { groupAddressText, isNativeAddressed, matchesLocalMention } from "../mentions.js"

const identity = { id: "99", username: "test_yuki" }
const matches = (message: string) =>
	matchesLocalMention(groupAddressText([{ message }]), ["юки", "Yuki", "@test_yuki", "помощница"])

it("keeps direct questions, middle vocatives, real handles and custom aliases", () => {
	for (const text of [
		"Юки?",
		"посмотри пост юки, ты его видела?",
		"ЮКИ, ты тут?",
		"а ты, юки, как думаешь?",
		"что скажешь юки?",
		"Я не согласен. Юки можешь проверить?",
		"глянь, Юки, вот ссылка",
		"И как Юки ты это поняла?",
		"спроси у @test_yuki",
		"а помощница тут?",
		"Юки, это она так написала «Юки молчит»?",
		"Куратор, спроси у Юки. Юки, ты как?",
	])
		assert.ok(matches(text), text)
})

it("does not promote a passing reference, comparison or third-person question to a summons", () => {
	for (const text of [
		"такой же ии как юки",
		"пост юки",
		"а юки еще не на сервере?",
		"это пост Юки про котов",
		"куратор, спроси у юки",
		"он про юки?",
		"скажи юки спасибо",
		"а Юки вообще может заходить в профили?",
		"Юки не отвечает",
		"юки сказала что посмотрит",
		"что там у Yuki",
		"та же история с юки",
		"почему юки не видит сообщения?",
		"о Юки говорили",
		"у ю\u200bки спроси",
	]) {
		assert.equal(matches(text), false, text)
		assert.doesNotMatch(groupAddressText([{ message: text }]), /юки|yuki/iu)
	}
})

it("masks links, code, actual Telegram formatting, quotations and forwards only for address matching", () => {
	for (const text of [
		"он сказал «юки, когда патч?»",
		"он написал “юки, ты тут?”",
		'он писал "Юки"',
		"Юкино имя",
		"> Юки, подскажи\nэто кто?",
		"пример \x60юки\x60",
		"\x60\x60\x60\nюки, привет\n\x60\x60\x60",
		"https://t.me/example/юки",
		"www.site.test/Yuki",
		"hey@yuki.example",
		"t.me/test/@test_yuki",
	])
		assert.equal(matches(text), false, text)
	const quoted = { message: "Юки, помоги", fwdFrom: {}, mentioned: true }
	assert.equal(groupAddressText([quoted]), "")
	assert.equal(isNativeAddressed(quoted, identity), false)
	assert.equal(groupAddressText([quoted, { message: "Юки?" }]), "юки?")
	const message = "😺 Юки и Куратор"
	for (const className of [
		"MessageEntityCode",
		"MessageEntityPre",
		"MessageEntityBlockquote",
		"MessageEntityTextUrl",
		"MessageEntityUrl",
	]) {
		const input = { message, entities: [{ className, offset: 3, length: 3 }] }
		assert.equal(groupAddressText([input]), "😺     и куратор")
		assert.equal(input.message, message)
	}
})

it("checks active native mentions by ID or username even if their text looks like a third person", () => {
	const entity = { className: "MessageEntityMentionName", offset: 2, length: 4, userId: 99 }
	const m = { message: "а Ника тут?", mentioned: true, entities: [entity] }
	assert.ok(isNativeAddressed(m, identity))
	assert.equal(isNativeAddressed({ ...m, entities: [{ ...entity, userId: 7 }] }, identity), false)
	assert.equal(
		isNativeAddressed(
			{ ...m, entities: [entity, { className: "MessageEntityBlockquote", offset: 0, length: 6 }] },
			identity,
		),
		false,
	)
	const tag = { className: "MessageEntityMention", offset: 1, length: 10 }
	assert.equal(
		isNativeAddressed(
			{ message: "«@test_yuki» ну ок", mentioned: true, entities: [tag] },
			identity,
		),
		false,
	)
	assert.ok(
		isNativeAddressed(
			{
				message: "«@test_yuki» @test_yuki",
				mentioned: true,
				entities: [tag, { ...tag, offset: 13 }],
			},
			identity,
		),
	)
	assert.equal(
		isNativeAddressed({ message: "\x60@test_yuki\x60 ещё", mentioned: true }, identity),
		false,
	)
	assert.equal(isNativeAddressed({ message: "Юки", mentioned: false }, identity), false)
})

// Check the actual GramJS types without opening a Telegram connection.
const compileTelegramTypes = (message: Api.Message) => [
	isNativeAddressed(message, identity),
	groupAddressText([message]),
]
void compileTelegramTypes
