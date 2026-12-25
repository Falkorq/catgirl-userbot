import assert from "node:assert/strict"
import { describe, it } from "node:test"

import type { GroupDecisionInput, GroupTurnGateInput } from "../decision.js"
import { computeGroupDecision, resolveGroupTurnGate } from "../decision.js"

const base: GroupDecisionInput = {
	isGroup: true,
	isMentioned: false,
	isCommand: false,
	text: "привет",
	senderId: "a",
	chat: {
		topic: "silver palace",
		topicKeywords: ["silver", "palace"],
		topicUpdatedAt: "2026-12-14T12:00:00.000Z",
		interest: 50,
		patience: 60,
		provocationsBySender: {},
		ignoredStreak: 0,
	},
	global: { sociability: 60, playfulness: 60, patience: 60, activity: 60 },
	now: new Date("2026-12-14T12:00:00Z"),
	threshold: 0.55,
	cooldownMs: 45_000,
}

describe("group decision", () => {
	it("always dispatches mentions and commands", () => {
		const mention = computeGroupDecision({ ...base, isMentioned: true })
		assert.equal(mention.dispatch, true)
		assert.equal(mention.score, 1)
		assert.deepEqual(mention.reasons, ["mention"])
		const command = computeGroupDecision({ ...base, isCommand: true })
		assert.equal(command.dispatch, true)
		assert.equal(command.score, 1)
	})

	it("dispatches a topical question", () => {
		const result = computeGroupDecision({ ...base, text: "что там по silver palace?" })
		assert.equal(result.dispatch, true)
		assert.ok(result.score >= 0.55)
		assert.equal(Number(result.score.toFixed(2)), 0.83)
	})

	it("matches whole topic words and phrases only, regardless of case or punctuation", () => {
		const chat = { ...base.chat, topicKeywords: ["кот", "silver palace"] }
		for (const text of ["про скотч", "про quicksilver palace", "про silver palaces"]) {
			const result = computeGroupDecision({ ...base, chat, text })
			assert.equal(result.reasons.includes("topic"), false, text)
			assert.equal(result.dispatch, false, text)
		}
		for (const text of ["где КОТ?", "что с «Silver Palace»?"]) {
			const result = computeGroupDecision({ ...base, chat, text })
			assert.equal(result.reasons.includes("topic"), true, text)
			assert.equal(result.dispatch, true, text)
		}
	})

	it("does not score a stale topic before the next decay pass", () => {
		const result = computeGroupDecision({
			...base,
			text: "про silver palace",
			now: new Date("2026-12-14T14:00:00Z"),
		})
		assert.equal(result.reasons.includes("topic"), false)
		assert.equal(result.dispatch, false)
	})

	it("stays silent for an unrelated short message", () => {
		const result = computeGroupDecision({ ...base, text: "ауч" })
		assert.equal(result.dispatch, false)
	})

	it("penalizes repeated provocations and low patience", () => {
		const result = computeGroupDecision({
			...base,
			text: "что там по silver palace?",
			chat: {
				...base.chat,
				patience: 20,
				provocationsBySender: { a: { count: 3, windowStartedAt: base.now.toISOString() } },
			},
		})
		assert.equal(result.dispatch, false)
	})

	it("starts cooldown at visible participation, including a nonverbal response", () => {
		const result = computeGroupDecision({
			...base,
			text: "что там по silver palace?",
			chat: {
				...base.chat,
				lastParticipationAt: new Date(base.now.getTime() - 10_000).toISOString(),
			},
		})
		assert.equal(result.dispatch, false)
		assert.ok(result.reasons.includes("cooldown"))
	})

	it("keeps the smart cooldown as a hard gate under drifted high state and chance", () => {
		const result = computeGroupDecision({
			...base,
			text: "что там по silver palace?",
			global: { ...base.global, sociability: 100, activity: 100 },
			chat: {
				...base.chat,
				interest: 100,
				energy: 100,
				ignoredStreak: 3,
				lastParticipationAt: new Date(base.now.getTime() - 10_000).toISOString(),
			},
			participationChance: 1,
			random: () => {
				throw new Error("cooldown must not roll participationChance")
			},
		})
		assert.equal(result.dispatch, false)
		assert.ok(result.reasons.includes("cooldown"))
		assert.equal(
			computeGroupDecision({
				...base,
				text: "silver",
				threshold: 0,
				chat: {
					...base.chat,
					interest: 100,
					lastParticipationAt: new Date(base.now.getTime() - 1_000).toISOString(),
				},
			}).dispatch,
			false,
		)
	})

	it("does not charge a silent model turn or extend a previous cooldown", () => {
		const lastDispatchAt = new Date(base.now.getTime() - 10_000).toISOString()
		const earlier = new Date(base.now.getTime() - base.cooldownMs).toISOString()
		for (const lastParticipationAt of [undefined, earlier]) {
			const result = computeGroupDecision({
				...base,
				text: "как тебе silver?",
				chat: { ...base.chat, lastDispatchAt, lastParticipationAt },
			})
			assert.equal(result.dispatch, true)
			assert.equal(result.reasons.includes("cooldown"), false)
		}
	})

	it("honors a legacy visible reply and ignores a future timestamp", () => {
		for (const seconds of [-10, 10]) {
			const lastReplyAt = new Date(base.now.getTime() + seconds * 1000).toISOString()
			const result = computeGroupDecision({
				...base,
				text: "как тебе silver?",
				chat: { ...base.chat, lastReplyAt },
			})
			assert.equal(result.dispatch, seconds > 0)
		}
	})

	it("uses energy from this chat for ordinary participation", () => {
		const input = { ...base, text: "silver", isReply: true, threshold: 0.65 }
		assert.equal(
			computeGroupDecision({ ...input, chat: { ...base.chat, energy: 60 } }).dispatch,
			true,
		)
		assert.equal(
			computeGroupDecision({ ...input, chat: { ...base.chat, energy: 20 } }).dispatch,
			false,
		)
	})

	it("lets ignored silence offset drained energy and interest on a relevant topic", () => {
		const low = { ...base.chat, energy: 20, interest: 35 }
		assert.equal(computeGroupDecision({ ...base, text: "silver", chat: low }).dispatch, false)
		assert.equal(
			computeGroupDecision({ ...base, text: "silver", chat: { ...low, ignoredStreak: 3 } })
				.dispatch,
			true,
		)
		assert.equal(
			computeGroupDecision({ ...base, text: "кто там?", chat: { ...low, ignoredStreak: 3 } })
				.dispatch,
			true,
		)
	})

	it("always dispatches direct messages", () => {
		const result = computeGroupDecision({ ...base, isGroup: false, text: "ауч" })
		assert.equal(result.dispatch, true)
		assert.equal(result.score, 1)
		assert.deepEqual(result.reasons, ["direct"])
	})

	it("ignores an invalid participation timestamp", () => {
		const result = computeGroupDecision({
			...base,
			text: "что там по silver palace?",
			chat: { ...base.chat, lastParticipationAt: "not-a-date" },
		})
		assert.equal(result.dispatch, true)
	})

	it("treats a leading question word as a question", () => {
		const result = computeGroupDecision({ ...base, text: "почему молчишь" })
		assert.ok(result.reasons.includes("question"))
	})

	it("recognizes casual questions without bypassing smart-mode thresholds or cooldowns", () => {
		const text = "а чо там с silver palace"
		assert.ok(computeGroupDecision({ ...base, text }).dispatch)
		assert.equal(computeGroupDecision({ ...base, text, threshold: 1 }).dispatch, false)
		assert.equal(
			computeGroupDecision({
				...base,
				text,
				chat: { ...base.chat, lastReplyAt: base.now.toISOString() },
			}).dispatch,
			false,
		)
		for (const line of [
			"как же мне нравится silver palace",
			"«как там silver palace?»",
			"а ты молодец",
		]) {
			assert.equal(
				computeGroupDecision({ ...base, text: line }).reasons.includes("question"),
				false,
				line,
			)
		}
	})

	it("clamps the score at zero", () => {
		const result = computeGroupDecision({
			...base,
			global: { sociability: 0, playfulness: 0, patience: 0, activity: 0 },
			chat: {
				...base.chat,
				interest: 0,
				patience: 0,
				ignoredStreak: 0,
				provocationsBySender: { a: { count: 4, windowStartedAt: base.now.toISOString() } },
				lastParticipationAt: new Date(base.now.getTime() - 1_000).toISOString(),
			},
		})
		assert.equal(result.score, 0)
		assert.equal(result.dispatch, false)
	})

	it("returns the same decision for identical inputs", () => {
		const input: GroupDecisionInput = { ...base, text: "что там по silver palace?" }
		assert.deepEqual(computeGroupDecision(input), computeGroupDecision(input))
	})

	it("adds exactly 0.10 for a reply", () => {
		const plain = computeGroupDecision({ ...base, text: "silver" })
		const reply = computeGroupDecision({ ...base, text: "silver", isReply: true })
		assert.equal(Number((reply.score - plain.score).toFixed(2)), 0.1)
		assert.equal(reply.reasons.includes("reply"), true)
	})

	it("dispatches a reply that would otherwise miss the threshold", () => {
		const plain = computeGroupDecision({ ...base, text: "silver", threshold: 0.6 })
		assert.equal(plain.dispatch, false)
		const reply = computeGroupDecision({ ...base, text: "silver", isReply: true, threshold: 0.6 })
		assert.equal(reply.dispatch, true)
	})

	it("honors participationChance after the score qualifies, with injectable RNG", () => {
		const text = "что там по silver palace?"
		assert.equal(
			computeGroupDecision({ ...base, text, participationChance: 0.5, random: () => 0.49 })
				.dispatch,
			true,
		)
		assert.equal(
			computeGroupDecision({ ...base, text, participationChance: 0.5, random: () => 0.5 }).dispatch,
			false,
		)
		assert.equal(
			computeGroupDecision({ ...base, text, participationChance: 0, random: () => 0 }).dispatch,
			false,
		)
		assert.equal(
			computeGroupDecision({ ...base, text, participationChance: 1, random: () => 0.99 }).dispatch,
			true,
		)
		let rolled = false
		assert.equal(
			computeGroupDecision({
				...base,
				text: "ауч",
				participationChance: 1,
				random: () => {
					rolled = true
					return 0
				},
			}).dispatch,
			false,
		)
		assert.equal(rolled, false)
	})
})

