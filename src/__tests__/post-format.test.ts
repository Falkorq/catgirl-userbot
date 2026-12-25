import assert from "node:assert/strict"
import { it } from "node:test"
import bigInt from "big-integer"
import { Api, type TelegramClient } from "telegram"
import { resolveConfig } from "../config.js"
import { sendTextReply } from "../handler.js"
import { createPostTurns, formatPost, postParts, splitPostSource } from "../post-format.js"

const original = "👥Персонаж:\n#Лиса | A\n👤Художник:\n#Artist\n\n⭐️Другие каналы: @SampleHub"
const result = "👥Character:\n#Fox | A\n👤Artist:\n#Artist\n\n⭐️Other channels: @SampleHub"
const request = "я тебе пришлю пост переведи его на английский и сохрани форматирование пожалуйста"
const correction =
	"Юки ты отправила 3 разными частями\nОтправь все 1 сообщением сохрани форматирование именно таким какое оно было в оригинальном посте"
const span = (text: string) => ({ offset: original.indexOf(text), length: text.length })
const entities = [
	new Api.MessageEntityCustomEmoji({ ...span("👥"), documentId: bigInt(345) }),
	new Api.MessageEntityBold(span("Персонаж:")),
	new Api.MessageEntityBlockquote({ ...span("#Лиса | A"), collapsed: true }),
	new Api.MessageEntityCustomEmoji({ ...span("👤"), documentId: bigInt(456) }),
	new Api.MessageEntityBold(span("Художник:")),
	new Api.MessageEntityBlockquote(span("#Artist")),
	new Api.MessageEntityCustomEmoji({ ...span("⭐️"), documentId: bigInt(567) }),
	new Api.MessageEntityBold(span("Другие каналы:")),
]
function message(text: string, id = 10) {
	return new Api.Message({
		id,
		date: 1,
		peerId: new Api.PeerUser({ userId: bigInt(7) }),
		message: text,
		entities: text === original ? entities : [],
	})
}
const turn = (text: string) => ({
	chatId: "7",
	senderId: "7",
	directed: true,
	forget: false,
	messages: [message(text)],
})

it("keeps the original icons, bold ranges, quotations and empty lines through both corrections", () => {
	const track = createPostTurns()
	assert.equal(track(turn(request))?.waiting, true)
	for (const text of [
		original,
		correction,
		"Юки отправь пост именно таким форматом каким бы отправил обычный человек",
	]) {
		const post = track(turn(text))
		assert.ok(post?.source, text)
		const parts = postParts(post, result.replace("\n\n", "\n").replace("⭐️", "⭐"))
		assert.equal(parts.length, 1)
		assert.equal(parts[0].text, result)
		assert.deepEqual(
			parts[0].entities.map((e) => result.slice(e.offset, e.offset + e.length)),
			["👥", "Character:", "#Fox | A", "👤", "Artist:", "#Artist", "⭐️", "Other channels:"],
		)
		const quote = parts[0].entities[2]
		assert.ok(quote instanceof Api.MessageEntityBlockquote && quote.collapsed)
		const icon = parts[0].entities[6]
		assert.ok(icon instanceof Api.MessageEntityCustomEmoji && icon.documentId.equals(bigInt(567)))
		assert.notEqual(icon, entities[6])
	}
	assert.equal(entities[6].offset, original.indexOf("⭐️"))
	assert.equal(track(turn("спасибо")), undefined)
	assert.equal(track(turn(correction))?.source, undefined)
})

it("extracts inline material with the instruction at either end and handles a local reply", () => {
	for (const text of [
		"переведи на англ\n\nПривет\n\nМир",
		"Привет\n\nМир\n\nИ это на англ переведи",
	]) {
		const post = createPostTurns()(turn(text))
		assert.equal(post?.source?.text, "Привет\n\nМир")
		assert.equal(formatPost(post!, "Hello\nWorld").text, "Hello\n\nWorld")
	}
	const track = createPostTurns()
	const m = message("переведи")
	m.replyTo = new Api.MessageReplyHeader({ replyToMsgId: 5 })
	const query = { ...turn(""), messages: [m] }
	assert.equal(track(query), undefined)
	const parent = message(original, 5)
	assert.equal(track({ ...query, parent })?.source?.text, original)
	assert.equal(track({ ...query, chatId: "8", parent }), undefined)
})

