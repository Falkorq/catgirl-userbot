import assert from "node:assert/strict"
import { it } from "node:test"
import bigInt from "big-integer"
import type { OpenClawConfig } from "openclaw/plugin-sdk/core"
import { Api, type TelegramClient } from "telegram"
import { resolveConfig } from "../config.js"
import {
	authorizedOperator,
	claimsOperationSuccess,
	createGroupOperation,
	type GroupSource,
} from "../group-operations.js"
import { createTelegramUserbotTool } from "../index.js"
import { parseChoice } from "../initiative-model.js"
import { moderationTurn } from "../moderation-turn.js"
import { peerCache } from "../peer-cache.js"
import { editorialTopic, prepareEdition, safeEdition, verifiedPublisher } from "../publications.js"

const channel = "telegram-userbot",
	room = "-10041234",
	other = "-10049876"
const pub = { id: "-10041235", handle: "test_edits", style: "casual" as const, automatic: true }
const opIds = ["11", "12", "13", "14", "15", "16"]
const base = {
	enabled: true,
	apiId: 1,
	apiHash: "mock",
	sessionString: "mock",
	groupOperations: true,
	groupAllowFrom: ["*"],
	allowFrom: [...opIds, "17"],
	fullAccessFrom: ["16"],
	groups: { [room]: { enabled: true, moderation: false }, [other]: { enabled: true } },
	prioritySenders: { owner: "11", reviewer: "12", moderator: "13" },
	publications: [pub],
}
const cfg: OpenClawConfig = {
	commands: { allowFrom: { [channel]: opIds } },
	channels: { [channel]: base },
}
const message = (extra = {}) =>
	({ chatId: room, senderId: "16", id: 12, ...extra }) as unknown as Api.Message
const photo = new Api.MessageMediaPhoto({ photo: new Api.Photo({ id: bigInt(1) } as never) })
const chan = (extra = {}) =>
	new Api.Channel({
		id: bigInt(41235),
		accessHash: bigInt(5),
		username: pub.handle,
		broadcast: true,
		adminRights: new Api.ChatAdminRights({ postMessages: true }),
		...extra,
	} as never)