const gateBase: GroupTurnGateInput = {
	isMentioned: false,
	isCommand: false,
	participation: "smart",
	text: "привет",
	senderId: "a",
	chat: base.chat,
	global: base.global,
	now: base.now,
	threshold: 0.55,
	cooldownMs: 45_000,
}

const participationModes = ["mention", "smart", "always"] as const

describe("group turn gate", () => {
	it("offers a recognized continuation during cooldown except in mention-only mode", () => {
		for (const participation of participationModes) {
			const gate = resolveGroupTurnGate({
				...gateBase,
				participation,
				text: "кот в опенинге",
				isContinuation: true,
				chat: { ...gateBase.chat, lastParticipationAt: base.now.toISOString() },
			})
			assert.equal(gate.dispatch, participation !== "mention")
			assert.equal(gate.reason, participation === "mention" ? "mention-mode" : "continuation")
		}
	})

	it("always dispatches mentions regardless of participation", () => {
		for (const participation of participationModes) {
			const gate = resolveGroupTurnGate({ ...gateBase, isMentioned: true, participation })
			assert.equal(gate.dispatch, true)
			assert.equal(gate.reason, "mention")
		}
	})

	it("always dispatches commands regardless of participation", () => {
		for (const participation of participationModes) {
			const gate = resolveGroupTurnGate({ ...gateBase, isCommand: true, participation })
			assert.equal(gate.dispatch, true)
			assert.equal(gate.reason, "command")
		}
	})

	it("prefers mention over command", () => {
		const gate = resolveGroupTurnGate({
			...gateBase,
			isMentioned: true,
			isCommand: true,
			participation: "mention",
		})
		assert.equal(gate.dispatch, true)
		assert.equal(gate.reason, "mention")
	})

	it("blocks a non-mention in mention mode", () => {
		const gate = resolveGroupTurnGate({ ...gateBase, participation: "mention" })
		assert.equal(gate.dispatch, false)
		assert.equal(gate.reason, "mention-mode")
	})

	it("dispatches a non-mention in always mode", () => {
		const gate = resolveGroupTurnGate({ ...gateBase, participation: "always" })
		assert.equal(gate.dispatch, true)
		assert.equal(gate.reason, "always")
	})

	it("dispatches a topical question in smart mode", () => {
		const gate = resolveGroupTurnGate({
			...gateBase,
			text: "что там по silver palace?",
		})
		assert.equal(gate.dispatch, true)
		assert.equal(gate.reason, "smart")
		assert.equal(gate.decision?.dispatch, true)
	})

	it("stays silent for an unrelated short message in smart mode", () => {
		const gate = resolveGroupTurnGate({ ...gateBase, text: "ауч" })
		assert.equal(gate.dispatch, false)
		assert.equal(gate.reason, "smart-silent")
		assert.equal(gate.decision?.dispatch, false)
	})

	it("passes the reply term through the gate", () => {
		const gate = resolveGroupTurnGate({ ...gateBase, text: "silver", isReply: true })
		assert.equal(gate.dispatch, true)
		assert.equal(gate.reason, "smart")
	})

	it("passes participationChance and the RNG through the smart gate", () => {
		const text = "что там по silver palace?"
		assert.equal(
			resolveGroupTurnGate({ ...gateBase, text, participationChance: 0.5, random: () => 0.9 })
				.dispatch,
			false,
		)
		assert.equal(
			resolveGroupTurnGate({ ...gateBase, text, participationChance: 0.5, random: () => 0.1 })
				.dispatch,
			true,
		)
	})
})
