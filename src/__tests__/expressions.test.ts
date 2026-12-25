import assert from "node:assert/strict"
import { it, type TestContext } from "node:test"
import bigInt from "big-integer"
import { Api, type TelegramClient } from "telegram"
import { type InstalledSticker, invalidateStickerCache } from "../actions.js"
import {
	afterTextMood,
	catalogSummary,
	classifyExpression,
	createExpressions,
	type ExpressionRequest,
	requestedEmotion,
	resolveExpressionPeer,
	selectExpression,
	signatureSticker,
	suitablePair,
} from "../expressions.js"
import { peerCache } from "../peer-cache.js"
import type { StickerPreferences } from "../sticker-preferences.js"
import { checkedSignature } from "../sticker-signatures.js"

function sticker(
	id: number | string,
	emoji: string,
	keywords: string[] = [],
	aliases: string[] = [],
): InstalledSticker {
	const document = new Api.Document({
		id: bigInt(String(id)),
		mimeType: "image/webp",
		fileReference: Buffer.from([1]),
		attributes: [new Api.DocumentAttributeSticker({ alt: emoji } as never)],
	} as never)
	return { document, emoji, keywords, aliases, setName: "cat pack", setId: "1" }
}
function fixture(t: TestContext, text = "спасибо") {
	const sent: string[] = []
	const accountId = t.name
	const abort = new AbortController()
	const cat = sticker(55, "😸")
	const calls = { fail: "", allow: true, packs: [cat], beforeCatalog: () => {} }
	const client = {
		connected: true,
		getInputEntity: async () =>
			new Api.InputPeerUser({ userId: bigInt(7), accessHash: bigInt.one }),
		invoke: async (rpc: unknown) => {
			if (rpc instanceof Api.messages.GetAllStickers)
				return { sets: [{ id: bigInt.one, title: "cats", accessHash: bigInt.one }] }
			if (rpc instanceof Api.messages.GetStickerSet) {
				calls.beforeCatalog()
				return { documents: calls.packs.map((s) => s.document) }
			}
			if (rpc instanceof Api.messages.SendReaction) {
				const reaction = rpc.reaction?.[0]
				assert.ok(reaction instanceof Api.ReactionEmoji)
				assert.equal(rpc.msgId, 73)
				sent.push(reaction.emoticon)
				if (calls.fail) throw new Error(calls.fail)
				return {}
			}
			throw new Error("unrelated action")
		},
		sendFile: async (_: unknown, options: { file: Api.Document }) => {
			sent.push(String(options.file.id))
			if (calls.fail) throw new Error(calls.fail)
			return { id: 77 }
		},
	} as unknown as TelegramClient
	const p: ExpressionRequest = {
		client,
		accountId,
		chatId: "7",
		senderId: "7",
		message: { id: 73, chatId: "7", senderId: "7", message: text } as unknown as Api.Message,
		directed: true,
		current: () => calls.allow,
		signal: abort.signal,
	}
	t.after(() => {
		peerCache.clear(accountId)
		invalidateStickerCache(accountId)
	})
	return { p, abort, calls, sent }
}

it("uses only the individually checked public drawing for that mood, even in a mixed pack", async (t) => {
	const { p, calls } = fixture(t)
	const sleep = "5417950550681463500"
	const surprise = "5418283221668341291"
	calls.packs = [sticker(91, "😴"), sticker(surprise, "▫️"), sticker(sleep, "▫️")]
	const pick = (mood: "sleep" | "surprise" | "play" | "laugh", avoid: string[] = []) =>
		checkedSignature(p.client, p.accountId, mood, avoid)
	assert.equal(String((await pick("sleep"))?.document.id), sleep)
	assert.equal(String((await pick("surprise"))?.document.id), surprise)
	assert.equal(await pick("sleep", [sleep]), undefined)
	assert.equal(await pick("play"), undefined)
	assert.equal(await pick("laugh"), undefined)
})