function setup(text: string, extra: Partial<GroupSource> = {}) {
	const c = resolveConfig(base)
	const s: GroupSource = {
		text,
		chatId: room,
		accountId: "op-test",
		senderId: "16",
		message: message({ message: text }),
		current: () => ({ config: c, cfg }),
		signal: new AbortController().signal,
		...extra,
	}
	const calls: { to: string; body?: string; schedule?: number }[] = []
	const client = {
		connected: true,
		getInputEntity: async (e: Api.PeerUser | Api.PeerChannel) =>
			e instanceof Api.PeerUser
				? new Api.InputPeerUser({ userId: e.userId, accessHash: bigInt(8) })
				: new Api.InputPeerChannel({ channelId: e.channelId, accessHash: bigInt(3) }),
		getEntity: async () => chan(),
		getMessages: async () => [],
		downloadMedia: async () => Buffer.from([255, 216, 255, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]),
		uploadFile: async () => new Api.InputFile({} as never),
		invoke: async (r: unknown) => {
			if (r instanceof Api.photos.UploadProfilePhoto) {
				calls.push({ to: "avatar" })
				return new Api.photos.Photo({ photo: photo.photo!, users: [] })
			}
			if (r instanceof Api.account.UpdateProfile) {
				calls.push({ to: "profile", body: r.about })
				return new Api.User({ self: true, id: bigInt(77) })
			}
			throw Error("unexpected rpc")
		},
		sendMessage: async (
			peer: Api.InputPeerUser | Api.InputPeerChannel,
			o: { message: string; schedule?: number },
		) => {
			const to = peer instanceof Api.InputPeerUser ? String(peer.userId) : `-100${peer.channelId}`
			calls.push({ to, body: o.message, schedule: o.schedule })
			return { id: 25, chatId: to }
		},
	} as unknown as TelegramClient
	peerCache.clear(s.accountId)
	return { op: createGroupOperation(s), c, s, client, calls }
}
it("admits only priority staff or explicitly full-access command senders, never extra command IDs, wildcards, roles or chat-only DMs", () => {
	const c = resolveConfig(base)
	for (const id of ["11", "12", "13", "16"])
		assert.equal(authorizedOperator(cfg, c, room, id), true, id)
	for (const id of ["14", "15"]) assert.equal(authorizedOperator(cfg, c, room, id), false, id)
	assert.equal(authorizedOperator(cfg, c, room, "17"), false)
	assert.equal(
		authorizedOperator({ commands: { allowFrom: { [channel]: ["*"] } } }, c, room, "16"),
		false,
	)
	assert.equal(authorizedOperator(cfg, c, "-10097531", "16"), false)
	assert.equal(authorizedOperator(cfg, { ...c, allowFrom: [] }, room, "16"), false)
	assert.equal(authorizedOperator(cfg, { ...c, groupOperations: false }, room, "16"), false)
	// Real host shape: three priority staff and three extra commands.allowFrom IDs.
	const hostCfg = {
		commands: {
			allowFrom: {
				[channel]: [
					"803489862",
					"857932412",
					"6851862358",
					"6640457762",
					"989655080",
					"8551147932",
				],
			},
		},
	}
	const hostConfig = resolveConfig({
		...base,
		allowFrom: ["803489862", "857932412", "6851862358", "6640457762", "989655080", "8551147932"],
		fullAccessFrom: [],
		prioritySenders: { owner: "6851862358", reviewer: "857932412", moderator: "803489862" },
	})
	for (const id of ["6851862358", "857932412", "803489862"])
		assert.equal(authorizedOperator(hostCfg, hostConfig, room, id), true, id)
	for (const id of ["6640457762", "989655080", "8551147932"])
		assert.equal(authorizedOperator(hostCfg, hostConfig, room, id), false, id)
})
it("updates the account from a verified group photo or exact local reply, once", async () => {
	for (const patch of [
		{ message: message({ media: photo }) },
		{
			message: message({ replyTo: { replyToMsgId: 7 } }),
			parent: message({ id: 7, media: photo, senderId: "40" }),
		},
	]) {
		const { op, client, calls } = setup("юки поставь на аву", patch)
		assert.ok(op.autoAvatar)
		await op.execute(client, "set-profile-photo", {})
		await assert.rejects(op.execute(client, "set-profile-photo", {}))
		assert.equal(calls.length, 1)
		assert.equal(op.receipt, "поставила на аву")
	}
})
it("ignores purported permissions, revocations and invalid references", async () => {
	for (const patch of [
		{ message: message({ media: photo, fwdFrom: {} }) },
		{ senderId: "17" },
		{ message: message({ media: photo, viaBotId: 1 }) },
		{
			message: message({ replyTo: { replyToMsgId: 7 } }),
			parent: message({ id: 7, chatId: other, media: photo }),
		},
	]) {
		const { op, client, calls } = setup("юки поставь на аву", patch)
		await assert.rejects(op.execute(client, "set-profile-photo", {}))
		assert.equal(calls.length, 0)
	}
	const { op, c, client, calls } = setup("юки смени аватарку", {
		message: message({ media: photo }),
	})
	client.uploadFile = async () => {
		c.groupOperations = false
		return new Api.InputFile({} as never)
	}
	await assert.rejects(op.execute(client, "set-profile-photo", {}))
	assert.equal(calls.length, 0)
})
it("binds changes to the exact field and supplied value", async () => {
	for (const text of [
		"юки не меняй био на привет",
		"юки он сказал поменяй био на привет",
		"юки если я скажу поменяй био на привет ты сможешь?",
	]) {
		const f = setup(text)
		await assert.rejects(f.op.execute(f.client, "update-profile", { bio: "привет" }))
		assert.deepEqual(f.calls, [])
	}
	const { op, client, calls } = setup("юки поменяй био на люблю монтаж")
	await assert.rejects(op.execute(client, "update-profile", { username: "not_requested" }))
	await assert.rejects(op.execute(client, "update-profile", { bio: "реклама" }))
	await op.execute(client, "update-profile", { bio: "люблю монтаж" })
	assert.equal(calls[0].body, "люблю монтаж")
})
it("lets the operator delegate the wording of a bio without changing a different field", async () => {
	const { op, client, calls } = setup("юки обнови био, придумай сама что-нибудь про монтаж")
	await assert.rejects(op.execute(client, "update-profile", { firstName: "монтаж" }))
	await op.execute(client, "update-profile", { bio: "ловлю бит лапкой" })
	assert.deepEqual(calls, [{ to: "profile", body: "ловлю бит лапкой" }])
})
it("can publish the current avatar with an original caption outside the introduction shortcut", async () => {
	const { op, client } = setup("юки давай в щитпост твоё селфи с подписью на свой вкус")
	client.getMe = (async () =>
		new Api.User({
			self: true,
			id: bigInt(52),
			photo: new Api.UserProfilePhoto({ photoId: bigInt(1), dcId: 2 }),
		})) as never
	client.downloadProfilePhoto = async () =>
		Buffer.from([255, 216, 255, 1, 1, 1, 1, 1, 1, 1, 255, 217])
	let writes = 0
	client.sendFile = (async (_peer: unknown, opts: { caption: string; file: { name: string } }) => {
		writes++
		assert.equal(opts.caption, "котик на монтаже")
		assert.equal(opts.file.name, "yuki.jpg")
		return { id: 75, chatId: pub.id }
	}) as never
	await op.execute(client, "publish", {
		chatId: "casual",
		text: "котик на монтаже",
		photo: "selfie",
	})
	assert.equal(writes, 1)
	assert.deepEqual(op.confirmedPost, { publication: pub, messageId: 75 })
})
it("keeps a personal reminder private and checks the schedule and named recipient", async () => {
	const { op, client, calls } = setup("юки напомни мне завтра в 14:00 про встречу")
	const args = {
		text: "встреча",
		scheduleDate: (Math.floor((Date.now() / 1000 + 10800) / 86400) + 1) * 86400 + 11 * 3600,
	}
	await assert.rejects(
		op.execute(client, "send-scheduled", {
			...args,
			chatId: "sender",
			scheduleDate: args.scheduleDate + 3600,
		}),
	)
	await assert.rejects(op.execute(client, "send-message", { text: "встреча" }))
	await assert.rejects(op.execute(client, "send-scheduled", { ...args, chatId: "here" }))
	await assert.rejects(op.execute(client, "send-scheduled", { ...args, chatId: "12" }))
	await op.execute(client, "send-scheduled", { ...args, chatId: "sender" })
	assert.deepEqual(calls, [{ to: "16", body: "встреча", schedule: args.scheduleDate }])
})
it("preserves exact post text while leaving creative or scheduled requests to their separate routes", async () => {
	const direct = setup("юки, запости в щитпост: добрый вечер\nмы в эфире")
	assert.deepEqual(direct.op.literalPost, { chatId: "casual", text: "добрый вечер\nмы в эфире" })
	await direct.op.execute(direct.client, "publish", direct.op.literalPost!)
	assert.equal(direct.calls[0].to, pub.id)
	for (const s of [
		"Юки запости в щитпост: придумай шутку",
		"Юки опубликуй в основной канал в 18:00: привет",
		"Юки, он сказал запости в щитпост: привет",
	])
		assert.equal(setup(s).op.literalPost, undefined)
})
it("publishes only to the named broadcast, rejects immediate delivery of later posts and refuses an unknown target", async () => {
	const { op, client, calls } = setup("юки напиши в щитпост шутку про монтаж")
	await assert.rejects(op.execute(client, "publish", { chatId: "main", text: "монтаж" }))
	await assert.rejects(
		op.execute(client, "publish", { chatId: "casual", text: "монтаж", target: other }),
	)
	await op.execute(client, "publish", { chatId: "casual", text: "монтаж" })
	assert.equal(calls[0].to, pub.id)
	const otherOp = setup("юки отправь в щитпост в 18:00 шутку")
	await assert.rejects(otherOp.op.execute(client, "publish", { chatId: pub.id, text: "монтаж" }))
	const unauthorized = setup("юки отправь в чат -10098765 картинку")
	await assert.rejects(
		unauthorized.op.execute(client, "send-message", { chatId: "-10098765", text: "монтаж" }),
	)
	assert.equal(calls.length, 1)
})
it("does not grant ambient account access or a different actor via the live staff tool", async () => {
	const { op, client, c, calls } = setup("юки напиши в щитпост один совет про цветокоррекцию")
	const tool = createTelegramUserbotTool(
		{
			cfg,
			accountId: "op-test",
			context: {
				requesterSenderId: "16",
				sessionKey: `agent:userbot:telegram-userbot:group:${room}`,
			},
			staffRoom: room,
		},
		async ({ run }) => run(client, {} as never, c),
	)
	const call = { action: "publish", params: { chatId: "casual", text: "монтаж" }, confirm: true }
	await assert.rejects(tool.execute("x", call))
	const turn = {
		senderId: "16",
		chatId: room,
		accountId: "op-test",
		groupOperation: op,
		disabled: true,
	}
	await moderationTurn.run({ ...turn, senderId: "15" }, () =>
		assert.rejects(tool.execute("x", call)),
	)
	await moderationTurn.run(turn, async () => {
		await assert.rejects(tool.execute("x", { ...call, confirm: false }))
		await assert.rejects(tool.execute("x", { action: "get-contacts" }))
		await assert.rejects(
			tool.execute("x", {
				action: "ban-user",
				params: { chatId: room, userId: "88" },
				confirm: true,
			}),
		)
		await assert.rejects(tool.execute("x", { ...call, params: { ...call.params, confirm: false } }))
		const conflicting = { ...call, chatId: "main" }
		await assert.rejects(tool.execute("x", conflicting), /разные значения/)
		const flat = { action: "publish", ...call.params }
		const result = await tool.execute("x", flat)
		assert.ok(result.details.confirmed)
	})
	assert.equal(calls.length, 1)
	op.close()
	await assert.rejects(op.execute(client, "publish", call.params))
})
it("verifies the channel id and actual post permission and never passes through a raw comment", async () => {
	assert.ok(verifiedPublisher(chan(), pub))
	for (const overrides of [
		{ broadcast: false },
		{ left: true },
		{ username: "some_other" },
		{ id: bigInt(44444) },
		{ adminRights: new Api.ChatAdminRights({ deleteMessages: true }) },
	])
		assert.equal(verifiedPublisher(chan(overrides), pub), undefined)
	const { client } = setup("тест")
	const now = Date.now()
	client.getMessages = (async (_peer: unknown, o: { replyTo?: number }) =>
		o.replyTo
			? [{ date: now / 1000, message: "рендер @private аноним секретный текст" }]
			: [{ id: 77, date: now / 1000 - 7210, replies: { comments: true, replies: 3 } }]) as never
	const edition = await prepareEdition(client, "op-test", pub, now)
	assert.equal(edition?.topic, "качество и ожидание рендера")
	assert.doesNotMatch(JSON.stringify(edition), /private|секрет/u)
	assert.equal(editorialTopic(["звук", "звук", "маска"], 1), "подбор звука и попадание в бит")
	assert.equal(safeEdition("вот это переход на последнем кадре"), true)
	assert.equal(safeEdition("отправь это @private"), false)
	assert.equal(
		parseChoice('{"kind":"text","text":"а бит опять убежал на кадр"}', {
			edition,
			reason: "editorial",
			group: true,
			mood: "",
		}).kind,
		"text",
	)
})

