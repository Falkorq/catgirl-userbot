import assert from "node:assert/strict"
import { describe, it } from "node:test"

import {
	clearNonverbalActionsForChat,
	consumeNonverbalAction,
	rememberNonverbalAction,
} from "../nonverbal.js"

describe("nonverbal action markers", () => {
	it("remembers an action at the given timestamp", () => {
		const actions = new Map<string, number>()
		rememberNonverbalAction(actions, "42", 1_000)
		assert.equal(actions.get("42"), 1_000)
	})

	it("consumes and deletes a fresh marker", () => {
		const actions = new Map<string, number>([["42", 1_000]])
		assert.equal(consumeNonverbalAction(actions, "42", 1_500, 120_000), true)
		assert.equal(actions.size, 0)
	})

	it("deletes a stale marker but returns false", () => {
		const actions = new Map<string, number>([["42", 1_000]])
		assert.equal(consumeNonverbalAction(actions, "42", 121_001, 120_000), false)
		assert.equal(actions.size, 0)
	})

	it("matches alternate numeric forms of the same chat id", () => {
		const supergroup = new Map<string, number>([["-1001234567890", 1_000]])
		assert.equal(consumeNonverbalAction(supergroup, "1234567890", 1_500, 120_000), true)
		assert.equal(supergroup.size, 0)

		const raw = new Map<string, number>([["1234567890", 1_000]])
		assert.equal(consumeNonverbalAction(raw, "-1001234567890", 1_500, 120_000), true)
		assert.equal(raw.size, 0)
	})

	it("clears every matching variant without touching other chats", () => {
		const actions = new Map<string, number>([
			["-1001234567890", 1_000],
			["1234567890", 2_000],
			["-1234567890", 3_000],
			["777", 4_000],
		])
		clearNonverbalActionsForChat(actions, "-1001234567890")
		assert.equal(actions.size, 1)
		assert.equal(actions.has("777"), true)
	})

	it("returns false when no marker matches", () => {
		const actions = new Map<string, number>([["777", 1_000]])
		assert.equal(consumeNonverbalAction(actions, "42", 1_500, 120_000), false)
		assert.equal(actions.has("777"), true)
	})
})