it("prefers text for a farewell and can follow that text with the checked sleepy drawing, never the whole set", async (t) => {
	const { p, calls, sent } = fixture(t, "спокойной ночи")
	const id = "5417950550681463500"
	calls.packs = [sticker(9, "😴"), sticker(id, "▫️")]
	const prefs = { preferredIds: () => [] } as unknown as StickerPreferences
	const x = createExpressions(
		Date.now,
		prefs,
		(n) => (n === 4 ? 1 : 0),
		async () => {},
	)
	assert.equal(await x.respond(p), "skip")
	assert.deepEqual(sent, [])
	assert.equal(
		await x.afterText({ ...p, input: p.message.message, answer: "споки", receipt: 74 }),
		"sticker",
	)
	assert.deepEqual(sent, [id])
})
it("uses a matching emotion and local keywords, no unrelated sticker or recent repeat", () => {
	const a = sticker(1, "😐", ["смех"]),
		b = sticker(2, "😂"),
		c = sticker(3, "😘", ["смех"]),
		d = sticker(4, "😴", ["смех"])
	assert.equal(selectExpression([a, b, c, d], "laugh"), a)
	assert.equal(selectExpression([a, b, c, d], "laugh", ["1"]), b)
	assert.equal(selectExpression([a, b, c, d], "laugh", ["1", "2"]), undefined)
	assert.equal(selectExpression([a, b], "sleep"), undefined)
	assert.equal(requestedEmotion("😼"), "play")
	assert.equal(requestedEmotion("❤️"), undefined)
	assert.equal(
		selectExpression([sticker(5, "😶", [], ["🤭"])], "play")?.document.id.toString(),
		"5",
	)
	assert.equal(
		selectExpression([sticker(6, "😂"), sticker(7, "🤣")], "laugh", [], () => 0, [
			"7",
			"6",
		])?.document.id.toString(),
		"7",
	)
	assert.doesNotMatch(catalogSummary([a, b, c, d]), /смех|cat pack|😘/u)
})
it("biases matching stickers toward the current person's familiar document IDs", () => {
	const a = sticker(8, "😂")
	const b = sticker(9, "🤣")
	assert.equal(selectExpression([a, b], "laugh", [], () => 0, ["9"])?.document.id.toString(), "9")
})
it("leaves a real request, a stop, distress, sarcasm and quotes with the normal pipeline", () => {
	for (const text of [
		"хаха но мне грустно",
		"не смейся",
		"ок",
		"перешли",
		"спасибо а ты проверила?",
		"спасибо за ничего",
		"ура?",
		"юки помоги",
		"я спать или еще серию?",
		"ты не поняла",
		"ого",
		"«мяу»",
		"хххх",
		"аааа",
		"ору от боли",
	])
		assert.equal(classifyExpression(text), undefined, text)
	assert.equal(classifyExpression("ахахахах 😂"), "laugh")
	assert.equal(classifyExpression("юки, спасибо большое!"), "thanks")
	assert.equal(classifyExpression("я сдала экзамен"), "cheer")
})
it("resolves tool targets by peer type even when group and user share their raw ID", async (t) => {
	const { p } = fixture(t)
	const group = new Api.InputPeerChannel({ channelId: bigInt(7), accessHash: bigInt.one })
	peerCache.setForChat(p.accountId, "-1007", group)
	const direct = await resolveExpressionPeer(p.client, p.accountId, {
		chatId: "7",
		chatType: "direct",
	})
	assert.ok(direct instanceof Api.InputPeerUser)
	assert.equal(String(direct.userId), "7")
	assert.equal(
		await resolveExpressionPeer(p.client, p.accountId, { chatId: "7", chatType: "group" }),
		group,
	)
	peerCache.setForChat(p.accountId, "7", direct)
	assert.equal(
		await resolveExpressionPeer(p.client, p.accountId, { chatId: "-1007", chatType: "group" }),
		group,
	)
	peerCache.clear(p.accountId)
	await assert.rejects(
		resolveExpressionPeer(p.client, p.accountId, { chatId: "-1007", chatType: "group" }),
		/mismatch/,
	)
	await assert.rejects(
		resolveExpressionPeer(p.client, p.accountId, { chatId: "-1007", chatType: "direct" }),
		/Invalid/,
	)
})
it("allows the only matching sticker again after an hour without any other stickers", async (t) => {
	const { p, sent } = fixture(t, "мяу")
	let time = 0
	const x = createExpressions(() => time)
	assert.equal(await x.respond(p), "sticker")
	time += 59 * 60_000
	assert.equal(await x.respond(p), "unavailable")
	time += 60_000
	assert.equal(await x.respond(p), "sticker")
	assert.deepEqual(sent, ["55", "55"])
})
it("sends one matching sticker and observes the cooldown in that chat", async (t) => {
	const { p, sent } = fixture(t, "мяу")
	let time = 20_000
	const x = createExpressions(() => time)
	assert.equal(await x.respond(p), "sticker")
	p.message.message = "спасибо"
	assert.equal(await x.respond(p), "skip")
	time += 46_000
	assert.equal(await x.respond(p), "reaction")
	assert.deepEqual(sent, ["55", "🤝"])
})
it("only attempts alternatives after explicit rejection and never turns thanks into an unrelated sticker", async (t) => {
	const { p, sent, calls } = fixture(t)
	calls.fail = "REACTION_INVALID"
	assert.equal(await createExpressions().respond(p), "unavailable")
	assert.deepEqual(sent, ["🤝", "👍"])
})
it("never retries an ambiguous send", async (t) => {
	const { p, sent, calls } = fixture(t, "мяу")
	calls.fail = "NETWORK_TIMEOUT"
	assert.equal(await createExpressions().respond(p), "unknown")
	assert.deepEqual(sent, ["55"])
})
it("rechecks permission after getting a pack and before sending", async (t) => {
	const { p, calls, sent } = fixture(t, "мяу")
	calls.beforeCatalog = () => {
		calls.allow = false
	}
	assert.equal(await createExpressions().respond(p), "skip")
	assert.deepEqual(sent, [])
})
it("does not write through a wrong address, a previous reaction, an unrelated reply or an aborted request", async (t) => {
	const { p, sent, abort } = fixture(t)
	const x = createExpressions()
	for (const patch of [
		{ chatId: "8" },
		{ senderId: "9" },
		{ directed: false },
		{ commentReplyId: 99 },
	])
		assert.equal(await x.respond({ ...p, ...patch }), "skip")
	for (const patch of [
		{ out: true },
		{ fwdFrom: {} },
		{ reactions: { results: [{ chosenOrder: 0 }] } },
		{ viaBotId: 9 },
		{ replyTo: { quoteText: "quote" } },
	])
		assert.equal(
			await x.respond({ ...p, message: { ...p.message, ...patch } as unknown as Api.Message }),
			"skip",
		)
	abort.abort()
	assert.equal(await x.respond(p), "skip")
	assert.deepEqual(sent, [])
})

