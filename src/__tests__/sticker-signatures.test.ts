import assert from "node:assert/strict"
import { it, type TestContext } from "node:test"
import bigInt from "big-integer"
import { Api, type TelegramClient } from "telegram"
import {
	emotionTags,
	invalidateStickerCache,
	requestedEmotion,
	sendStickerDocument,
} from "../actions.js"
import {
	afterTextMood,
	createExpressions,
	type ExpressionRequest,
	friendlyMood,
	stickerIntent,
} from "../expressions.js"
import { peerCache } from "../peer-cache.js"
import { drawingById, drawings } from "../sticker-drawings.js"
import { incomingStickerPreference } from "../sticker-preferences.js"
import { refreshSticker, selectStickerRequest } from "../sticker-request.js"
import {
	checkedDrawing,
	checkedSignature,
	pickDrawing,
	verifyDrawings,
} from "../sticker-signatures.js"

const first = () => 0

it("keeps sticker showcases, ambiguous follow-ups and ordinary chat separate", () => {
	for (const text of [
		"покажи 2-3 стикера с котом",
		"скинь свои любимые стикеры",
		"пришли стикер с лапкой",
		"отправь ещё два стикера",
		"можно стикер?",
	])
		assert.equal(stickerIntent(text), "requested", text)
	assert.equal(stickerIntent("а ещё два", true), "requested")
	assert.equal(stickerIntent("юки скинь ещё", true), "requested")
	assert.equal(stickerIntent("покажи ещё"), "unclear")
	for (const text of ["без стикеров", "а ещё", "тебе нравятся стикеры?", "не кидай стикер"])
		assert.equal(stickerIntent(text), "unclear", text)
	assert.equal(stickerIntent("какая фантастика"), "model")
	assert.equal(stickerIntent("здорово получилось"), "model")
})

it("looks for a matching social response, not a greeting or celebration keyword alone", () => {
	for (const [input, answer, emotion] of [
		["привеет", "привет", "wave"],
		["юки привет", "приветик", "wave"],
		["ага я тебя раскрыл ахах", "меня раскрыли", "play"],
		["спасибки", "не за что", "thanks"],
		["спасибо", "всегда пожалуйста)", "thanks"],
		["пожалуйста помоги", "пожалуйста"],
		["я не выиграл", "ого"],
		["мне удалось выиграть", "ура", "cheer"],
		["монтаж вышел классно, наконец-то", "не зря старались", "cheer"],
		["привет помоги с задачей", "привет"],
		["он передавал привет", "привет"],
		["мне тяжело", "хех"],
		["покажи 2-3 стикера с котом", "ахах"],
		["у меня не получилось", "ну ты молодец"],
		["смотри кот заболел", "ого"],
		["выпить яд", "хех"],
		["проверь профиль", "класс"],
		["тебе скинуть фото?", "давай?"],
	])
		assert.equal(friendlyMood(input, answer), emotion, input)
})

function expressiveGroup(t: TestContext) {
	const f = packs(t)
	const chatId = "-100700"
	peerCache.setForChat(
		f.account,
		chatId,
		new Api.InputPeerChannel({ channelId: bigInt(700), accessHash: bigInt.one }),
	)
	t.after(() => peerCache.clear(f.account))
	const p = {
		client: f.client,
		accountId: f.account,
		chatId,
		senderId: "42",
		signal: new AbortController().signal,
		directed: false,
		expressive: true,
		current: () => true,
		receipt: 14,
		input: "привеет",
		answer: "привет",
		message: { id: 13, chatId, senderId: "42", message: "привеет" } as unknown as Api.Message,
	}
	return { ...f, p }
}

it("allows a checked sticker after Yuki actually answered in an opted-in group, never for silence or other threads", async (t) => {
	const { p, sent } = expressiveGroup(t)
	const pauses: number[] = []
	const x = createExpressions(Date.now, undefined, first, async (ms) => {
		pauses.push(ms)
	})
	assert.equal(await x.respond(p), "skip")
	for (const patch of [
		{ expressive: false },
		{ receipt: 0 },
		{ answer: "" },
		{ commentReplyId: 13 },
		{ message: { ...p.message, replyTo: { replyToMsgId: 1 } } as Api.Message },
		{ message: { ...p.message, fwdFrom: {} } as Api.Message },
		{ message: { ...p.message, chatId: "-99" } as unknown as Api.Message },
		{ message: { ...p.message, media: {} } as Api.Message },
		{ input: "пришли три стикера", answer: "хех" },
		{ input: "мне совсем плохо", answer: "ахах" },
		{ input: "на этикетке написано паракват", answer: "хех" },
		{ input: "покажи как сделать", answer: "не могу" },
	])
		assert.equal(await x.afterText({ ...p, ...patch }), "skip")
	assert.deepEqual(sent, [])
	assert.equal(await x.afterText(p), "sticker")
	assert.deepEqual(pauses, [1500])
	assert.deepEqual(sent, ["541175087705894962"])
})

