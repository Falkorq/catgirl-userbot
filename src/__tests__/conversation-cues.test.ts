import assert from "node:assert/strict"
import { it } from "node:test"
import {
	ambiguousFollowupPrompt,
	canInterruptAside,
	createConversationCues,
	cueHash,
} from "../conversation-cues.js"

const person = { chatId: "-100123", threadId: 7, senderId: "17" }
const other = { ...person, senderId: "18" }
const receipt = (text: string, id: number, incoming?: number) => ({
	answerHash: cueHash(text),
	receipt: id,
	incoming,
})

it("only drops ordinary chat asides, never requested work, code, links or long replies", () => {
	const answer = "иногда помогаю в группах\nещё люблю аниме"
	assert.ok(canInterruptAside("ты кошкодевочка?", answer))
	for (const request of [
		"напиши ответ",
		"мне бы код",
		"объясни",
		"составь список",
		"а".repeat(221),
	])
		assert.equal(canInterruptAside(request, answer), false, request)
	for (const output of ["`const a = 0`", "ссылка\nhttps://example.test", "1. шаг", "а".repeat(601)])
		assert.equal(canInterruptAside("ну как", output), false)
})

it("uses the visible bubble, not the rest of a generated answer, without reproducing DM text", () => {
	const visible = "я помогаю с модерацией в двух группах"
	const hint = ambiguousFollowupPrompt("А каких", visible)
	assert.match(hint ?? "", /речь о группах/u)
	assert.doesNotMatch(hint ?? "", /модерац|двух|геро/u)
	const both = ambiguousFollowupPrompt("а каких?", `${visible}\nлюблю героев аниме`)
	assert.match(both ?? "", /переспроси/u)
	assert.doesNotMatch(both ?? "", /речь о группах/u)
	assert.doesNotMatch(ambiguousFollowupPrompt("а какие", "скрытая фраза") ?? "", /скрытая фраза/u)
})

it("keeps a brief clarification tied to the current session and passes explicit topics through", () => {
	for (const text of ["а в каких", "какие именно?", "ну а про кого", "что ещё", "когда?"])
		assert.match(ambiguousFollowupPrompt(text) ?? "", /этой беседе/u, text)
	for (const text of [
		"А в каких группах ты помогаешь",
		"а каких героев",
		"новая серия уже вышла?",
		"не знаю каких",
		"/who",
		"кого\nудали",
	])
		assert.equal(ambiguousFollowupPrompt(text), undefined, text)
})

it("normalizes ё when comparing delivered words", () => {
	assert.equal(cueHash("о чём?"), cueHash("о чем?"))
	assert.equal(cueHash("О ЧЁМ?"), cueHash("о чем?"))
	assert.equal(cueHash("о чём"), cueHash("о чем"))
	assert.notEqual(cueHash("о чём?"), cueHash("о том?"))
})

it("does not treat ordinary greetings and acknowledgements as playful echoes", () => {
	for (const phrase of [
		"привет",
		"Привет!",
		"да",
		"Да)",
		"ок",
		"ОК!",
		"спасибо",
		"Спасибо!",
		"окей",
		"хорошо",
	]) {
		const cues = createConversationCues()
		cues.rememberAnswer(person, receipt(phrase, 10))
		assert.equal(cues.observeEcho(person, phrase, { incoming: 11 }), "none", phrase)
		assert.equal(cues.observeEcho(person, phrase, { incoming: 12 }), "none", phrase)
	}
	const cues = createConversationCues()
	cues.rememberAnswer(person, receipt("привет", 10))
	assert.equal(cues.observeEcho(person, "привет", { incoming: 11 }), "none")
	cues.rememberAnswer(person, receipt("и я тут", 12, 11))
	assert.equal(cues.observeEcho(person, "и я тут", { incoming: 13 }), "playful")
	assert.equal(cues.observeEcho(person, "и я тут", { incoming: 14 }), "quiet")
	assert.equal(cues.observeEcho(other, "и я тут", { incoming: 15 }), "playful")
})

