import assert from "node:assert/strict"
import { describe, it } from "node:test"
import type { Api } from "telegram"
import { createCommentThreadDetector, isStandaloneReaction } from "../comment-thread.js"
import { commentReplyFor, moderationTurn } from "../moderation-turn.js"

const chatId = "-1001234567890"
const channelId = "-1001987654321"
const group = { channelId: 1234567890 }
const source = { channelId: 1987654321 }
const foreign = { channelId: 1888888888 }
const forward = { fromId: source, channelPost: 5 }

function row(id: number, extra: object = {}) {
	return { id, peerId: group, ...extra } as unknown as Api.Message
}

function root(extra: object = {}) {
	return row(10, { fromId: source, fwdFrom: forward, ...extra })
}

function comment(replyToMsgId = 10, extra: object = {}) {
	return row(30, { replyTo: { replyToMsgId, ...extra } })
}

describe("discussion group comments", () => {
	it("recognizes a standalone reaction but preserves questions and specific observations", () => {
		for (const text of ["Классное аниме", "фильм топ!", "очень круто", "огонь 🔥"])
			assert.equal(isStandaloneReaction(text), true)
		for (const text of [
			"Классное аниме?",
			"классное аниме но финал странный",
			"Юки, топ?",
			"не очень",
			"люди помогите",
			"season 2 or 3?",
		])
			assert.equal(isStandaloneReaction(text), false)
	})

	it("never carries a tool's reply target into another account, chat, or DM", async () => {
		await moderationTurn.run(
			{ chatId, accountId: "one", commentReplyId: 18, senderId: "1", disabled: false },
			async () => {
				await Promise.resolve()
				assert.equal(commentReplyFor(chatId, "one"), 18)
				assert.equal(commentReplyFor(channelId, "one"), undefined)
				assert.equal(commentReplyFor("1234567890", "one"), undefined)
				assert.equal(commentReplyFor(chatId, "two"), undefined)
			},
		)
		assert.equal(commentReplyFor(chatId, "one"), undefined)
	})
	it("identifies direct comments and jumps straight to the top of nested threads", async () => {
		for (const message of [comment(), comment(20, { replyToTopId: 10, replyToPeerId: group })]) {
			const ids: number[] = []
			const detect = createCommentThreadDetector()
			const fetch = async (id: number) => {
				ids.push(id)
				return root()
			}
			assert.equal(await detect({ chatId, message, fetch }), true)
			assert.deepEqual(ids, [10])
		}
	})

	it("follows local replies through Yuki's own comment when the top ID is absent", async () => {
		const detect = createCommentThreadDetector()
		const ids: number[] = []
		const fetch = async (id: number) => {
			ids.push(id)
			if (id === 20) return row(20, { out: true, replyTo: { replyToMsgId: 15 } })
			if (id === 15) return row(15, { replyTo: { replyToMsgId: 10 } })
			return root()
		}
		assert.equal(await detect({ chatId, channelId, message: comment(20), fetch }), true)
		assert.deepEqual(ids, [20, 15, 10])
	})

	it("checks the channel even on cache hits and accepts the linked source of a repost", async () => {
		const detect = createCommentThreadDetector()
		let reads = 0
		const input = {
			chatId,
			message: comment(),
			fetch: async () => {
				reads++
				return root({
					fwdFrom: { fromId: foreign, channelPost: 7, savedFromPeer: source, savedFromMsgId: 5 },
				})
			},
		}
		assert.equal(await detect({ ...input, channelId: String(source.channelId) }), true)
		assert.equal(await detect({ ...input, channelId: String(foreign.channelId) }), false)
		assert.equal(await detect({ ...input, channelId }), true)
		assert.equal(reads, 1)
	})

	it("ignores manual forwards, unrelated roots and incomplete metadata", async () => {
		for (const candidate of [
			row(10),
			root({ fromId: { userId: 1 } }),
			root({ fromId: foreign }),
			root({ fromId: group, fwdFrom: { ...forward, fromId: group } }),
			root({ fwdFrom: { ...forward, imported: true } }),
			root({ fwdFrom: { ...forward, channelPost: 0 } }),
			root({ fwdFrom: { ...forward, savedFromPeer: foreign, savedFromMsgId: 1 } }),
			root({ fwdFrom: undefined }),
			root({ viaBotId: 42 }),
			root({ peerId: foreign }),
			root({ id: 11 }),
			root({ replyTo: { replyToMsgId: 5 } }),
		]) {
			const detect = createCommentThreadDetector()
			assert.equal(
				await detect({ chatId, message: comment(), fetch: async () => candidate }),
				false,
			)
		}
	})

	it("does not fetch for ordinary messages, forums, foreign replies or invalid IDs", async () => {
		let reads = 0
		const fetch = async () => {
			reads++
			return root()
		}
		const detect = createCommentThreadDetector()
		for (const message of [
			row(20),
			root(),
			comment(20, { forumTopic: true, replyToTopId: 10 }),
			comment(20, { replyToScheduled: true }),
			comment(20, { replyToPeerId: foreign, replyToTopId: 10 }),
			comment(20, { replyToPeerId: { chatId: group.channelId } }),
			comment(20, { replyToTopId: 25 }),
			comment(20, { replyToTopId: -1 }),
			comment(30),
			comment(0),
			comment(1.5),
			row(30, { peerId: foreign, replyTo: { replyToMsgId: 10 } }),
		]) {
			assert.equal(await detect({ chatId, message, fetch }), false)
		}
		assert.equal(reads, 0)
	})

	it("does not reuse results for another group or cache lookup failures", async () => {
		const detect = createCommentThreadDetector()
		const input = { chatId, message: comment() }
		assert.equal(
			await detect({ ...input, fetch: async () => Promise.reject(new Error("offline")) }),
			false,
		)
		assert.equal(await detect({ ...input, fetch: async () => undefined }), false)
		assert.equal(await detect({ ...input, fetch: async () => root() }), true)
		const other = {
			chatId: `-100${foreign.channelId}`,
			message: row(30, { peerId: foreign, replyTo: { replyToMsgId: 10 } }),
			fetch: async () => row(10, { peerId: foreign }),
		}
		assert.equal(await detect(other), false)
	})

	it("coalesces concurrent reads and bounds traversal when no root is known", async () => {
		const detect = createCommentThreadDetector()
		const ids: number[] = []
		const fetch = async (id: number) => {
			ids.push(id)
			return row(id, { replyTo: { replyToMsgId: id - 1 } })
		}
		const input = { chatId, message: comment(20), fetch }
		assert.deepEqual(await Promise.all([detect(input), detect(input)]), [false, false])
		assert.deepEqual(ids, [20, 19, 18, 17])
	})

	it("releases a stalled lookup on timeout and accepts a later retry", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] })
		const detect = createCommentThreadDetector()
		const input = { chatId, message: comment() }
		const result = detect({ ...input, fetch: () => new Promise(() => {}) })
		t.mock.timers.tick(2500)
		assert.equal(await result, false)
		assert.equal(await detect({ ...input, fetch: async () => root() }), true)
	})

	it("evicts old metadata and rechecks the root after five minutes", async (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: 1000 })
		const detect = createCommentThreadDetector()
		let reads = 0
		const fetch = async (id: number) => {
			reads++
			return root({ id })
		}
		const check = (id: number) =>
			detect({ chatId, message: row(500, { replyTo: { replyToMsgId: id } }), fetch })
		for (let id = 1; id <= 257; id++) assert.equal(await check(id), true)
		assert.equal(await check(1), true)
		assert.equal(await check(1), true)
		assert.equal(reads, 258)
		t.mock.timers.tick(300_000)
		assert.equal(await check(1), true)
		assert.equal(reads, 259)
	})
})