it("keeps a reaction from resetting the sticker clock and requires both three turns and a gap", async (t) => {
	const { p, sent } = expressiveGroup(t)
	let now = 0
	const x = createExpressions(
		() => now,
		undefined,
		first,
		async () => {},
	)
	assert.equal(await x.afterText(p), "sticker")
	const next = (receipt: number) =>
		x.afterText({ ...p, input: "кот в коробке", answer: "ахах кот заказывал", receipt })
	now = 95_000
	x.remember(p.chatId, "reaction", "thanks")
	now = 145_000
	for (const receipt of [15, 16, 17]) assert.equal(await next(receipt), "skip")
	now = 151_000
	assert.equal(await next(18), "sticker")
	now = 320_000
	assert.equal(await next(19), "skip")
	assert.equal(await next(20), "skip")
	assert.equal(await next(21), "sticker")
	assert.equal(new Set(sent).size, 3)
})

it("rechecks interruptions and delivery at the faster pace, never substituting random stickers", async (t) => {
	const { p, sent, state } = expressiveGroup(t)
	const controller = new AbortController()
	const x = createExpressions(Date.now, undefined, first, async () => controller.abort())
	assert.equal(await x.afterText({ ...p, signal: controller.signal }), "skip")
	state.omit = "541175087705894962"
	const y = createExpressions(Date.now, undefined, first, async () => {})
	assert.equal(await y.afterText(p), "unavailable")
	assert.deepEqual(sent, [])
})
const main = [
	["6006067135556620638", "Vanillabyankhaubivaet_by_fStikBot", "deadpan", "🛁"],
	["5474134688622717902", "GoodSpoonbill_by_fStikBot", "cat", "🌟"],
	["5474483311118135349", "GoodSpoonbill_by_fStikBot", "play", "🌟"],
	["5445273822653600984", "fgsfds1", "cat", "🙂"],
	["5310215303265799926", "Pgirlstickers_by_fStikBot", "pout", "💗"],
] as const
const pink = main[4][0]
const memes = "Tjanka3_by_fStikBot"
const unsafe = "5319169536983856462"
const unreviewed = "5310257950171701200"

function doc(id: string, setId: string, alt: string) {
	return new Api.Document({
		id: bigInt(id),
		fileReference: Buffer.from([1]),
		mimeType: "image/webp",
		attributes: [
			new Api.DocumentAttributeSticker({
				alt,
				stickerset: new Api.InputStickerSetID({ id: bigInt(setId), accessHash: bigInt.one }),
			}),
		],
	} as never)
}

function packs(t: TestContext) {
	const account = t.name
	t.after(() => invalidateStickerCache(account))
	const calls: string[] = []
	const sent: string[] = []
	const state = { reverse: false, omit: "", wrong: false, fail: false }
	const client = {
		connected: true,
		getInputEntity: async () =>
			new Api.InputPeerUser({ userId: bigInt(7), accessHash: bigInt.one }),
		invoke: async (req: unknown) => {
			if (req instanceof Api.messages.GetRecentStickers) {
				calls.push("recent")
				return {
					stickers: [
						doc(unsafe, "7575727285366423545", "🌟"),
						doc(pink, "5984919017238823006", "💗"),
					],
				}
			}
			if (req instanceof Api.messages.GetAllStickers) {
				calls.push("installed")
				return { sets: [] }
			}
			assert.ok(
				req instanceof Api.messages.GetStickerSet &&
					req.stickerset instanceof Api.InputStickerSetShortName,
			)
			const pack = req.stickerset.shortName
			calls.push(pack)
			if (state.fail) throw new Error("FLOOD_WAIT_30")
			const entries = drawings.filter((d) => d.pack === pack)
			const setId = state.wrong ? "4" : entries[0].setId
			const documents = entries
				.filter((d) => d.id !== state.omit)
				.map((d) => doc(d.id, setId, main.find((item) => item[0] === d.id)?.[3] ?? "🌟"))
			documents.unshift(doc(pack === memes ? unsafe : unreviewed, setId, "😹"))
			return {
				set: { id: bigInt(setId), title: pack, shortName: pack },
				documents: state.reverse ? documents.reverse() : documents,
			}
		},
		sendFile: async (_peer: unknown, opts: { file: Api.Document }) => {
			sent.push(String(opts.file.id))
			return { id: 20 }
		},
	} as unknown as TelegramClient
	return { client, account, calls, state, sent }
}

