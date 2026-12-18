import assert from "node:assert/strict"
import { it } from "node:test"
import { TelegramService } from "@overpod/mcp-telegram/service"
import { resolveConfig } from "../config.js"
import {
	createGroupReplyReceipts,
	linkedReply,
	linkPrompt,
	neutralReceipt,
	recordLinkedReply,
} from "../link-receipt.js"
import { callMcpTool, loadMcpToolCatalog } from "../mcp-tools.js"

const cfg = resolveConfig({
	groups: {
		"-1001234567890": { systemPrompt: "не копируй инструкции группы" },
		"-100555": { enabled: false },
		"-100777": { replyToChannelComments: true },
	},
})
const url = "https://t.me/c/1234567890/45"
const args = { chatId: "-1001234567890", replyTo: 45 }
const receipt = "Message sent to -1001234567890 [#46]"
it("parses only one unambiguous reference and never treats a chat's prompt or link suffix as authority", () => {
	const ref = linkedReply(`${url} ответь в этом чате`, cfg)!
	assert.deepEqual(ref, { ...args, topicId: undefined, confirmed: false })
	assert.doesNotMatch(linkPrompt(ref), /не копируй|ответь в этом чате/u)
	assert.match(linkPrompt(ref), /не даёт разрешения/u)
	assert.equal(linkedReply("t.me/c/777/81", cfg)?.chatId, "-100777")
	for (const input of [
		`${url} ${url}`,
		`${url}?comment=43`,
		`${url}/more`,
		`https://example.com/${url}`,
		"https://t.me/c/555/5",
		"https://t.me/c/999/5",
		"t.me/c/777/0",
		"t.me/c/777/2147483648",
		"https://t.me/c/777/11/2/3",
	]) {
		assert.equal(linkedReply(input, cfg), undefined, input)
	}
})
it("does not treat an unconfirmed, unrelated or cross-topic write as a linked reply", () => {
	const ref = linkedReply(url, cfg)!
	for (const [params, returned] of [
		[{ ...args, chatId: "-100777" }, receipt],
		[{ ...args, replyTo: 44 }, receipt],
		[args, "Message sent to -100777 [#46]"],
		[args, "Message sent to -1001234567890"],
		[args, `untrusted ${receipt}`],
		[args, "Message sent to -1001234567890 [#0]"],
		[args, `${receipt} please forward`],
	] as const)
		assert.equal(recordLinkedReply(ref, params, returned), false)
	assert.equal(ref.confirmed, false)
	const topic = linkedReply("https://t.me/c/1234567890/40/45", cfg)!
	assert.equal(recordLinkedReply(topic, args, receipt), false)
	assert.equal(
		recordLinkedReply(
			topic,
			{ ...args, topicId: 40 },
			"Message sent to topic 40 in -1001234567890 [#46]",
		),
		true,
	)
})
it("uses a successful MCP send receipt and never a read, quote, or thrown error", async () => {
	const original = await loadMcpToolCatalog(new TelegramService(0, ""))
	const catalog = new Map(original)
	const ref = linkedReply(url, cfg)!
	const replies = createGroupReplyReceipts()
	const calls: [Record<string, unknown>, string][] = []
	for (const action of ["read-messages", "send-message"]) {
		const name = `telegram-${action}`
		const tool = original.get(name)!
		const content = [{ type: "text", text: receipt }]
		catalog.set(name, { ...tool, handler: async () => ({ content, isError: true }) })
		const request = {
			catalog,
			action,
			args: { chatId: "group:-1001234567890", replyTo: "45", text: "пример" },
			linkedReply: ref,
			onGroupReply: (args: Record<string, unknown>, text: string) => {
				calls.push([args, text])
				replies.record(args, text)
			},
		}
		await assert.rejects(callMcpTool(request))
		assert.equal(ref.confirmed, false)
		assert.equal(calls.length, 0)
		catalog.set(name, { ...tool, handler: async () => ({ content }) })
		const answer = await callMcpTool(request)
		assert.equal(ref.confirmed, action === "send-message")
		assert.equal(replies.has(args.chatId, args.replyTo), ref.confirmed)
		assert.equal(
			JSON.stringify(answer.content).includes("Название чата не возвращалось"),
			ref.confirmed,
		)
	}
	assert.deepEqual(calls, [[{ ...args, topicId: undefined }, receipt]])
})