it("routes incoming stickers to vision even if the pack emoji looks unambiguous", async (t) => {
	const { p, sent } = fixture(t, "")
	for (const emoji of ["😂", "😸", "🥱", "😴"]) {
		const media = new Api.MessageMediaDocument({ document: sticker(20, emoji).document })
		const msg = { ...p.message, media } as Api.Message
		assert.equal(await createExpressions().respond({ ...p, message: msg }), "skip")
	}
	assert.deepEqual(sent, [])
})

it("recognizes social endings but leaves grief, practical tasks, quotes and questions alone", () => {
	for (const [source, reply, emotion] of [
		["у меня кот сидит в коробке", "ахаха кот заказывал", "laugh"],
		["я сдала экзамен", "ура поздравляю", "cheer"],
		["пойду спать", "спокойной ночи", "sleep"],
		["опять котик", "мяу", "cat"],
		["попалась", "хех спалилась", "play"],
		["мне грустно", "ахах"],
		["не получилось сдать экзамен", "ура наконец-то"],
		["мне не смешно", "хех"],
		["не присылай стикеры", "хех"],
		["забань его", "спалилась"],
		["переведи это", "ахах"],
		["поставь напоминание", "мяу"],
		["помоги с оплатой", "хихи"],
		["доброй ночи", "спокойной ночи?"],
		["скажи «ахах»", "ахах"],
		["кошкодевочки", "как дела"],
		["забыл", "хах\nмяу"],
	])
		assert.equal(afterTextMood(source, reply), emotion, source)
})

