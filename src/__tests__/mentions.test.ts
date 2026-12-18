import assert from "node:assert/strict"
import { describe, it } from "node:test"

import {
	buildLocalMentionRegexes,
	collectMentionPatterns,
	matchesLocalMention,
} from "../mentions.js"

describe("group mention patterns", () => {
	it("matches the built-in persona name", () => {
		assert.equal(matchesLocalMention("привет, юки!", ["юки"]), true)
		assert.equal(matchesLocalMention("ЮКИ, ты тут?", ["юки"]), true)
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