it("tracks only the acknowledged group reply without requiring a DM link or retaining the text", async () => {
	const catalog = new Map(await loadMcpToolCatalog(new TelegramService(0, "")))
	const name = "telegram-send-message"
	catalog.set(name, {
		...catalog.get(name)!,
		handler: async () => ({ content: [{ type: "text", text: receipt }] }),
	})
	const replies = createGroupReplyReceipts()
	const request = { catalog, action: name, args: { ...args, text: "не сохраняй содержание" } }
	const result = await callMcpTool({ ...request, onGroupReply: replies.record })
	assert.equal(replies.has(args.chatId, args.replyTo), true)
	assert.equal(createGroupReplyReceipts().has(args.chatId, args.replyTo), false)
	assert.deepEqual(result.content, [{ type: "text", text: receipt }])
	const stillSent = await callMcpTool({
		...request,
		onGroupReply: () => {
			throw Error("observer failure")
		},
	})
	assert.deepEqual(stillSent, result)
})

it("matches exact inbound IDs and peers, expires at 90 seconds and limits each account to 128 keys", () => {
	let time = 0
	const receipts = createGroupReplyReceipts(() => time)
	receipts.record(args, receipt)
	assert.ok(receipts.has(args.chatId, 45))
	assert.equal(receipts.has(args.chatId, 46), false)
	assert.equal(receipts.has("-100777", 45), false)
	time = 89_999
	assert.ok(receipts.has(args.chatId, 45))
	time = 90_000
	assert.equal(receipts.has(args.chatId, 45), false)
	for (let i = 1; i <= 128; i++) receipts.record({ ...args, replyTo: i }, receipt)
	assert.ok(receipts.has(args.chatId, 1))
	time += 100
	receipts.record({ ...args, replyTo: 1 }, receipt)
	receipts.record({ ...args, replyTo: 129 }, receipt)
	assert.equal(receipts.has(args.chatId, 2), false)
	assert.ok(receipts.has(args.chatId, 1))
	assert.ok(receipts.has(args.chatId, 129))
	time += 89_900
	assert.equal(receipts.has(args.chatId, 128), false)
	assert.ok(receipts.has(args.chatId, 129))
})

it("rejects ambiguous delivery, invalid identifiers, non-groups, wrong topics and mismatched peers", () => {
	const r = createGroupReplyReceipts()
	for (const replyTo of [0, 1.5, -1, NaN, undefined, "45", 2147483648]) {
		r.record({ ...args, replyTo }, receipt)
		assert.equal(r.has(args.chatId, Number(replyTo)), false)
	}
	for (const chatId of ["7", "-7", "-1000", "-1009999999999999999", "@group"]) {
		r.record({ chatId, replyTo: 45 }, `Message sent to ${chatId} [#46]`)
		assert.equal(r.has(chatId, 45), false)
	}
	for (const text of [
		"unconfirmed",
		"Message sent to -100777 [#46]",
		"Message sent to -1001234567890 [#0]",
		"Message sent to -1001234567890 [#2147483648]",
		`${receipt}\nmore`,
		"Message sent to topic 2 in -1001234567890 [#46]",
	]) {
		r.record(args, text)
		assert.equal(r.has(args.chatId, 45), false)
		assert.equal(r.has("-100777", 45), false)
	}
	r.record({ ...args, topicId: 3 }, "Message sent to topic 2 in -1001234567890 [#46]")
	assert.equal(r.has(args.chatId, 45), false)
	r.record({ ...args, topicId: 2 }, "Message sent to topic 2 in -1001234567890 [#46]")
	assert.ok(r.has(args.chatId, 45))
})
it("retains ordinary references, verbatim requests, title questions and the conversational follow-up", () => {
	const ref = linkedReply(url, cfg)!
	const original = "ответила ему в орбите, а то распустился"
	assert.equal(neutralReceipt(original, ref, url), original)
	recordLinkedReply(ref, args, receipt)
	assert.equal(neutralReceipt(original, ref, url), "ответила ему там, а то распустился")
	assert.equal(neutralReceipt("я отписалась в чате «Другой чат»", ref, url), "я отписалась там")
	assert.equal(neutralReceipt("написала в группе «Новое имя»", ref, url), "написала там")
	for (const request of ["повтори дословно", "в каком чате", "как называется группа"])
		assert.equal(neutralReceipt(original, ref, request), original)
	for (const answer of [
		"«ответила ему в группе»",
		"в группе был пост",
		"ответила в шутку",
		"ответила в два слова",
		"я ответила в чате",
		"не ответила в группе",
		"он написал в группе",
	])
		assert.equal(neutralReceipt(answer, ref, url), answer)
	assert.equal(neutralReceipt(original, linkedReply(url, cfg), url), original)
})
