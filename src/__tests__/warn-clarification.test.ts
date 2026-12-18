import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
	classifyWarnClarification,
	createWarnClarificationStore,
	type WarnClarificationKey,
} from "../warn-clarification.js"

describe("warn clarification", () => {
	it("normalizes a concrete insult reason", () => {
		assert.equal(
			classifyWarnClarification("оскорбление индивидуальных интересов в сторону владельца"),
			"оскорбление",
		)
	})
	it("accepts a recorded reason with a short prefix", () => {
		assert.equal(classifyWarnClarification("фиксирую нарушение — за спам"), "спам")
		for (const text of [
			"оскорбление индивидуальных интересов :(",
			"за оскорбление",
			"фиксирую нарушение - оскорбление личных индивидуальных интересов в сторону владельца.",
		])
			assert.equal(classifyWarnClarification(text), "оскорбление", text)
	})
	it("recognizes other canonical reasons", () => {
		assert.equal(classifyWarnClarification("причина: угрозы"), "угрозы")
		assert.equal(classifyWarnClarification("нарушение — реклама"), "реклама")
		assert.equal(classifyWarnClarification("за травлю"), "травля")
		assert.equal(classifyWarnClarification("ПРИЧИНА: провокация."), "провокация")
	})
	it("rejects questions, examples and quoted text", () => {
		assert.equal(classifyWarnClarification("это оскорбление?"), undefined)
		assert.equal(classifyWarnClarification("например, оскорбление"), undefined)
		assert.equal(classifyWarnClarification("> оскорбление"), undefined)
	})
	it("rejects negated or ambiguous reasons", () => {
		assert.equal(classifyWarnClarification("это не оскорбление"), undefined)
		assert.equal(classifyWarnClarification("оскорбление и спам"), undefined)
		assert.equal(classifyWarnClarification("мне не нравится"), undefined)
		for (const text of [
			"он не виноват в спаме",
			"оскорбления не было",
			"обидно",
			"это спам но не давай варн",
			"если это спам",
			"забань за спам",
			"спам, но это шутка",
			"«спам»",
			"спам?",
			"флуд или спам",
			"спам\nза рекламу",
			"спам @другой",
			"спам от участника 3333",
			"разрешаю",
		])
			assert.equal(classifyWarnClarification(text), undefined, text)
	})
	it("replaces a pending request for the same staff and chat", () => {
		const store = createWarnClarificationStore(() => 1000)
		const key: WarnClarificationKey = { accountId: "a", chatId: "c", actorId: "7" }
		store.open({
			key,
			originalMessageId: 1,
			targetUserId: "9",
			requestMessageId: 2,
			questionMessageId: 3,
		})
		store.open({
			key,
			originalMessageId: 4,
			targetUserId: "10",
			requestMessageId: 5,
			questionMessageId: 6,
		})
		assert.equal(store.get(key)?.targetUserId, "10")
		assert.equal(store.size(), 1)
	})
	it("consumes only the matching question and expires", () => {
		let now = 1000
		const store = createWarnClarificationStore(() => now, 100)
		const key: WarnClarificationKey = { accountId: "a", chatId: "c", actorId: "7" }
		store.open({
			key,
			originalMessageId: 1,
			targetUserId: "9",
			requestMessageId: 2,
			questionMessageId: 3,
		})
		assert.equal(store.consume(key, { questionMessageId: 4 }), undefined)
		assert.equal(store.consume(key, { questionMessageId: 3 })?.targetUserId, "9")
		store.open({
			key,
			originalMessageId: 1,
			targetUserId: "9",
			requestMessageId: 2,
			questionMessageId: 3,
		})
		now = 1100
		assert.equal(store.get(key), undefined)
	})
	it("supports explicit cancellation", () => {
		const store = createWarnClarificationStore()
		const key: WarnClarificationKey = { accountId: "a", chatId: "c", actorId: "7" }
		store.open({
			key,
			originalMessageId: 1,
			targetUserId: "9",
			requestMessageId: 2,
			questionMessageId: 3,
		})
		assert.equal(store.cancel(key), true)
		assert.equal(store.cancel(key), false)
	})
})
