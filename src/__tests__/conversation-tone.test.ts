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
	t += 60_000
	f.observe(topic, "7", 11, "я отсюда не выйду")
	assert.ok(f.active(topic, "7", 11))
	assert.ok(!f.active(topic, "8", 11))
	assert.ok(!f.active("chat/3", "7", 11))
	assert.ok(!f.active("other/2", "7", 11))
	assert.ok(!f.active(topic, "7", 9))
	assert.doesNotMatch(toneGuidance("это приватная деталь", true)!, /приватная|опозориться/u)
	assert.equal(stickerIntent("пришли стикер"), "requested")
	t += 130_000
	assert.ok(!f.active(topic, "7", 12))
	f.observe(topic, "7", 13, "я в истерике")
	assert.ok(f.active(topic, "7", 13))
	f.observe(topic, "7", 14, "мне уже лучше")
	assert.ok(!f.active(topic, "7", 14))
	f.observe(topic, "7", 15, "страшно красивый постер")
	assert.ok(!f.active(topic, "7", 15))
})

it("clears the pause on laughter, a topic shift and after three minutes", () => {
	let t = 1000
	const f = createToneContext(() => t)
	const topic = "chat/2"
	let id = 20
	const observe = (text: string) => {
		const current = id++
		f.observe(topic, "7", current, text)
		return f.active(topic, "7", current)
	}
	assert.equal(observe("мне плохо"), true)
	assert.equal(observe("ахах"), false)
	assert.equal(observe("я плачу"), true)
	assert.equal(observe("сменим тему, давай про игры"), false)
	assert.equal(observe("мне плохо"), true)
	assert.equal(observe("кстати, что там с релизом?"), false)
	assert.equal(observe("мне плохо"), true)
	t += 179_000
	assert.equal(f.active(topic, "7", id), true)
	t += 1000
	assert.equal(f.active(topic, "7", id), false)
})

it("does not enter support mode for hyperbole or ordinary complaints", () => {
	const f = createToneContext(() => 1000)
	let id = 1
	for (const text of [
		"я переживаю за матч",
		"я переживаю, успею ли",
		"я не выдержу эту жару",
		"я не выдержу этот матч",
		"мне обидно",
		"мне больно",
	]) {
		assert.equal(seriousPair(text, ""), false, text)
		f.observe("chat/1", "7", id, text)
		assert.equal(f.active("chat/1", "7", id), false, text)
		id += 1
	}
	for (const text of [
		"мне плохо",
		"я плачу",
		"не хочу жить",
		"у меня паническая атака",
		"я в панике",
		"я не выдержу",
		"я очень переживаю",
	]) {
		assert.equal(seriousPair(text, ""), true, text)
		f.observe("chat/2", "8", id, text)
		assert.equal(f.active("chat/2", "8", id), true, text)
		id += 1
	}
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
		"кто умрёт: я или он",
		"кто умрет, ты или я",
		"кем ты пожертвуешь",
		"кем пожертвуешь",
		"дилемма вагонетки",
		"кого ты переедешь, меня или его",
	])
		assert.equal(seriousPair(text, ""), true, text)
	assert.match(toneGuidance("кто умрёт: я или он", false) ?? "", /дилемм/u)
	for (const text of [
		"кто умрёт",
		"кто умрет",
		"кто выжил в конце фильма?",
		"кто кого убьет в новом сезоне?",
		"кто умрёт в следующей серии?",
		"кто из персонажей выжил?",
		"кто бы выжил в игре престолов?",
		"кого переедет машина",
		"ты что, он же умрёт?",
		"ты что, не смотрел? там все умрут",
		"ты бы посмотрел сериал, там все умрут",
	]) {
		assert.equal(seriousPair(text, ""), false, text)
		assert.equal(toneGuidance(text, false), undefined, text)
	}
})

it("keeps sincere distress when the speaker denies joking", () => {
	const f = createToneContext(() => 1000)
	let id = 1
	for (const text of [
		"мне плохо, это не шутка",
		"мне плохо, я не шучу",
		"мне страшно, мне не смешно",
	]) {
		assert.equal(seriousPair(text, ""), true, text)
		f.observe("chat/3", "7", id, text)
		assert.equal(f.active("chat/3", "7", id), true, text)
		id += 1
	}
	f.observe("chat/3", "7", id, "мне плохо")
	assert.equal(f.active("chat/3", "7", id), true)
	id += 1
	f.observe("chat/3", "7", id, "мне плохо, я не шучу")
	assert.equal(f.active("chat/3", "7", id), true)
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