it("resolves all five favorites by exact set and document, ignoring bath, star and heart tags", async (t) => {
	const { client, account, calls, sent } = packs(t)
	for (const [id, pack, mood] of main) {
		const item = drawingById.get(id)
		assert.equal(item?.pack, pack)
		assert.equal(item?.mood, mood)
		const others = drawings.filter((d) => d.id !== id).map((d) => d.id)
		const selected = await checkedSignature(client, account, mood, others)
		assert.equal(String(selected?.document.id), id)
		assert.equal(selected?.emoji, emotionTags[mood][0])
		assert.ok(checkedDrawing(id))
	}
	assert.equal(calls.length, 4)
	assert.deepEqual(sent, [])
	assert.match(checkedDrawing(pink)!, /глаза/)
	assert.equal(checkedDrawing(unsafe), undefined)
	assert.equal(requestedEmotion("😺"), "cat")
	assert.equal(requestedEmotion("💗"), undefined)
})

it("audits 43 unique drawings in six calls, then uses the cache and stops on a revoked check", async (t) => {
	const { client, account, calls } = packs(t)
	assert.equal(new Set(drawings.map((d) => d.id)).size, 43)
	assert.deepEqual(await verifyDrawings(client, account, () => true), { verified: 43, total: 43 })
	assert.equal(new Set(calls).size, 6)
	assert.deepEqual(await verifyDrawings(client, account, () => true), { verified: 43, total: 43 })
	assert.equal(calls.length, 6)
	assert.equal((await verifyDrawings(client, account, () => false)).verified, 0)
	assert.deepEqual(
		drawings
			.filter((d) => d.pack === memes)
			.map((d) => d.id)
			.sort(),
		["5316668079311192628", "5316762066080529692", "5321398324362773377"],
	)
})

it("keeps the pink favorite common, varies the rest and excludes recently sent IDs across paths", async (t) => {
	const { client, account, sent, calls } = packs(t)
	const weights = Array.from({ length: 10 }, (_, i) => pickDrawing("pout", [], [], () => i)!.id)
	assert.equal(weights.filter((id) => id === pink).length, 8)
	assert.equal(new Set(weights).size, 3)
	assert.equal(pickDrawing("pout", weights), undefined)
	assert.equal(pickDrawing("cat", [], [pink], first)?.mood, "cat")
	assert.equal(pickDrawing("cat", [], [], (n) => n - 1)?.id, "5272011629297439760")
	const result = await selectStickerRequest(client, account, { emoji: "🥺" }, first)
	assert.equal(result?.usedFallback, false)
	assert.equal(String(result?.sticker.document.id), pink)
	assert.equal(calls.includes("installed"), false)
	await sendStickerDocument(client, "7", result!.sticker)
	assert.deepEqual(sent, [pink])
	assert.notEqual(
		String((await checkedSignature(client, account, "pout", [], [], first))?.document.id),
		pink,
	)
	assert.deepEqual(calls, ["Pgirlstickers_by_fStikBot"])
})

it("respects explicit index before recent and emoji, refuses unreviewed memes and refreshes the same ID after a reorder", async (t) => {
	const { client, account, state, calls } = packs(t)
	const opts = { setName: memes, index: 1, recent: true, emoji: "🥺" }
	const picked = await selectStickerRequest(client, account, opts, first)
	assert.equal(String(picked?.sticker.document.id), "5316668079311192628")
	assert.deepEqual(calls, [memes])
	assert.equal(await selectStickerRequest(client, account, { ...opts, index: 0 }), undefined)
	assert.equal(
		await selectStickerRequest(client, account, { setName: memes, emoji: "😹" }),
		undefined,
	)
	await assert.rejects(
		selectStickerRequest(client, account, { ...opts, index: 99 }),
		/out of range/,
	)
	state.reverse = true
	invalidateStickerCache(account)
	assert.equal(
		String((await refreshSticker(client, account, picked!.sticker, memes))?.document.id),
		"5316668079311192628",
	)
	state.omit = "5316668079311192628"
	invalidateStickerCache(account)
	assert.equal(await refreshSticker(client, account, picked!.sticker, memes), undefined)
	const recent = await selectStickerRequest(client, account, { recent: true })
	assert.equal(String(recent?.sticker.document.id), pink)
	assert.equal(calls.at(-1), "recent")
})