it("has a repeatable small set of its own and ranks a familiar sticker only in the right mood", () => {
	const pool = Array.from({ length: 28 }, (_, i) => sticker(i + 1, "😂"))
	const pick = (n: number) => (n === 4 ? 1 : 0)
	const own = signatureSticker(pool, "laugh", [], [], pick)!
	assert.equal(signatureSticker([...pool].reverse(), "laugh", [], [], pick), own)
	assert.notEqual(signatureSticker(pool, "laugh", [String(own.document.id)], [], pick), own)
	assert.equal(signatureSticker(pool, "laugh", [], ["27"], pick), pool[26])
	assert.equal(signatureSticker(pool, "sleep", [], ["27"], pick), undefined)
	assert.equal(
		signatureSticker([sticker(44, "😘", ["смех"])], "laugh", [], ["44"], pick),
		undefined,
	)
})

it("adds just one quiet sticker after a confirmed text with a human pause and a per-chat gap", async (t) => {
	const { p, sent, calls } = fixture(t, "кот смешной")
	calls.packs = [sticker(10, "😂"), sticker(11, "🤣")]
	let now = 1000
	const waits: number[] = []
	const x = createExpressions(
		() => now,
		undefined,
		() => 0,
		async (ms) => {
			waits.push(ms)
			assert.equal(sent.length, 0)
		},
	)
	const request = {
		...p,
		input: p.message.message,
		answer: "ахах он еще и лапой машет",
		receipt: 74,
	}
	assert.equal(await x.afterText({ ...request, receipt: 0 }), "skip")
	assert.equal(await x.afterText({ ...request, receipt: 72 }), "skip")
	assert.equal(await x.afterText(request), "sticker")
	assert.deepEqual(waits, [2200])
	assert.equal(sent.length, 1)
	now += 600000
	for (let i = 0; i < 4; i++)
		assert.equal(await x.afterText({ ...request, receipt: 75 + i }), "skip")
	assert.equal(sent.length, 1)
})

it("cancels the second bubble on a new message or a permission change during the pause", async (t) => {
	const { p, sent, calls, abort } = fixture(t, "кот смешной")
	calls.packs = [sticker(10, "😂")]
	const request = { ...p, input: p.message.message, answer: "ахах", receipt: 74 }
	for (const change of [
		() => {
			calls.allow = false
		},
		() => abort.abort(),
	]) {
		calls.allow = true
		const x = createExpressions(
			Date.now,
			undefined,
			() => 0,
			async () => change(),
		)
		assert.equal(await x.afterText(request), "skip")
	}
	assert.deepEqual(sent, [])
})