it("scopes short-lived requests to an account, chat, user and topic and cancels them on withdrawal", () => {
	let now = 0
	const track = createPostTurns(() => now)
	track(turn(request))
	for (const patch of [{ chatId: "8" }, { threadId: 1 }, { senderId: "8" }])
		assert.equal(track({ ...turn(original), ...patch }), undefined)
	assert.equal(createPostTurns()(turn(original)), undefined)
	assert.ok(track(turn(original))?.source)
	assert.equal(track(turn("как дела")), undefined)
	assert.equal(track(turn("так давай одним сообщением"))?.source, undefined)
	track(turn(request))
	track({ ...turn("забудь"), forget: true })
	assert.equal(track(turn(original)), undefined)
	track(turn(request))
	now += 180_000
	assert.equal(track(turn(original)), undefined)
	track(turn(request))
	track(turn(original))
	now += 600_000
	assert.equal(track(turn("отправь 1 сообщением"))?.source, undefined)
})

it("accepts a forwarded original only after a request and keeps commands out of subsequent turns", () => {
	const track = createPostTurns()
	const m = message(original)
	m.fwdFrom = new Api.MessageFwdHeader({ date: 1 })
	const forwarded = { ...turn(""), messages: [m] }
	assert.equal(track(forwarded), undefined)
	track(turn(request))
	assert.equal(track(forwarded)?.source?.text, original)
	assert.equal(track(turn("почему не удаляешь рекламу у меня в чате")), undefined)
})

it("does not copy a hidden link onto changed words, malformed spans or an unrelated layout", () => {
	const source = {
		text: "🤍Кот",
		entities: [
			new Api.MessageEntityTextUrl({ offset: 2, length: 3, url: "https://example.com" }),
			new Api.MessageEntityBold({ offset: 1, length: 3 }),
		],
	}
	assert.deepEqual(formatPost({ source, single: true }, "🤍Cat").entities, [])
	assert.deepEqual(formatPost({ source, single: true }, "строка\nдругая").entities, [])
	assert.ok(
		formatPost({ source, single: true }, "🤍Кот").entities[0] instanceof Api.MessageEntityTextUrl,
	)
})

it("preserves clickable hashtags and handles without linking an unrelated replacement", () => {
	const source = {
		text: "#Лис\n@Example",
		entities: [
			new Api.MessageEntityHashtag({ offset: 0, length: 4 }),
			new Api.MessageEntityMention({ offset: 5, length: 8 }),
		],
	}
	const kept = formatPost({ source, single: true }, "#LittleFox\n@Example")
	assert.deepEqual(
		kept.entities.map((e) => kept.text.slice(e.offset, e.offset + e.length)),
		["#LittleFox", "@Example"],
	)
	assert.deepEqual(formatPost({ source, single: true }, "not a tag\n@SomeoneElse").entities, [])
	assert.equal(createPostTurns()(turn("можно перевести деньги на карту?")), undefined)
})

it("keeps text and entity offsets aligned when a long fenced post is split", () => {
	const code = (index: number) =>
		`const value${String(index).padStart(3, "0")} = "${"x".repeat(20)}"`
	const lines = [
		"👥Заголовок",
		"сайт",
		"```ts",
		...Array.from({ length: 120 }, (_, index) => code(index)),
		"```",
		"важно",
	]
	const text = lines.join("\n")
	const span = (value: string) => ({ offset: text.indexOf(value), length: value.length })
	const source = {
		text,
		entities: [
			new Api.MessageEntityCustomEmoji({ ...span("👥"), documentId: bigInt(901) }),
			new Api.MessageEntityTextUrl({ ...span("сайт"), url: "https://example.com" }),
			new Api.MessageEntityBold(span(code(110))),
			new Api.MessageEntityBold(span("важно")),
		],
	}
	const parts = postParts({ single: false, source }, text)
	assert.ok(parts.length >= 2)
	for (const part of parts) assert.ok(part.text.length <= 4096)
	assert.equal(parts[0].text.endsWith("```"), true)
	assert.equal(parts[1].text.startsWith("```ts\n"), true)
	const labels = parts.flatMap((part, index) =>
		part.entities.map((entity) => ({
			index,
			entity,
			label: part.text.slice(entity.offset, entity.offset + entity.length),
		})),
	)
	assert.deepEqual(
		labels.map((entry) => entry.label),
		["👥", "сайт", code(110), "важно"],
	)
	for (const part of parts) {
		for (const entity of part.entities) {
			assert.ok(entity.offset >= 0)
			assert.ok(entity.offset + entity.length <= part.text.length)
		}
	}
	const icon = labels[0]
	assert.ok(
		icon.entity instanceof Api.MessageEntityCustomEmoji &&
			icon.entity.documentId.equals(bigInt(901)),
	)
	const link = labels[1]
	assert.ok(link.entity instanceof Api.MessageEntityTextUrl)
	assert.equal(link.entity.url, "https://example.com")
	assert.equal(labels[2].index, 1)
	assert.equal(labels[3].index, 1)
	assert.ok(labels[2].entity instanceof Api.MessageEntityBold)
	assert.ok(labels[3].entity instanceof Api.MessageEntityBold)
})