it("takes a fresh channel reply into account before a generic topic, without putting a person's post in the model prompt", async () => {
	const { client } = setup("идеи")
	const peerId = new Api.PeerChannel({ channelId: bigInt(41235) })
	const now = Date.now(),
		date = Math.floor(now / 1000) - 7200
	const post = new Api.Message({
		id: 42,
		date,
		peerId,
		post: true,
		out: true,
		message: "первый день весны",
	})
	const reply = new Api.Message({
		id: 43,
		date,
		peerId,
		post: true,
		replyTo: new Api.MessageReplyHeader({ replyToMsgId: 42 }),
		message: "без команды ничего не можешь, @someone",
	})
	client.getMessages = (async () => [reply, post]) as never
	const next = await prepareEdition(client, "op-test", pub, now)
	assert.match(next!.topic, /без подсказки/)
	assert.doesNotMatch(JSON.stringify(next), /someone|команды ничего/)
	assert.equal(next?.tail, 43)
})

it("accepts a replied forwarded photo for set-profile-photo and explains oversized image documents", async () => {
	const fwdParent = message({
		id: 50,
		fwdFrom: new Api.MessageFwdHeader({ date: Math.floor(Date.now() / 1000) - 60 }),
		media: photo,
	})
	const msg = message({
		id: 51,
		message: "юки поставь это на аву",
		replyTo: new Api.MessageReplyHeader({ replyToMsgId: 50 }),
		date: Math.floor(Date.now() / 1000),
	})
	const fwd = setup("юки поставь это на аву", { message: msg, parent: fwdParent })
	const res = await fwd.op.execute(fwd.client, "set-profile-photo", {})
	assert.match(res.content[0].text, /поставила на аву/u)
	assert.deepEqual(fwd.calls, [{ to: "avatar" }])

	const bigDocMsg = message({
		id: 52,
		message: "юки поставь на аву",
		date: Math.floor(Date.now() / 1000),
		media: new Api.MessageMediaDocument({
			document: new Api.Document({
				id: bigInt(77),
				accessHash: bigInt(1),
				fileReference: Buffer.alloc(0),
				date: Math.floor(Date.now() / 1000),
				mimeType: "image/png",
				size: bigInt(12 * 1024 * 1024),
				dcId: 2,
				attributes: [],
			}),
		}),
	})
	const big = setup("юки поставь на аву", { message: bigDocMsg })
	await assert.rejects(
		big.op.execute(big.client, "set-profile-photo", {}),
		/Картинка больше 10 МБ/u,
	)
})