it("blocks whole distress words without matching them inside unrelated words", () => {
	assert.equal(suitablePair("У меня победа!", "Ура!"), true)
	assert.equal(suitablePair("большое спасибо", "Пожалуйста!", true), true)
	for (const input of ["у меня сгорел пирог", "умеренный темп", "всё неплохо"])
		assert.equal(suitablePair(input, "ахах"), true, input)
	for (const [input, answer] of [
		["у меня беда", "ой"],
		["у меня беды", "ой"],
		["мне больно", "ой"],
		["у меня болит голова", "ой"],
		["мой кот в больнице", "ой"],
		["у меня горе", "ой"],
		["он горевал весь вечер", "ой"],
		["у него умер кот", "ой"],
		["всё плохо", "ой"],
		["мне плохо", "ой"],
		["у меня плохой день", "ахах"],
		["у меня плохая неделя", "ахах"],
	] as const)
		assert.equal(suitablePair(input, answer), false, input)
})
it("recognizes the reversed thanks phrase as a thanks expression", () => {
	assert.equal(classifyExpression("большое спасибо"), "thanks")
	assert.equal(classifyExpression("огромное спасибо!"), "thanks")
})
it("allows tone checks every fifteen seconds up to two hundred a day", async (t) => {
	const { p } = fixture(t, "я сегодня видел странный сон")
	let now = 0
	let calls = 0
	const x = createExpressions(
		() => now,
		undefined,
		() => 0,
		async () => {},
	)
	const request = {
		...p,
		input: p.message.message,
		answer: "интересный конечно сон",
		receipt: 74,
		decide: async () => {
			calls++
			return undefined
		},
	}
	assert.equal(await x.afterText(request), "skip")
	assert.equal(calls, 1)
	now = 14_999
	assert.equal(await x.afterText(request), "skip")
	assert.equal(calls, 1)
	now = 15_000
	assert.equal(await x.afterText(request), "skip")
	assert.equal(calls, 2)
	calls = 0
	for (let i = 0; i < 198; i++) {
		now = 30_000 + i * 15_000
		assert.equal(await x.afterText(request), "skip")
	}
	assert.equal(calls, 198)
	now = 30_000 + 198 * 15_000
	assert.equal(await x.afterText(request), "skip")
	assert.equal(calls, 198)
	now += 86_400_000
	assert.equal(await x.afterText(request), "skip")
	assert.equal(calls, 199)
})
it("shortens post-text sticker cooldowns to 90 seconds in DMs and 180 seconds in groups", async (t) => {
	const direct = fixture(t, "кот смешной")
	direct.calls.packs = [sticker(10, "😂"), sticker(11, "🤣")]
	let now = 0
	const directX = createExpressions(
		() => now,
		undefined,
		() => 0,
		async () => {},
	)
	const directRequest = {
		...direct.p,
		input: direct.p.message.message,
		answer: "ахах он еще и лапой машет",
		receipt: 74,
	}
	assert.equal(await directX.afterText(directRequest), "sticker")
	for (let i = 0; i < 4; i++) assert.equal(await directX.afterText(directRequest), "skip")
	now = 89_999
	assert.equal(await directX.afterText(directRequest), "skip")
	now = 90_000
	assert.equal(await directX.afterText(directRequest), "sticker")
	assert.equal(direct.sent.length, 2)

	const group = fixture(t, "кот смешной")
	group.calls.packs = [sticker(12, "😂"), sticker(13, "🤣")]
	const chatId = "-100700"
	peerCache.setForChat(
		group.p.accountId,
		chatId,
		new Api.InputPeerChannel({ channelId: bigInt(700), accessHash: bigInt.one }),
	)
	const groupP = {
		...group.p,
		chatId,
		senderId: "42",
		message: { id: 73, chatId, senderId: "42", message: "кот смешной" } as unknown as Api.Message,
	}
	const groupRequest = {
		...groupP,
		input: "кот смешной",
		answer: "ахах он еще и лапой машет",
		receipt: 74,
	}
	now = 0
	const groupX = createExpressions(
		() => now,
		undefined,
		() => 0,
		async () => {},
	)
	assert.equal(await groupX.afterText(groupRequest), "sticker")
	for (let i = 0; i < 4; i++) assert.equal(await groupX.afterText(groupRequest), "skip")
	now = 179_999
	assert.equal(await groupX.afterText(groupRequest), "skip")
	now = 180_000
	assert.equal(await groupX.afterText(groupRequest), "sticker")
	assert.equal(group.sent.length, 2)
})
it("never retries an uncertain second bubble or falls back to a reaction", async (t) => {
	const { p, sent, calls } = fixture(t, "смешной кот")
	calls.packs = [sticker(10, "😂"), sticker(11, "🤣")]
	calls.fail = "TIMEOUT"
	const request = { ...p, input: p.message.message, answer: "ахаха", receipt: 74 }
	const x = createExpressions(
		Date.now,
		undefined,
		() => 0,
		async () => {},
	)
	assert.equal(await x.afterText(request), "unknown")
	assert.equal(await x.afterText(request), "skip")
	assert.deepEqual(sent, ["10"])
})