it("honors the single-message limit and keeps a non-strict long translation complete", () => {
	const full = "a".repeat(4096)
	for (const text of [
		"отправь 1 сообщением",
		"одним сообщением пожалуйста",
		"в одном сообщении",
		"не разбивай",
	]) {
		const track = createPostTurns()
		track(turn(request))
		track(turn(original))
		const post = track(turn(text))
		assert.ok(post?.single, text)
		assert.ok(post?.source, text)
		assert.equal(postParts(post, full)[0].text, full)
		const long = postParts(post, `${full}b`)
		assert.equal(long.length, 1)
		assert.match(long[0].text, /не помещается/u)
	}
	assert.equal(createPostTurns()(turn("не разбивай")), undefined)
	const plain = postParts({ single: false }, `${full}b`)
	assert.equal(plain.map((x) => x.text).join(""), `${full}b`)
})

it("maps partial inline styles proportionally into translated lines", () => {
	const text = "Сегодня очень важно сделать это"
	const source = {
		text,
		entities: [new Api.MessageEntityBold({ offset: text.indexOf("важно"), length: 5 })],
	}
	const out = formatPost({ single: false, source }, "Today it is important to do this")
	assert.equal(out.text, "Today it is important to do this")
	assert.equal(out.entities.length, 1)
	assert.ok(out.entities[0] instanceof Api.MessageEntityBold)
	assert.equal(
		out.text.slice(out.entities[0].offset, out.entities[0].offset + out.entities[0].length),
		"important",
	)
	const whole = formatPost(
		{
			single: false,
			source: { text: "Важно", entities: [new Api.MessageEntityBold({ offset: 0, length: 5 })] },
		},
		"Important",
	)
	assert.deepEqual(
		whole.entities.map((e) => [e.className, e.offset, e.length]),
		[["MessageEntityBold", 0, 9]],
	)
	const linked = formatPost(
		{
			single: false,
			source: {
				text: "Скачай файл тут",
				entities: [
					new Api.MessageEntityTextUrl({ offset: 7, length: 4, url: "https://example.com" }),
				],
			},
		},
		"Download file here",
	)
	assert.deepEqual(
		linked.entities.map((e) => [e.className, linked.text.slice(e.offset, e.offset + e.length)]),
		[["MessageEntityTextUrl", "file"]],
	)
})

it("preserves mention-name, phone, email, cashtag and bot command entities", () => {
	const text = "Имя +79991234567 a@b.ru $AAPL /start"
	const source = {
		text,
		entities: [
			new Api.MessageEntityMentionName({ offset: 0, length: 3, userId: bigInt(777) }),
			new Api.MessageEntityPhone({ offset: 4, length: 12 }),
			new Api.MessageEntityEmail({ offset: 17, length: 6 }),
			new Api.MessageEntityCashtag({ offset: 24, length: 5 }),
			new Api.MessageEntityBotCommand({ offset: 30, length: 6 }),
		],
	}
	const out = formatPost({ single: false, source }, text)
	assert.deepEqual(
		out.entities.map((e) => [e.className, out.text.slice(e.offset, e.offset + e.length)]),
		[
			["MessageEntityMentionName", "Имя"],
			["MessageEntityPhone", "+79991234567"],
			["MessageEntityEmail", "a@b.ru"],
			["MessageEntityCashtag", "$AAPL"],
			["MessageEntityBotCommand", "/start"],
		],
	)
	const mention = out.entities[0]
	assert.ok(mention instanceof Api.MessageEntityMentionName)
	assert.equal(String(mention.userId), "777")
	const translated = formatPost(
		{
			single: false,
			source: {
				text: "Звони +79991234567 или пиши a@b.ru",
				entities: [
					new Api.MessageEntityPhone({ offset: 6, length: 12 }),
					new Api.MessageEntityEmail({ offset: 28, length: 6 }),
				],
			},
		},
		"Call +79991234567 or write a@b.ru",
	)
	assert.deepEqual(
		translated.entities.map((e) => [
			e.className,
			translated.text.slice(e.offset, e.offset + e.length),
		]),
		[
			["MessageEntityPhone", "+79991234567"],
			["MessageEntityEmail", "a@b.ru"],
		],
	)
})