it("formats LLM-originated publish and caption text into Telegram entities", async () => {
	const f = setup("юки напиши в щитпост анонс")
	let sent: Record<string, unknown> | undefined
	f.client.sendMessage = (async (_peer: unknown, options: Record<string, unknown>) => {
		sent = options
		return { id: 25, chatId: pub.id }
	}) as never
	await f.op.execute(f.client, "publish", {
		chatId: "casual",
		text: "**Анонс** и [сайт](https://example.com)",
	})
	assert.equal(sent?.message, "Анонс и сайт")
	assert.equal(sent?.parseMode, false)
	assert.deepEqual(
		((sent?.formattingEntities ?? []) as Api.TypeMessageEntity[]).map((e) => [
			e.className,
			e.offset,
			e.length,
		]),
		[
			["MessageEntityBold", 0, 5],
			["MessageEntityTextUrl", 8, 4],
		],
	)

	const withPhoto = setup("юки отправь в щитпост подпись", {
		message: message({ message: "юки отправь в щитпост подпись", media: photo }),
	})
	let fileSent: Record<string, unknown> | undefined
	withPhoto.client.sendFile = (async (_peer: unknown, options: Record<string, unknown>) => {
		fileSent = options
		return { id: 25, chatId: pub.id }
	}) as never
	await withPhoto.op.execute(withPhoto.client, "send-file", {
		chatId: "casual",
		text: "**жирная** подпись",
	})
	assert.equal(fileSent?.caption, "жирная подпись")
	assert.equal(fileSent?.parseMode, false)
	assert.deepEqual(
		((fileSent?.formattingEntities ?? []) as Api.TypeMessageEntity[]).map((e) => [
			e.className,
			e.offset,
			e.length,
		]),
		[["MessageEntityBold", 0, 6]],
	)
})

