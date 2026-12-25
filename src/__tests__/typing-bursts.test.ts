import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { Api } from "telegram"

import {
	breakTextBatch,
	createDirectOpenings,
	createNameCorrectionTracker,
	isDirectCheckIn,
	isTypingCorrection,
	splitRecoveredMessages,
	textBatchDelayMs,
} from "../typing-bursts.js"

function message(text: string, fields: object = {}): Api.Message {
	return { message: text, senderId: 1, chatId: 2, ...fields } as unknown as Api.Message
}

function batch(...texts: string[]): Api.Message[] {
	return texts.map((text) => message(text))
}

describe("typing bursts", () => {
	it("keeps a configured post preview with its operator's request in either order", () => {
		const request = message("юки поправь подпись")
		const url = "https://t.me/main_feed/42"
		const preview = message(url, {
			media: new Api.MessageMediaWebPage({} as never),
			entities: [new Api.MessageEntityUrl({ offset: 0, length: url.length })],
		})
		assert.equal(breakTextBatch([request], preview, true), false)
		assert.equal(breakTextBatch([preview], request, true), false)
		assert.equal(breakTextBatch([request], preview), true)
		assert.equal(breakTextBatch([preview], message("обнови", { senderId: 99 }), true), true)
		assert.equal(breakTextBatch([preview], message("обнови", { fwdFrom: {} }), true), true)
		assert.equal(
			breakTextBatch(
				[request],
				message("пост", {
					entities: [new Api.MessageEntityTextUrl({ offset: 0, length: 4, url })],
				}),
				true,
			),
			false,
		)
	})
	it("waits for a dependent fragment, not every short remark", () => {
		for (const prefix of [
			"Юки, а можешь",
			"я тут подумала",
			"хотел спросить",
			"расскажи про",
			"дело в том что",
			"я хочу чтобы",
			"мне кажется",
			"если честно",
			"я тут подумал,",
		]) {
			assert.equal(textBatchDelayMs(batch(prefix), 1200, 0, true), 3200, prefix)
			assert.equal(textBatchDelayMs(batch(prefix), 1200, 0, false), 2400, prefix)
			assert.equal(textBatchDelayMs(batch(prefix), 0, 0, true), 0)
			assert.equal(textBatchDelayMs(batch(prefix), 1200, 8900, true), 1200)
		}
		for (const closed of [
			"отлично",
			"вчера успел",
			"ты можешь?",
			"я подумал и решил",
			"я уже тут",
			"выглядит классно",
			"https://example.com/про",
		]) {
			assert.equal(textBatchDelayMs(batch(closed), 1200, 0, true), 1200, closed)
		}
		const parts = ["я тут подумал", "а если", "всё-таки попробовать завтра"].map((x, i) =>
			message(x, { id: i + 1, date: i * 3 }),
		)
		assert.deepEqual(splitRecoveredMessages(parts, 1200, undefined, true), [parts])
		assert.equal(textBatchDelayMs(parts, 1200, 6000, true), 1200)
	})

	it("splits separate questions and requests even inside the usual time window", () => {
		for (const [left, right] of [
			["Юки, когда премьера?", "сколько серий?"],
			["где посмотреть", "а кто озвучивал"],
			["покажи постер", "а найди новый трейлер"],
			["как дела?", "а что по игре"],
			["вчера дочитал", "кстати другая тема"],
			["смотрел в кино", "ещё вопрос"],
		]) {
			const a = message(left, { id: 1, date: 1 }),
				b = message(right, { id: 2, date: 2 })
			assert.equal(breakTextBatch([a], b), true, right)
			assert.deepEqual(splitRecoveredMessages([a, b], 1200), [[a], [b]])
		}
		for (const [left, right] of [
			["слушай", "когда выйдет?"],
			["как думаешь", "какой лучше?"],
			["как дела", "твои?"],
			["какой сезон", "у этого аниме?"],
			["ты уже смотрела?", "или нет?"],
			["я хотел спросить", "где это скачать"],
			["юки", "как дела"],
			["мне тут интересно", "как тебе сериал?"],
		])
			assert.equal(breakTextBatch(batch(left), message(right)), false, right)
	})

	it("keeps chat, speaker, topic, quote, command, album and length boundaries", () => {
		const ordinary = message("а вот если", { id: 10 })
		for (const fields of [
			{ chatId: "3" },
			{ senderId: "3" },
			{ id: 9 },
			{ message: "/warn" },
			{ message: "> чей-то вопрос" },
			{ replyTo: { replyToMsgId: 7 } },
			{ replyTo: { forumTopic: true, replyToMsgId: 7 } },
			{ fwdFrom: {} },
			{ groupedId: 14 },
			{ media: {} },
			{ viaBotId: 8 },
			{ entities: [{}] },
			{ message: "я".repeat(2401) },
		]) {
			const next = message("продолжение", { id: 11, ...fields })
			assert.equal(breakTextBatch([ordinary], next), true)
		}
		const sameParent = { replyTo: { replyToMsgId: 7 } }
		assert.equal(
			breakTextBatch([message("первая", sameParent)], message("вторая", sameParent)),
			false,
		)
		const bothQuoted = { replyTo: { replyToMsgId: 7, quoteText: "цитата" } }
		assert.equal(
			breakTextBatch([message("первая", bothQuoted)], message("вторая", bothQuoted)),
			true,
		)
		const topic = { replyTo: { forumTopic: true, replyToMsgId: 7 } }
		assert.equal(
			breakTextBatch([message("я хотел спросить", topic)], message("как дела", topic)),
			false,
		)
		assert.equal(breakTextBatch(batch(...Array(8).fill("дальше")), message("ещё")), true)
	})
	it("replays the three separate 08:36 DM sends as one turn, including after reconnect", () => {
		const rows = ["юки", "как дела", "твои"].map((text, i) =>
			message(text, { date: 17 + 2 * i, id: 10 + i }),
		)
		assert.equal(textBatchDelayMs(rows.slice(0, 1), 1200, 0, true), 3200)
		assert.equal(textBatchDelayMs(rows.slice(0, 2), 1200, 2000, true), 3200)
		assert.equal(textBatchDelayMs(rows, 1200, 4000, true), 1200)
		assert.deepEqual(splitRecoveredMessages(rows, 1200, undefined, true), [rows])
		assert.equal(splitRecoveredMessages(rows, 1200).length, 3)
		assert.equal(splitRecoveredMessages(rows, 0, undefined, true).length, 3)
		assert.equal(textBatchDelayMs(batch("юки"), 4500, 0, true), 4500)
		for (const text of ["юки?", "как дела?", "я уже тут", "/help", "твои", "как дела на работе"]) {
			assert.equal(textBatchDelayMs(batch(text), 1200, 0, true), 1200, text)
		}
		for (const text of ["юки\nкак дела\nтвои", "как ты?", "как у тебя дела", "юки, как настроение"])
			assert.ok(isDirectCheckIn(text))
		for (const text of [
			"как дела у куратора",
			"как дела\nс проектом",
			"юки\nпроверь профиль",
			"как ты думаешь",
		])
			assert.ok(!isDirectCheckIn(text))
	})
	it("suppresses only a pending name response or a redundant late pronoun, never the question", () => {
		const track = createDirectOpenings()
		const ping = message("юки", { id: 1 }),
			question = message("как дела", { id: 2 }),
			tail = message("твои", { id: 3 })
		const end = track.begin([ping], 0)
		track.arrive(question, 4000, true)
		assert.ok(track.omitted(ping))
		track.begin([question], 4000)
		end?.()
		track.arrive(tail, 8500, true)
		assert.ok(!track.omitted(question))
		assert.ok(track.omitted(tail))
		for (const [extra, delta, ordinary] of [
			[{ senderId: 99 }, 4000, true],
			[{ chatId: 99 }, 4000, true],
			[{ fwdFrom: {} }, 4000, true],
			[{ replyTo: { replyToMsgId: 6 } }, 4000, true],
			[{ media: {} }, 4000, true],
			[{}, 8100, true],
			[{}, 4000, false],
		] as const) {
			const a = message("юки", { id: 4 })
			const finish = track.begin([a], 0)
			track.arrive(message("как дела", { id: 5, ...extra }), delta, ordinary)
			assert.ok(!track.omitted(a))
			finish?.()
		}
		for (const text of ["как патч", "твои планы?", "а мои?", "твоё сообщение", "покажи фото"]) {
			const fresh = message(text, { id: 40 })
			track.begin([question], 0)
			track.arrive(fresh, 4000, true)
			assert.ok(!track.omitted(fresh))
			assert.ok(!track.omitted(question))
		}
	})
	it("distinguishes a plain correction of a name in a prior quote from an actual call", () => {
		for (const [who, where, words, at, expected] of [
			["a", "chat", "Юки", 5000, true],
			["a", "chat", "юки?", 5000, false],
			["a", "chat", "Юки ты тут", 5000, false],
			["a", "chat", "Юки", 18000, false],
			["b", "chat", "Юки", 5000, false],
			["a", "other", "Юки", 5000, false],
		] as const) {
			const corrected = createNameCorrectionTracker()
			assert.equal(
				corrected("chat", "a", message("как юик", { replyTo: { replyToMsgId: 15 } }), 0),
				false,
			)
			assert.equal(corrected("chat", "a", message("ой"), 1300), false)
			assert.equal(corrected(where, who, message(words), at), expected)
		}
		const fresh = createNameCorrectionTracker()
		fresh("chat", "a", message("ой"), 0)
		assert.equal(fresh("chat", "a", message("Юки"), 2000), false)
	})
	it("treats a message ending in юи or yui as another name, not a юки typo", () => {
		for (const text of ["как юи", "как юи.", "привет, yui", "спроси у yui!", "напиши юи"]) {
			const corrected = createNameCorrectionTracker()
			assert.equal(corrected("chat", "a", message(text), 0), false, text)
			assert.equal(corrected("chat", "a", message("ой"), 1300), false, text)
			assert.equal(corrected("chat", "a", message("юки"), 5000), false, text)
		}
	})
	it("keeps tracking юик, юкии and explicit asterisk corrections", () => {
		for (const typo of ["как юик", "как юкии"]) {
			for (const fix of ["*юки", "юки*"]) {
				const corrected = createNameCorrectionTracker()
				assert.equal(corrected("chat", "a", message(typo), 0), false, typo)
				assert.equal(corrected("chat", "a", message(fix), 3000), true, `${typo} -> ${fix}`)
			}
		}
	})
	it("does not merge a recovered opt-out into another sentence", () => {
		const rows = [
			message("привет", { date: 1 }),
			message("не запоминай", { date: 1 }),
			message("ладно", { date: 1 }),
		]
		assert.deepEqual(
			splitRecoveredMessages(rows, 1200, (t) => t === "не запоминай"),
			rows.map((item) => [item]),
		)
	})
	it("also recognizes a corrected greeting and a partial opening, preserving the configured minimum", () => {
		assert.equal(textBatchDelayMs(batch("ghbdtn"), 1200, 0), 8000)
		assert.equal(isTypingCorrection(batch("ghbdtn", "привет, как дела")), true)
		assert.equal(isTypingCorrection(batch("ghbdtn", "ой", "юки")), false)
		assert.equal(textBatchDelayMs(batch("слушай"), 1200, 0), 2800)
		assert.equal(textBatchDelayMs(batch("слушай а как"), 1200, 0), 1200)
		assert.equal(textBatchDelayMs(batch("ой"), 3500, 0), 3500)
	})
	it("reconstructs the burst after a restart without joining separate requests", () => {
		const rows = [
			message(".rb", { date: 1 }),
			message("ой", { date: 7 }),
			message("юки", { date: 14 }),
			message("новый вопрос", { date: 17 }),
		]
		assert.deepEqual(splitRecoveredMessages(rows, 1200), [rows.slice(0, 3), [rows[3]]])
		assert.deepEqual(
			splitRecoveredMessages(rows, 0),
			rows.map((item) => [item]),
		)
		assert.equal(
			splitRecoveredMessages([message(".rb", { date: 1 }), message("юки", { date: 10 })], 1200)
				.length,
			2,
		)
	})
	it("waits across a six-second pause and a seven-second pause, then resumes normal timing", () => {
		const messages = batch(".rb", "ой", "юки")
		assert.equal(textBatchDelayMs(messages.slice(0, 1), 1200, 0), 8000)
		assert.equal(textBatchDelayMs(messages.slice(0, 2), 1200, 6000), 8000)
		assert.equal(textBatchDelayMs(messages, 1200, 13_000), 1200)
		assert.equal(isTypingCorrection(messages), true)
		assert.deepEqual(messages, batch(".rb", "ой", "юки"))
	})

	it("caps the whole layout correction at 16 seconds and respects disabled batching", () => {
		assert.equal(textBatchDelayMs(batch(".rb", "ой"), 1200, 9000), 7000)
		assert.equal(textBatchDelayMs(batch(".rb", "ой", "юки"), 1200, 15_800), 200)
		assert.equal(textBatchDelayMs(batch(".rb", "ой", "юки"), 1200, 16_100), 0)
		for (const messages of [batch(".rb"), batch(".rb", "ой"), batch("ой")]) {
			assert.equal(textBatchDelayMs(messages, 0, 0), 0)
		}
	})

	it("only extends a standalone interjection briefly", () => {
		for (const text of ["ой", "Ойй!", " упс… "]) {
			assert.equal(textBatchDelayMs(batch(text), 1200, 0), 2800)
			assert.equal(textBatchDelayMs(batch(text, "дальше"), 1200, 900), 1200)
			assert.equal(textBatchDelayMs(batch("привет", text), 1200, 900), 1200)
		}
	})

	it("leaves ordinary messages, commands, questions and file names alone", () => {
		for (const text of [
			"юки",
			"а",
			"да",
			"ой?",
			"/ой",
			".rb?",
			"main.rb",
			"файл .rb",
			".rb как дела",
		]) {
			assert.equal(textBatchDelayMs(batch(text), 650, 0), 650, text)
		}
		for (const text of ["ой?", "/help", "что", "юки?", "ой, это про ruby"]) {
			assert.equal(textBatchDelayMs(batch(".rb", text), 650, 5000), 650, text)
		}
	})

	it("ignores media, quotes, forwards, formatted snippets and unrelated senders", () => {
		for (const fields of [
			{ media: {} },
			{ groupedId: 1 },
			{ fwdFrom: {} },
			{ replyTo: { replyToMsgId: 42 } },
			{ entities: [{ className: "MessageEntityCode" }] },
		]) {
			assert.equal(textBatchDelayMs([message(".rb", fields)], 700, 0), 700)
			assert.equal(textBatchDelayMs([message("ой", fields)], 700, 0), 700)
			assert.equal(isTypingCorrection([message(".rb", fields), message("юки")]), false)
		}
		for (const fields of [{ senderId: 7 }, { chatId: 8 }]) {
			const start = [message(".rb"), message("ой", fields)]
			assert.equal(textBatchDelayMs(start, 700, 2000), 700)
			assert.equal(isTypingCorrection([...start, message("юки")]), false)
			assert.equal(isTypingCorrection([message(".rb"), message("юки", fields)]), false)
		}
	})

	it("requires an actual name correction, with or without a hesitation", () => {
		assert.equal(isTypingCorrection(batch(" .RB ", "Юки, ты тут?")), true)
		assert.equal(isTypingCorrection(batch(">rb", "упс", "*юки", "привет")), true)
		for (const texts of [
			[],
			[".rb"],
			[".rb", "ой"],
			["ой", "юки"],
			["example.rb", "юки"],
			[".rb", "ой", "другой файл"],
			[".rb", "юки.rb"],
			[".rb", "юкина"],
			[".rb", "расширение", "юки"],
		]) {
			assert.equal(isTypingCorrection(batch(...texts)), false, texts.join(" / "))
		}
	})
})
