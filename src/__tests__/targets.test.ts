import assert from "node:assert/strict"
import { describe, it } from "node:test"

import {
	formatTelegramTarget,
	indexReplyTo,
	parseNumericId,
	parseTelegramTarget,
} from "../targets.js"

describe("Telegram targets", () => {
	it("parses direct and group targets", () => {
		assert.deepEqual(parseTelegramTarget("user:123"), {
			chatId: "123",
			chatType: "direct",
			target: "user:123",
		})
		assert.deepEqual(parseTelegramTarget("group:-1001234567890"), {
			chatId: "-1001234567890",
			chatType: "group",
			target: "group:-1001234567890",
		})
		assert.equal(parseTelegramTarget("-1001234567890")?.chatType, "group")
		assert.equal(parseTelegramTarget("telegram-userbot:group:-100123")?.chatId, "-100123")
	})

	it("keeps both group senders on the same group target", () => {
		const target = formatTelegramTarget("-1001234567890", "group")
		assert.equal(target, "group:-1001234567890")
		assert.equal(parseTelegramTarget(target)?.target, target)
	})

	it("parses numeric reply ids only", () => {
		assert.equal(parseNumericId("123"), 123)
		assert.equal(parseNumericId("user:123"), 123)
		assert.equal(parseNumericId("-100123"), undefined)
		assert.equal(parseNumericId("abc"), undefined)
	})

	it("normalizes empty reply ids", () => {
		assert.equal(indexReplyTo("  "), null)
		assert.equal(indexReplyTo(undefined), null)
		assert.equal(indexReplyTo(42), "42")
	})
})
