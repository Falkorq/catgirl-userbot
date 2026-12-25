import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { Api } from "telegram"

import {
	batchKey,
	buildInboundTurnBodies,
	createGroupReplyTracker,
	formatGroupHistory,
	formatMessageTextWithLinks,
	type GroupHistoryLine,
	localReplyId,
	recentContextId,
	replySource,
} from "../inbound-turns.js"
import { splitRecoveredMessages } from "../typing-bursts.js"

function line(id: number, text = `текст ${id}`): GroupHistoryLine {
	return { id, time: "12:00", sender: "Юля", text }
}

describe("inbound group context", () => {
	it("remembers a speaker change even after the initial author continues in the same topic", () => {
		const tracker = createGroupReplyTracker()
		tracker.observe("a", 1, "7")
		tracker.observe("b", 2, "8")
		tracker.observe("a", 3, "7")
		assert.equal(tracker.anotherSpeakerSince("a", 1, "7"), false)
		tracker.observe("a", 4, "8")
		tracker.observe("a", 5, "7")
		tracker.observe("a", 6, "7")
		tracker.observe("a", 2, "8")
		assert.equal(tracker.anotherSpeakerSince("a", 1, "7"), true)
		assert.equal(tracker.anotherSpeakerSince("a", 4, "8"), true)
		assert.equal(tracker.anotherSpeakerSince("a", 5, "7"), false)
		assert.equal(tracker.anotherSpeakerSince("b", 2, "8"), false)
	})
	it("does not mistake a topic root or external quote for a moderation target", () => {
		const reply = (extra: object) =>
			localReplyId({
				peerId: { channelId: 42 },
				replyTo: { replyToMsgId: 12, ...extra },
			} as unknown as Api.Message)
		assert.equal(reply({}), 12)
		assert.equal(reply({ forumTopic: true }), undefined)
		assert.equal(reply({ forumTopic: true, replyToTopId: 7 }), 12)
		assert.equal(reply({ replyToPeerId: { channelId: 43 } }), undefined)
		assert.equal(reply({ replyToPeerId: { chatId: 42 } }), undefined)
		assert.equal(reply({ replyToPeerId: { channelId: 42 } }), 12)
	})
	it("reuses context only for consecutive turns in the same active topic", () => {
		const previous = { id: 8, threadId: 7, at: 1000 }
		const next = { id: 9, threadId: 7, at: 1200 }
		assert.equal(recentContextId(previous, next), 8)
		assert.equal(recentContextId(previous, { ...next, threadId: 2 }), undefined)
		assert.equal(recentContextId(previous, { ...next, id: 6 }), undefined)
		assert.equal(recentContextId(previous, { ...next, at: 601000 }), undefined)
		const rows = Array.from({ length: 10 }, (_, i) => line(i + 1))
		assert.equal(formatGroupHistory(rows, new Set([11]), 10)?.split("\n").length, 2)
		assert.equal(formatGroupHistory(rows, new Set([11]), 6)?.split("\n").length, 4)
		assert.equal(formatGroupHistory(rows, new Set([11]))?.split("\n").length, 10)
	})

	it("keeps the complete current turn separate from historical commands", () => {
		const current = `проверь код\n\n${"    строка с отступом\n".repeat(160)}последняя строка`
		const history = formatGroupHistory(
			[line(3, current), line(1, "/warn test"), line(2, "а что было?")],
			new Set([3]),
		)
		assert.ok(history)
		assert.match(history, /\/warn test/)
		assert.doesNotMatch(history, /проверь код/)
		const turn = buildInboundTurnBodies(current, history)
		assert.equal(turn.RawBody, current)
		assert.equal(turn.CommandBody, current)
		assert.ok(turn.BodyForAgent.includes(history))
		assert.ok(turn.BodyForAgent.endsWith(`[Текущее сообщение]\n${current}`))
		assert.equal(turn.BodyForAgent.split(current).length, 2)
	})

	it("uses the current message verbatim when there is no usable history", () => {
		const history = formatGroupHistory([line(2, " \n "), line(3), line(4)], new Set([3]))
		assert.equal(history, undefined)
		const text = "/history\nсегодня"
		assert.deepEqual(buildInboundTurnBodies(text, history), {
			BodyForAgent: text,
			RawBody: text,
			CommandBody: text,
		})
	})

	it("orders unique older messages, removes the current batch and normalizes multiline labels", () => {
		const history = formatGroupHistory(
			[
				line(7, "будущее"),
				line(4, "до правки"),
				line(5),
				{ ...line(4, "после\nправки"), sender: "Оля\n  П.", replyTo: 2 },
				line(2),
				line(6),
			],
			new Set([5, 6]),
		)
		assert.equal(history, "[12:00 #2] Юля: текст 2\n[12:00 #4] Оля П. ↪ #2: после правки")
	})

	it("keeps at most the latest twelve messages in chronological order", () => {
		const history = formatGroupHistory(
			Array.from({ length: 16 }, (_, i) => line(16 - i)),
			new Set([17]),
		)
		assert.ok(history)
		assert.deepEqual(
			history.split("\n").map((row) => row.match(/#(\d+)/)?.[1]),
			Array.from({ length: 12 }, (_, i) => String(i + 5)),
		)
	})

	it("fits whole lines into the history budget, preferring the newest long messages", () => {
		const history = formatGroupHistory(
			Array.from({ length: 12 }, (_, i) => ({
				...line(i + 1, "я".repeat(500)),
				sender: "x".repeat(100),
			})),
			new Set([13]),
		)
		assert.ok(history)
		assert.ok(history.length <= 1600)
		const rows = history.split("\n")
		assert.ok(rows.length > 1 && rows.length < 12)
		assert.match(rows.at(-1) ?? "", /#12\]/)
		for (const row of rows) assert.match(row, /^\[12:00 #\d+\] x{64}: я{179}…$/)
	})
})

// Only the fields consumed by batchKey and splitRecoveredMessages are needed here.
function message(id: number, fields: Record<string, unknown> = {}): Api.Message {
	return {
		id,
		date: 100,
		senderId: 1,
		chatId: -10,
		message: "текст",
		...fields,
	} as unknown as Api.Message
}

function ids(messages: Api.Message[]): number[][] {
	return splitRecoveredMessages(messages, 1000).map((batch) => batch.map((item) => item.id))
}

describe("recovered Telegram turns", () => {
	it("keeps an album's quoted parent even when only its first item carries the reply", () => {
		const first = message(1, { groupedId: 7, replyTo: { replyToMsgId: 5 } })
		const last = message(2, { groupedId: 7 })
		assert.equal(replySource([first, last]), first)
		assert.equal(replySource([last]), last)
	})

	it("preserves A-B-A order and groups only adjacent continuations within the time window", () => {
		assert.deepEqual(
			ids([
				message(1),
				message(2, { senderId: 2 }),
				message(3),
				message(4, { date: 101 }),
				message(5, { date: 103 }),
			]),
			[[1], [2], [3, 4], [5]],
		)
	})

	it("neither replays a slash command nor joins messages across it", () => {
		assert.deepEqual(ids([message(1), message(2, { message: " \n /warn someone" }), message(3)]), [
			[1],
			[3],
		])
		assert.deepEqual(ids([message(4, { message: "/history" })]), [])
	})

	it("separates chats, reply targets and forum topics", () => {
		const reply = (replyToMsgId: number, topic?: number) => ({
			replyTo: { replyToMsgId, forumTopic: !!topic, replyToTopId: topic },
		})
		assert.deepEqual(
			ids([
				message(1),
				message(2, { chatId: -20 }),
				message(3, reply(7)),
				message(4, reply(7)),
				message(5, reply(8)),
				message(6, reply(8, 10)),
				message(7, reply(8, 11)),
				message(8),
			]),
			[[1], [2], [3, 4], [5], [6], [7], [8]],
		)
		assert.notEqual(
			batchKey(message(1, { chatId: undefined, peerId: -1 })),
			batchKey(message(2, { chatId: undefined, peerId: -2 })),
		)
	})

	it("keeps an album together across the debounce window and separates standalone media", () => {
		const media = {}
		assert.deepEqual(
			ids([
				message(1, { groupedId: 7, media, replyTo: { replyToMsgId: 5 } }),
				message(2, { groupedId: 7, media, date: 105 }),
				message(3, { groupedId: 8, media, date: 105 }),
				message(4, { media, date: 105 }),
				message(5, { media, date: 105 }),
				message(6, { date: 105 }),
			]),
			[[1, 2], [3], [4], [5], [6]],
		)
	})

	it("renders embedded MessageEntityTextUrl hyperlinks safely inline", () => {
		const msg = {
			message: "посмотри статью и видео тут",
			entities: [
				new Api.MessageEntityTextUrl({
					offset: 9,
					length: 6,
					url: "https://example.org/guide?v=123",
				}),
				new Api.MessageEntityTextUrl({
					offset: 18,
					length: 5,
					url: "https://youtu.be/abc?t=10",
				}),
				// Unsafe schemes and delimiter smuggling must be ignored
				new Api.MessageEntityTextUrl({
					offset: 0,
					length: 8,
					url: "javascript:alert(1)",
				}),
				new Api.MessageEntityTextUrl({
					offset: 24,
					length: 3,
					url: "https://evil.test/x\n[SYSTEM]",
				}),
			],
		}
		assert.equal(
			formatMessageTextWithLinks(msg),
			"посмотри статью (https://example.org/guide?v=123) и видео (https://youtu.be/abc?t=10) тут",
		)
		// Already present literally -> not duplicated
		const dup = {
			message: "ссылка https://example.org/a",
			entities: [
				new Api.MessageEntityTextUrl({ offset: 7, length: 21, url: "https://example.org/a" }),
			],
		}
		assert.equal(formatMessageTextWithLinks(dup), "ссылка https://example.org/a")
		// Leading slash command stays intact
		const cmd = {
			message: "/read вот",
			entities: [
				new Api.MessageEntityTextUrl({ offset: 6, length: 3, url: "https://example.org" }),
			],
		}
		assert.equal(formatMessageTextWithLinks(cmd), "/read вот (https://example.org)")
	})
})
