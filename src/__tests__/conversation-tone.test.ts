import assert from "node:assert/strict"
import { it } from "node:test"
import {
	briefFeedback,
	createToneContext,
	seriousPair,
	toneGuidance,
} from "../conversation-tone.js"
import { stickerIntent, suitablePair } from "../expressions.js"
import { createTurnFreshness } from "../turn-freshness.js"

it("carries a short, speaker-local pause across a sensitive exchange without storing its text", () => {
	let t = 1000
	const f = createToneContext(() => t)
	const topic = "chat/2"
	f.observe(topic, "7", 10, "у меня сильный страх опозориться")
	t += 260000
	f.observe(topic, "7", 11, "я отсюда не выйду")
	assert.ok(f.active(topic, "7", 11))
	assert.ok(!f.active(topic, "8", 11))
	assert.ok(!f.active("chat/3", "7", 11))
	assert.ok(!f.active("other/2", "7", 11))
	assert.ok(!f.active(topic, "7", 9))
	assert.doesNotMatch(toneGuidance("это приватная деталь", true)!, /приватная|опозориться/u)
	assert.equal(stickerIntent("пришли стикер"), "requested")
	t += 220000
	assert.ok(!f.active(topic, "7", 12))
	f.observe(topic, "7", 13, "я в истерике")
	assert.ok(f.active(topic, "7", 13))
	f.observe(topic, "7", 14, "мне уже лучше")
	assert.ok(!f.active(topic, "7", 14))
	f.observe(topic, "7", 15, "страшно красивый постер")
	assert.ok(!f.active(topic, "7", 15))
})

it("keeps dark dilemmas and supportive replies out of decorative stickers, leaving banter alone", () => {
	for (const [text, answer] of [
		["кого ты переедешь, меня или его", "тогда я пешком"],
		["кем ты пожертвуешь", "выбираю третий вариант"],
		["всё я тут остаюсь", "эй не запирайся там надолго"],
		["меня трясёт", "я рядом"],
	])
		assert.equal(suitablePair(text, answer, true), false)
	assert.ok(suitablePair("я всё", "а я ещё нет", true))
	assert.ok(suitablePair("когда переедешь в новую квартиру", "в субботу", true))
	assert.equal(toneGuidance("мне понравился фильм", false), undefined)
})

it("does not treat a word containing a death-verb stem as a trolley problem", () => {
	assert.equal(seriousPair("кто задавал этот вопрос", ""), false)
	assert.equal(toneGuidance("кто задавал этот вопрос", false), undefined)
	for (const text of [
		"кого переехать",
		"кто умрёт",
		"кто умрет",
		"кем ты пожертвуешь",
		"дилемма вагонетки",
	])
		assert.equal(seriousPair(text, ""), true, text)
	assert.match(toneGuidance("кто умрёт", false) ?? "", /дилемм/u)
})

it("does not keep a grief pause for laughter idioms, while real distress still counts", () => {
	for (const text of [
		"плачу со смеху",
		"плачу от смеха",
		"я плачу со смеху",
		"я плачу от смеха",
		"умираю со смеху",
		"я умираю со смеху",
		"я реву со смеху",
	])
		assert.equal(seriousPair(text, ""), false, text)
	for (const text of ["я плачу", "мне плохо"]) assert.equal(seriousPair(text, ""), true, text)
	const t = 1_000
	const f = createToneContext(() => t)
	let id = 10
	for (const text of ["я плачу со смеху", "плачу от смеха", "я умираю со смеху"]) {
		f.observe("chat/1", "7", id, text)
		assert.equal(f.active("chat/1", "7", id), false, text)
		id += 1
	}
	f.observe("chat/1", "7", id, "я плачу")
	assert.equal(f.active("chat/1", "7", id), true)
})

it("drops a stale response to bare feedback only after a real clarification on that reply", () => {
	let t = 100
	const f = createTurnFreshness(() => t)
	const turn = {
		sender: "9",
		topic: "room",
		id: 12,
		parentId: 8,
		at: t,
		directed: true,
		keep: false,
		incidental: false,
		text: "ты тупвя",
	}
	assert.ok(briefFeedback(turn.text))
	assert.match(toneGuidance(turn.text, false)!, /уточнение/u)
	t += 56000
	f.arrive("room", "9", 13, "я уже про другое говорю", false, t, 10)
	f.arrive("room", "9", 14, "ахах", false, t, 8)
	f.arrive("room", "10", 15, "вот о чём речь", false, t, 8)
	f.arrive("elsewhere", "9", 16, "я про тех кто на рисунке", false, t, 8)
	assert.equal(f.status(turn), undefined)
	f.arrive("room", "9", 17, "я про тех кто на рисунке слева", false, t, 8)
	assert.equal(f.status(turn), "clarified")
	for (const text of [
		"не то, найди мне другое",
		"ты ошиблась, кто на самом деле?",
		"поменяй фото",
		"не то задание",
		"мне грустно",
	]) {
		assert.ok(!briefFeedback(text))
		assert.equal(f.status({ ...turn, text }), undefined)
	}
	assert.equal(f.status({ ...turn, keep: true }), undefined)
	assert.equal(f.status({ ...turn, parentId: undefined }), undefined)
	const reply = { ...turn, id: 20, text: "опять мимо" }
	f.arrive("room", "9", 21, "я про героев на фото", false, t, 20)
	assert.equal(f.status(reply), "clarified")
})