it("keeps the pending post on unrecognized chatter and splits on confirmation within TTL", () => {
	const long = "а".repeat(5000)
	for (const phrase of [
		"давай",
		"разбей",
		"давай частями",
		"ладно, дели",
		"ок",
		"по частям",
		"разбей на части",
		"отправь 2 сообщениями",
	]) {
		const track = createPostTurns()
		track(turn(request))
		track(turn(original))
		const single = track(turn("отправь одним сообщением"))
		assert.ok(single?.single && single.source, phrase)
		const question = postParts(single, long)
		assert.equal(question.length, 1)
		assert.match(question[0].text, /не помещается/u)
		const confirmed = track(turn(phrase))
		assert.equal(confirmed?.split?.text, long, phrase)
		assert.equal(confirmed?.single, false, phrase)
		const parts = splitPostSource(confirmed!.split!)
		assert.ok(parts.length >= 2, phrase)
		assert.equal(parts.map((part) => part.text).join(""), long, phrase)
		for (const part of parts) assert.ok(part.text.length <= 4096, phrase)
		assert.equal(track(turn("давай")), undefined, phrase)
	}
	let now = 0
	const track = createPostTurns(() => now)
	track(turn(request))
	track(turn(original))
	const single = track(turn("отправь одним сообщением"))
	assert.ok(single)
	postParts(single, long)
	assert.equal(track(turn("как дела")), undefined)
	assert.equal(track(turn("спасибо")), undefined)
	now += 1000
	assert.equal(track(turn("давай"))?.split?.text, long)
	now += 600_000
	const expired = (() => {
		let t = 0
		const fresh = createPostTurns(() => t)
		fresh(turn(request))
		fresh(turn(original))
		const one = fresh(turn("отправь одним сообщением"))
		assert.ok(one)
		postParts(one, long)
		t += 600_001
		return fresh(turn("давай"))
	})()
	assert.equal(expired, undefined)
	const cancel = createPostTurns()
	cancel(turn(request))
	cancel(turn(original))
	const cancelSingle = cancel(turn("отправь одним сообщением"))
	assert.ok(cancelSingle)
	postParts(cancelSingle, long)
	assert.equal(cancel(turn("не разбивай")), undefined)
	assert.equal(cancel(turn("давай")), undefined)
})

it("does not enter post mode for meta remarks about formatting without a draft", () => {
	for (const text of [
		"почему текст не в формате?",
		"у тебя текст не в формате",
		"сделай текст в формате списка",
		"сохрани формат",
		"напиши пост в формате",
		"давай всё вместе",
		"не разбивай",
	])
		assert.equal(createPostTurns()(turn(text)), undefined, text)
	for (const text of [
		"почему текст не в формате?",
		"у тебя текст не в формате",
		"сделай текст в формате списка",
	]) {
		const track = createPostTurns()
		track(turn(request))
		track(turn(original))
		assert.equal(track(turn(text)), undefined, text)
	}
	const track = createPostTurns()
	track(turn(request))
	track(turn(original))
	assert.equal(track(turn("сохрани формат"))?.source?.text, original)
})

it("bypasses normalization and Markdown down to GramJS without retrying an uncertain send", async () => {
	const text = "**one**\n\n  two_with_underscores"
	const calls: Record<string, unknown>[] = []
	const client = {
		sendMessage: async (_: unknown, opts: Record<string, unknown>) => {
			calls.push(opts)
			if (calls.length > 1) throw Error("ENTITY_BOUNDS_INVALID")
			return { id: 77 }
		},
	} as unknown as TelegramClient
	const send = () =>
		sendTextReply(client, resolveConfig({}), "7", text, {
			applyDelay: false,
			formattingEntities: [],
		})
	await send()
	assert.equal(calls[0].message, text)
	assert.equal(calls[0].parseMode, undefined)
	assert.deepEqual(calls[0].formattingEntities, [])
	await assert.rejects(send, /ENTITY_BOUNDS_INVALID/u)
	assert.equal(calls.length, 2)
})