it("keeps a requested emotion within the recent stickers and never replaces an absent match", async (t) => {
	const { client, account, calls } = packs(t)
	assert.equal(
		await selectStickerRequest(client, account, { recent: true, emoji: "😹" }),
		undefined,
	)
	const recent = await selectStickerRequest(client, account, { recent: true, emoji: "🥺" })
	assert.equal(String(recent?.sticker.document.id), pink)
	assert.deepEqual(calls, ["recent", "recent"])
})

it("never substitutes a generic sad sticker or a wrong pack, even on a Telegram error", async (t) => {
	const { client, account, state, calls, sent } = packs(t)
	state.wrong = true
	assert.equal(await selectStickerRequest(client, account, { emoji: "🥺" }, first), undefined)
	invalidateStickerCache(account)
	state.wrong = false
	state.fail = true
	assert.equal(await selectStickerRequest(client, account, { emoji: "🥺" }, first), undefined)
	assert.equal(await selectStickerRequest(client, account, { emoji: "😘" }), undefined)
	assert.equal(await selectStickerRequest(client, account, { emoji: "❤️" }), undefined)
	assert.equal(calls.length, 2)
	assert.deepEqual(sent, [])
})

it("understands the drawing on input and sends a playful pout only after a lighthearted reply", async (t) => {
	const { client, account, sent } = packs(t)
	const incoming = new Api.MessageMediaDocument({
		document: doc(pink, "5984919017238823006", "💗"),
	})
	assert.deepEqual(incomingStickerPreference({ media: incoming } as Api.Message), {
		documentId: pink,
		emotion: "pout",
	})
	const waits: number[] = []
	const expressions = createExpressions(Date.now, undefined, first, async (ms) => {
		waits.push(ms)
	})
	const p: ExpressionRequest = {
		client,
		accountId: account,
		chatId: "7",
		senderId: "7",
		signal: new AbortController().signal,
		directed: true,
		current: () => true,
		message: {
			id: 13,
			chatId: "7",
			senderId: "7",
			message: "все печеньки коту ахах",
		} as unknown as Api.Message,
	}
	const turn = { ...p, input: p.message.message, answer: "ну вооот", receipt: 14 }
	assert.equal(
		await expressions.afterText({ ...turn, input: "я потерял кота", answer: "ну вот" }),
		"skip",
	)
	assert.equal(await expressions.afterText(turn), "sticker")
	assert.deepEqual(waits, [2200])
	assert.deepEqual(sent, [pink])
	assert.equal(await expressions.afterText({ ...turn, receipt: 15 }), "skip")
})

it("distinguishes joking self-mockery, dry banter, curiosity and goodbyes from other people's distress", () => {
	for (const [input, answer, mood] of [
		["кот съел все конфеты ахах", "а мне даже не досталось", "pout"],
		["ахаха где твои уши", "я все слышала", "deadpan"],
		["ну ты попалась", "вот я и спалилась", "oops"],
		["ты там за дверью", "я просто наблюдаю", "peek"],
		["до завтра", "пока", "bye"],
		["я опозорился", "ну вот"],
		["мне грустно", "я так не играю"],
		["ты не поняла шутку", "ну вот"],
		["кот заболел", "ну вот"],
		["мой кот в больнице", "я так не играю"],
		["я опозорился ахах", "ну вот"],
		["забань его", "очень смешно"],
		["я сдал экзамен", "ну вот и получилось", "cheer"],
	])
		assert.equal(afterTextMood(input, answer), mood, input)
})

it("varies the favorite when the same mood returns after a restart", async (t) => {
	const { client, account } = packs(t)
	const initial = await checkedSignature(client, account, "play", [], [], first)
	assert.ok(initial)
	const next = await checkedSignature(
		client,
		account,
		"play",
		[],
		[],
		first,
		String(initial.document.id),
	)
	assert.ok(next)
	assert.notEqual(String(initial.document.id), String(next.document.id))
	assert.equal(friendlyMood("шалом", "шалом"), "wave")
	assert.equal(friendlyMood("ахахах", "ну а то"), "play")
	assert.equal(friendlyMood("я потерял котика", "мяу"), undefined)
})