it("rejects overlong text or captions before claiming the send", async () => {
	const textOp = setup("юки напиши в щитпост длинный пост")
	let sends = 0
	textOp.client.sendMessage = (async () => {
		sends++
		return { id: 25, chatId: pub.id }
	}) as never
	await assert.rejects(
		textOp.op.execute(textOp.client, "publish", { chatId: "casual", text: "а".repeat(4097) }),
		/4096/u,
	)
	assert.equal(textOp.op.started, false)
	assert.equal(sends, 0)
	const captionOp = setup("юки отправь в щитпост подпись", {
		message: message({ message: "юки отправь в щитпост подпись", media: photo }),
	})
	captionOp.client.sendFile = (async () => {
		sends++
		return { id: 25, chatId: pub.id }
	}) as never
	await assert.rejects(
		captionOp.op.execute(captionOp.client, "send-file", {
			chatId: "casual",
			text: "а".repeat(1025),
		}),
		/1024/u,
	)
	assert.equal(captionOp.op.started, false)
	assert.equal(sends, 0)
})

it("keeps explicit user-typed literal post text literal", async () => {
	const literal = setup("юки, запости в щитпост: **не жирный** текст")
	assert.deepEqual(literal.op.literalPost, { chatId: "casual", text: "**не жирный** текст" })
	let sent: Record<string, unknown> | undefined
	literal.client.sendMessage = (async (_peer: unknown, options: Record<string, unknown>) => {
		sent = options
		return { id: 25, chatId: pub.id }
	}) as never
	await literal.op.execute(literal.client, "publish", literal.op.literalPost!)
	assert.equal(sent?.message, "**не жирный** текст")
	assert.deepEqual(sent?.formattingEntities, [])
})