it("lets one playful copy through and stops the next copy of the newly delivered answer", () => {
	const cues = createConversationCues()
	cues.rememberAnswer(person, receipt("тут я", 10))
	assert.equal(cues.observeEcho(person, "Тут   я!", { incoming: 11 }), "playful")
	cues.rememberAnswer(person, receipt("и я тут", 12, 11))
	assert.equal(cues.observeEcho(person, "и я тут", { incoming: 13, parentId: 12 }), "quiet")
	assert.equal(cues.observeEcho(person, "и я тут", { incoming: 14 }), "quiet")
	assert.equal(cues.observeEcho(other, "и я тут", { incoming: 15 }), "playful")
	assert.equal(cues.observeEcho(person, "новая тема", { incoming: 16 }), "none")
	assert.equal(cues.observeEcho(person, "и я тут", { incoming: 17 }), "playful")
})

it("never mutes a request, an actual question or a reply directed elsewhere", () => {
	for (const text of [
		"проверь",
		"скажи пожалуйста",
		"юки, помоги",
		"что думаешь",
		"точно?",
		"/warn",
	]) {
		const cues = createConversationCues()
		cues.rememberAnswer(person, receipt(text, 10))
		for (const incoming of [11, 12])
			assert.equal(cues.observeEcho(person, text, { incoming }), "none")
	}
	const cues = createConversationCues()
	cues.rememberAnswer(person, receipt("одинаково", 10))
	assert.equal(cues.observeEcho(person, "одинаково"), "playful")
	assert.equal(cues.observeEcho(person, "одинаково", { hasRequest: true }), "none")
	assert.equal(cues.observeEcho(person, "одинаково", { parentId: 9 }), "none")
	assert.equal(cues.observeEcho(person, "одинаково", { replyToYuki: false }), "none")
	assert.equal(cues.observeEcho(person, "одинаково"), "playful")
})

it("ignores duplicate deliveries and updates, other rooms, topics, accounts and DMs", () => {
	const cues = createConversationCues()
	cues.rememberAnswer(person, receipt("ответ", 20))
	for (const scope of [
		{ ...person, chatId: "-100456" },
		{ ...person, threadId: 8 },
	])
		assert.equal(cues.observeEcho(scope, "ответ"), "none")
	const dm = { ...person, chatId: "17" }
	cues.rememberAnswer(dm, receipt("ответ", 20))
	assert.equal(cues.observeEcho(dm, "ответ"), "none")
	assert.equal(cues.observeEcho(person, "ответ", { incoming: 19 }), "none")
	assert.equal(cues.observeEcho(person, "ответ", { incoming: 21 }), "playful")
	assert.equal(cues.observeEcho(person, "ответ", { incoming: 21 }), "none")
	cues.rememberAnswer(person, receipt("опоздала", 19))
	assert.equal(cues.observeEcho(person, "ответ", { incoming: 22 }), "quiet")
	assert.equal(createConversationCues().observeEcho(person, "ответ"), "none")
})

it("resets on an unrelated delivery, explicit clear or expiry", () => {
	let at = 1_000
	const cues = createConversationCues(() => at)
	cues.rememberAnswer(person, receipt("первый", 20))
	assert.equal(cues.observeEcho(person, "первый", { incoming: 21 }), "playful")
	cues.rememberAnswer(person, receipt("второй", 24, 23))
	assert.equal(cues.observeEcho(person, "второй", { incoming: 25 }), "playful")
	cues.rememberAnswer(other, receipt("другой", 26))
	assert.equal(cues.observeEcho(person, "другой"), "playful")
	at += 120_000
	assert.equal(cues.observeEcho(person, "другой"), "none")
	cues.rememberAnswer(person, receipt("снова", 28))
	cues.clear(person)
	assert.equal(cues.observeEcho(person, "снова"), "none")
})