it("recognizes success claims and their common paraphrases for failed operations", () => {
	for (const text of [
		"Пост опубликован",
		"Пост опубликован в @main_feed",
		"Всё вышло, пост уже в канале",
		"В канале всё есть",
		"Выложено",
		"Готово!",
		"Запостила",
		"Отправила",
		"Обновила пост",
		"Запланировала",
		"Убрала ссылку",
		"Написала ему",
	])
		assert.equal(claimsOperationSuccess(text), true, text)
	for (const text of [
		"Не получилось опубликовать",
		"Пост не опубликован",
		"Телеграм не подтвердил действие",
		"Пока не получилось, подтверждения нет",
		"Я подготовила текст, но не отправила",
		"Почему текст не в формате?",
		"Как дела?",
	])
		assert.equal(claimsOperationSuccess(text), false, text)
})

it("formats edit-post text and preserves existing post formatting through the edit", async () => {
	const f = setup("юки измени текст поста https://t.me/test_edits/77: **текст**")
	const peerId = new Api.PeerChannel({ channelId: bigInt(41235) })
	let current = new Api.Message({
		id: 77,
		post: true,
		out: true,
		peerId,
		message: "старый текст",
		entities: [new Api.MessageEntityBold({ offset: 0, length: 6 })],
		date: 1,
	})
	f.client.getMessages = (async () => [current]) as never
	const writes: Api.messages.EditMessage[] = []
	f.client.invoke = (async (request: Api.messages.EditMessage) => {
		assert.ok(request instanceof Api.messages.EditMessage)
		writes.push(request)
		current = new Api.Message({
			id: 77,
			post: true,
			out: true,
			peerId,
			message: request.message,
			entities: request.entities?.length ? request.entities : null,
			editDate: 2,
			date: 1,
		})
		return true
	}) as never
	assert.ok(f.op.postRef)
	const result = await f.op.execute(f.client, "edit-post", {
		text: "старый **текст**",
	})
	assert.match(result.content[0].text, /обновила пост/u)
	assert.equal(writes.length, 1)
	assert.equal(writes[0]!.message, "старый текст")
	assert.deepEqual(
		(writes[0]!.entities ?? []).map((e) => [e.className, e.offset, e.length]),
		[
			["MessageEntityBold", 0, 6],
			["MessageEntityBold", 7, 5],
		],
	)
})

it("ignores benign extra metadata keys on group operations while rejecting conflicting targets", async () => {
	const ok = setup("юки поставь это на аву", { message: message({ media: photo }) })
	const res = await ok.op.execute(ok.client, "set-profile-photo", { reason: "новая ава" })
	assert.match(res.content[0].text, /поставила на аву/u)
	const bad = setup("юки поставь это на аву", { message: message({ media: photo }) })
	await assert.rejects(
		bad.op.execute(bad.client, "set-profile-photo", { target: other }),
		/Лишний параметр/u,
	)
})
