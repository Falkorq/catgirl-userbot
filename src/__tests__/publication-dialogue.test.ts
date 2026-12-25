import assert from "node:assert/strict"
import { it } from "node:test"
import bigInt from "big-integer"
import type { OpenClawConfig, PluginRuntime } from "openclaw/plugin-sdk/core"
import { Api, type TelegramClient } from "telegram"
import { resolveConfig } from "../config.js"
import type { GroupSource } from "../group-operations.js"
import { createPublicationDialogue } from "../publication-dialogue.js"
import { isFramingBubble, materialCurrent } from "../publication-material.js"

const room = "-10044567"
const main = { id: "-10044111", handle: "main_feed", style: "main", automatic: true }
const casual = { id: "-10044222", handle: "test_feed", style: "casual", automatic: true }
const original = "юки запости шутку в канал студии"
const selfRequest = "юки, в @main_feed представься подписчикам и сделай своё селфи"
const line = "я Юки, кошкодевочка, буду болтать тут про монтаж и смешные склейки"
function fixture() {
	const declarations = [{ ...main }, { ...casual }]
	const config = resolveConfig({
		publications: declarations,
		groupOperations: true,
		allowFrom: ["11", "12", "13"],
		fullAccessFrom: ["11", "12"],
		groups: { [room]: { allowFrom: ["*"] } },
	})
	const cfg: OpenClawConfig = { commands: { allowFrom: { "telegram-userbot": ["11", "12"] } } }
	let now = 1000
	const store = createPublicationDialogue(() => now)
	const request = (text = original, id = 10, senderId = "11", reply?: number): GroupSource => ({
		accountId: "test",
		chatId: room,
		senderId,
		text,
		signal: new AbortController().signal,
		message: {
			id,
			chatId: room,
			senderId,
			message: text,
			replyTo: reply ? { replyToMsgId: reply } : undefined,
		} as unknown as Api.Message,
		parent: reply ? ({ id: reply, out: true, chatId: room } as unknown as Api.Message) : undefined,
		current: () => ({ config, cfg }),
	})
	const sent: { dest: string; text: string; image: boolean }[] = []
	const modelInputs: string[] = []
	const publish = (
		peer: Api.InputPeerChannel,
		o: { caption?: string; message?: string; file?: { name: string } },
	) => {
		const target = `-100${peer.channelId}`
		sent.push({ dest: target, text: o.caption ?? o.message ?? "", image: !!o.file })
		return { id: 101, chatId: target }
	}
	const client = {
		connected: true,
		getEntity: async (name: string) => {
			const c = declarations.find((c) => `@${c.handle}` === name)
			assert.ok(c)
			return new Api.Channel({
				broadcast: true,
				id: bigInt(c.id.slice(4)),
				username: c.handle,
				accessHash: bigInt(1),
				adminRights: new Api.ChatAdminRights({ postMessages: true }),
			} as never)
		},
		getMe: async () =>
			new Api.User({
				self: true,
				id: bigInt(900),
				photo: new Api.UserProfilePhoto({ photoId: bigInt(555), dcId: 1 }),
			}),
		downloadProfilePhoto: async (u: Api.User) => {
			assert.equal(u.self, true)
			return Buffer.from([255, 216, 255, 1, 1, 1, 1, 1, 1, 1, 255, 217])
		},
		sendFile: publish,
		sendMessage: publish,
	} as unknown as TelegramClient
	const runtime = {
		llm: {
			complete: async (p: Record<string, unknown>) => {
				assert.equal(p.tools, undefined)
				assert.equal(p.model, undefined, "use the configured model without an override")
				assert.equal(p.sessionKey, undefined)
				modelInputs.push(JSON.stringify(p.messages))
				return {
					text: JSON.stringify({ text: line }),
					provider: "opencode-go",
					model: "deepseek-v4.1-flash",
					agentId: "userbot",
					execution: { mode: "direct-provider" },
					stopReason: "stop",
					usage: { totalTokens: 150 },
				}
			},
		},
	} as unknown as PluginRuntime
	function ask(text = original) {
		const q = store.resolve(request(text))
		assert.ok(q?.kind === "ask")
		assert.match(q.text, /основной.*щитпост/iu)
		q.record(11)
	}
	return {
		store,
		request,
		ask,
		sent,
		runtime,
		client,
		modelInputs,
		config,
		cfg,
		advance: (ms: number) => {
			now += ms
		},
	}
}
it("accepts a second authorized speaker replying to Yuki's delivered question once, preserving the first task", async () => {
	const f = fixture()
	f.ask()
	assert.equal(f.store.resolve(f.request("ха-ха", 12, "12")), undefined)
	const answer = f.request("в основной", 14, "12", 11)
	const picked = f.store.resolve(answer)
	assert.ok(picked?.kind === "publish")
	assert.equal(picked.confirmedPost, undefined)
	assert.equal(f.store.resolve(f.request("в щитпост", 15, "11", 11)), undefined)
	assert.equal(await picked.run(f.client, f.runtime), "запостила в основной")
	assert.deepEqual(picked.confirmedPost, { publication: main, messageId: 101 })
	await picked.run(f.client, f.runtime)
	assert.deepEqual(f.sent, [{ text: line, dest: main.id, image: false }])
	assert.match(f.modelInputs[0], /запости шутку/u)
	assert.doesNotMatch(f.modelInputs[0], /ха-ха|в основной/u)
})
it("does not turn a short agreement, another room, forwarded text, expired question or a forged reply into a grant", () => {
	const f = fixture()
	const s = f.store
	const select = f.request("в основной", 14, "12", 11)
	assert.equal(s.resolve(select), undefined)
	const q = s.resolve(f.request())
	assert.ok(q?.kind === "ask")
	q.record(0)
	assert.equal(s.resolve(select), undefined)
	q.record(11)
	for (const bad of [
		f.request("да", 14, "12", 11),
		f.request("в основной", 14, "13", 11),
		f.request("в основной", 14, "12", 13),
		f.request("в основной", 14, "12"),
		f.request("в основной, и отправь ещё везде", 14, "12", 11),
		{ ...select, accountId: "other" },
		{ ...select, threadId: 99 },
		{ ...select, parent: undefined },
		{ ...select, parent: { ...select.parent, out: false } as Api.Message },
		{ ...select, message: { ...select.message, fwdFrom: {} } as Api.Message },
	])
		assert.equal(s.resolve(bad), undefined)
	f.advance(240000)
	assert.equal(s.resolve(select), undefined)
})
it("keeps literal text exact and does not let the original channel alias override a 'casual' answer", async () => {
	const f = fixture()
	f.ask("юки запости в канал студии: Сохрани этот регистр!")
	const run = f.store.resolve(f.request("в щитпост", 13, "11", 11))
	assert.ok(run?.kind === "publish")
	await run.run(f.client, f.runtime)
	assert.deepEqual(f.sent, [{ dest: casual.id, text: "Сохрани этот регистр!", image: false }])
	assert.equal(f.modelInputs.length, 0)
})
it("reuses the approved outgoing text when the operator says to publish this", async () => {
	const f = fixture()
	const source = "премьера в 19:00, захватите чай"
	const parent = { id: 12, out: true, chatId: room, message: source } as unknown as Api.Message
	f.client.getInputEntity = async () =>
		new Api.InputPeerChannel({ channelId: bigInt(44567), accessHash: bigInt(1) })
	f.client.getMessages = (async () => [parent]) as never
	const run = f.store.resolve({
		...f.request("юки запости в @main_feed это", 13, "11", 12),
		parent,
	})
	assert.ok(run?.kind === "publish")
	await run.run(f.client, f.runtime)
	assert.deepEqual(f.sent, [{ dest: main.id, text: source, image: false }])
	assert.equal(f.modelInputs.length, 0)
})
it("rechecks the rights of both participants, cancellation, and the bound handle before sending", async () => {
	for (const change of ["author", "selector", "rename", "cancel", "timeout"]) {
		const f = fixture()
		f.ask()
		const select = f.request("в основной", 15, "12", 11)
		const post = f.store.resolve(select)
		assert.ok(post?.kind === "publish")
		f.client.getEntity = async () => {
			if (change === "rename") f.config.publications![0].handle = "other"
			if (change === "cancel") f.store.cancel(select, "11", "отмена")
			if (change === "timeout") f.advance(245000)
			if (change === "author" || change === "selector")
				f.config.denyFrom.push(change === "author" ? "11" : "12")
			return new Api.Channel({
				broadcast: true,
				id: bigInt("44111"),
				username: main.handle,
				accessHash: bigInt(5),
				creator: true,
			} as never)
		}
		await post.run(f.client, f.runtime)
		assert.equal(f.sent.length, 0, change)
	}
})
it("carries a requested introduction and avatar through the channel question, cancels and replaces old requests", async () => {
	const f = fixture()
	f.ask("юки представься и сделай своё селфи в канал студии")
	f.store.cancel(f.request(), "11", "юки не надо")
	assert.equal(f.store.resolve(f.request("в основной", 14, "12", 11)), undefined)
	const q = f.store.resolve(f.request("юки представься и сделай своё селфи в канал студии", 16))
	assert.ok(q?.kind === "ask")
	q.record(17)
	const op = f.store.resolve(f.request("в @test_feed", 19, "12", 17))
	assert.ok(op?.kind === "publish")
	await op.run(f.client, f.runtime)
	assert.deepEqual(f.sent, [{ text: line, dest: casual.id, image: true }])
})
it("handles an explicitly named introduction without attaching an unsolicited photo", async () => {
	const f = fixture()
	const op = f.store.resolve(f.request("юки в @main_feed представься и расскажи о себе"))
	assert.ok(op?.kind === "publish")
	await op.run(f.client, f.runtime)
	assert.deepEqual(f.sent, [{ text: line, dest: main.id, image: false }])
})
it("uses a safe introduction fallback when the isolated model gives no usable draft", async () => {
	const f = fixture()
	f.runtime.llm.complete = async () =>
		({
			agentId: "userbot",
			provider: "opencode-go",
			model: "deepseek-v4.1-flash",
			execution: { mode: "direct-provider" },
			stopReason: "stop",
			text: JSON.stringify({ text: null }),
		}) as never
	const op = f.store.resolve(f.request("юки в @main_feed представься и сделай свое селфи"))
	assert.ok(op?.kind === "publish")
	assert.match(await op.run(f.client, f.runtime), /аватарк/u)
	assert.equal(f.sent[0].text, "я юки, кошкодевочка. буду писать про монтаж и иногда шутить")
})
it("understands the follow-up wording about a self portrait and publishes the profile photo", async () => {
	const f = fixture()
	const op = f.store.resolve(
		f.request("юки, запости в @main_feed своё представление и добавь картинку как селфи"),
	)
	assert.ok(op?.kind === "publish")
	await op.run(f.client, f.runtime)
	assert.deepEqual(f.sent, [{ text: line, dest: main.id, image: true }])
})
it("sends one native photo with the introduction caption, never a camera claim or a second message", async () => {
	const f = fixture()
	const post = f.store.resolve(f.request(selfRequest))
	assert.ok(post?.kind === "publish")
	assert.match(await post.run(f.client, f.runtime), /аватарк/u)
	assert.deepEqual(f.sent, [{ dest: main.id, text: line, image: true }])
	assert.doesNotMatch(f.modelInputs[0], /@main_feed/u)
})
it("does not substitute another photo, post without a requested avatar, or retry ambiguous sends", async () => {
	for (const mode of ["missing", "wrong", "timeout", "invalid", "denied"]) {
		const f = fixture()
		const op = f.store.resolve(f.request(selfRequest))
		assert.ok(op?.kind === "publish")
		let calls = 0
		if (mode === "missing") f.client.downloadProfilePhoto = async () => Buffer.alloc(0)
		if (mode === "wrong") f.client.getMe = (async () => new Api.User({ id: bigInt(33) })) as never
		if (mode === "denied")
			f.client.getEntity = (async () =>
				new Api.Channel({
					broadcast: true,
					id: bigInt(44111),
					username: main.handle,
					accessHash: bigInt(1),
				} as never)) as never
		if (mode === "invalid") f.runtime.llm.complete = async () => ({ text: "bad" }) as never
		if (mode === "timeout")
			f.client.sendFile = async () => {
				calls++
				throw Error("timeout")
			}
		const response = await op.run(f.client, f.runtime)
		assert.doesNotMatch(response, /запостила/u)
		assert.equal(op.confirmedPost, undefined)
		await op.run(f.client, f.runtime)
		assert.equal(calls, mode === "timeout" ? 1 : 0)
		assert.equal(f.sent.length, 0)
	}
})
it("leaves non-orders, planned posts and ambiguous targets to the normal conversation", () => {
	const f = fixture()
	for (const s of [
		"юки, что ты напишешь в основной?",
		"юки не запости в @main_feed ничего",
		"юки запости в @other_channel текст",
		"юки напиши в @main_feed в 17:20 шутку",
		"юки в основной и в щитпост представься",
		"юки напиши пост про основной канал",
		"юки запости завтра в основной канал шутку",
		"юки представься пожалуйста",
		"юки запости в основной черновик, не публикуй",
		"юки, а если в @main_feed представься",
		"юки запости в основной пост из лички",
	])
		assert.equal(f.store.resolve(f.request(s)), undefined, s)
})

it("never substitutes a generated text for an unbound, edited, missing or different approved message", async () => {
	for (const mode of [
		"missing",
		"wrong",
		"other",
		"edited",
		"short",
		"failed",
		"forwarded",
		"hidden",
		"forged",
	]) {
		const f = fixture()
		const src = f.request(
			"юки запости в @main_feed вот это",
			23,
			"11",
			mode === "forged" ? undefined : 17,
		)
		const parent = {
			id: mode === "wrong" ? 16 : 17,
			out: mode !== "other",
			chatId: room,
			senderId: "91",
			message:
				mode === "failed"
					? "не получилось подготовить пост, ничего не отправляла"
					: mode === "short"
						? "чай!"
						: "показ перенесли на завтра",
			fwdFrom: mode === "forwarded" ? {} : undefined,
			noforwards: mode === "hidden",
		} as unknown as Api.Message
		src.parent = mode === "missing" ? undefined : parent
		f.client.getInputEntity = async () =>
			new Api.InputPeerChannel({ channelId: bigInt(44567), accessHash: bigInt.one })
		f.client.getMessages = (async () => [
			mode === "edited" ? { ...parent, message: "редактор изменил" } : parent,
		]) as never
		const op = f.store.resolve(src)
		if (op?.kind === "publish") await op.run(f.client, f.runtime)
		else assert.equal(op?.kind, "cancel", mode)
		assert.equal(f.modelInputs.length, 0, mode)
		assert.equal(f.sent.length, mode === "short" ? 1 : 0, mode)
	}
})
it("preserves all delivered parts of one draft through channel selection and never borrows a different speaker's draft", async () => {
	const f = fixture()
	const p = f.request("юки подготовь текст для канала", 10)
	const parts = ["Открываемся в 12:00", "Вход свободный", "ждём всех"]
	const rows = parts.map(
		(message, i) => ({ out: true, chatId: room, id: 11 + i, message }) as unknown as Api.Message,
	)
	for (const m of rows) f.store.remember(p, m.id, m.message)
	f.client.getInputEntity = async () =>
		new Api.InputPeerChannel({ channelId: bigInt(44567), accessHash: bigInt.one })
	f.client.getMessages = (async () => rows) as never
	assert.equal(f.store.resolve(f.request("юки запости в @main_feed это", 14, "12"))?.kind, "cancel")
	const q = f.store.resolve({
		...f.request("юки запости это в канал", 15, "11", 12),
		parent: rows[1],
	})
	assert.ok(q?.kind === "ask")
	q.record(16)
	const chosen = f.store.resolve(f.request("в основной", 17, "12", 16))
	assert.ok(chosen?.kind === "publish")
	await chosen.run(f.client, f.runtime)
	assert.deepEqual(f.sent, [{ text: parts.join("\n\n"), image: false, dest: main.id }])
	assert.equal(f.modelInputs.length, 0)
})
it("a why follow-up explains the failed preparation without a second publication attempt", () => {
	const f = fixture(),
		failed = f.request("юки запости в основной шутку", 10)
	f.store.remember(failed, 11, "не получилось подготовить пост, ничего не отправляла")
	const reason = f.store.resolve(f.request("почему", 12, "11", 11))
	assert.ok(reason?.kind === "cancel")
	assert.match(reason.text, /черновик/)
	assert.equal(f.store.resolve(f.request("почему", 13, "12", 11)), undefined)
	assert.equal(f.store.resolve(f.request("почему", 14, "11", 12)), undefined)
	assert.equal(f.sent.length, 0)
})
it("leaves a response to a channel post to the contextual tools instead of inventing missing context", () => {
	const f = fixture()
	for (const s of [
		"юки запости в @main_feed ответ на вопрос читателя",
		"юки запости в @main_feed ответ на последний комментарий",
		"юки ответь в канале на реплай",
	])
		assert.equal(f.store.resolve(f.request(s)), undefined, s)
})

it("keeps the approved draft's hidden links and UTF-16 offsets and detects link-only edits", async () => {
	for (const changed of [false, true]) {
		const f = fixture()
		const draft = f.request("юки напиши пост", 10)
		const address = "https://example.org/red-blue"
		const text = "😺 Премьера"
		const first = { id: 11, out: true, chatId: room, message: text } as unknown as Api.Message
		const second = {
			id: 12,
			out: true,
			chatId: room,
			message: "афиша",
			entities: [new Api.MessageEntityTextUrl({ offset: 0, length: 5, url: address })],
		} as unknown as Api.Message
		f.store.remember(draft, 11, text)
		f.store.remember(draft, 12, "[афиша](https://example.org/red-blue)")
		const op = f.store.resolve({
			...f.request("юки запости в @main_feed", 14, "11", 11),
			parent: first,
		})
		assert.ok(op?.kind === "publish")
		if (changed)
			second.entities = [
				new Api.MessageEntityTextUrl({ offset: 0, length: 5, url: "https://example.org/other" }),
			]
		f.client.getInputEntity = async () =>
			new Api.InputPeerChannel({ channelId: bigInt(44567), accessHash: bigInt.one })
		f.client.getMessages = (async () => [second, first]) as never
		let sent = 0
		f.client.sendMessage = (async (
			_: unknown,
			opts: { message: string; formattingEntities: Api.MessageEntityTextUrl[] },
		) => {
			assert.equal(opts.message, "😺 Премьера\n\nафиша")
			assert.equal(opts.formattingEntities[0].url, address)
			assert.equal(opts.formattingEntities[0].offset, text.length + 2)
			sent++
			return { id: 123, chatId: main.id }
		}) as never
		await op.run(f.client, f.runtime)
		assert.equal(sent, changed ? 0 : 1)
		assert.equal(f.modelInputs.length, 0)
	}
})

it("publishes only draft content without chat framing or clarifying questions", async () => {
	const f = fixture()
	const draft = f.request("юки подготовь пост про утро монтажёра", 10)
	const bubbles = [
		"вот вариант:",
		"**Утро монтажёра**",
		"Кофе, таймлайн и тишина в дискорде",
		"как тебе?",
	]
	const boldText = "Утро монтажёра"
	const rows = [
		{ id: 11, out: true, chatId: room, senderId: "11", message: "вот вариант:", entities: [] },
		{
			id: 12,
			out: true,
			chatId: room,
			senderId: "11",
			message: boldText,
			entities: [new Api.MessageEntityBold({ offset: 0, length: boldText.length })],
		},
		{
			id: 13,
			out: true,
			chatId: room,
			senderId: "11",
			message: "Кофе, таймлайн и тишина в дискорде",
			entities: [],
		},
		{ id: 14, out: true, chatId: room, senderId: "11", message: "как тебе?", entities: [] },
	]
	for (const [index, bubble] of bubbles.entries()) f.store.remember(draft, 11 + index, bubble)
	f.client.getInputEntity = async () =>
		new Api.InputPeerChannel({ channelId: bigInt(44567), accessHash: bigInt(1) })
	f.client.getMessages = (async (_peer: unknown, opts: { ids: number[] }) =>
		opts.ids.map((id) => rows.find((row) => row.id === id))) as never
	const opts: Record<string, unknown>[] = []
	f.client.sendMessage = (async (_peer: unknown, o: Record<string, unknown>) => {
		opts.push(o)
		return { id: 101, chatId: main.id }
	}) as never
	const publish = f.store.resolve(f.request("юки запости это в @main_feed", 20, "11"))
	assert.ok(publish?.kind === "publish")
	assert.equal(await publish.run(f.client, f.runtime), "запостила в основной")
	assert.equal(opts.length, 1)
	assert.equal(opts[0].message, "Утро монтажёра\n\nКофе, таймлайн и тишина в дискорде")
	assert.equal(opts[0].parseMode, false)
	assert.deepEqual(
		(opts[0].formattingEntities as Api.TypeMessageEntity[]).map((e) => [
			e.className,
			e.offset,
			e.length,
		]),
		[["MessageEntityBold", 0, boldText.length]],
	)
	assert.equal(f.modelInputs.length, 0)

	// Replying to the trailing chat question publishes the trimmed draft, never the question.
	const g = fixture()
	const replyDraft = g.request("юки подготовь пост про утро монтажёра", 10)
	for (const [index, bubble] of bubbles.entries()) g.store.remember(replyDraft, 11 + index, bubble)
	g.client.getInputEntity = async () =>
		new Api.InputPeerChannel({ channelId: bigInt(44567), accessHash: bigInt(1) })
	g.client.getMessages = (async (_peer: unknown, opts: { ids: number[] }) =>
		opts.ids.map((id) => rows.find((row) => row.id === id))) as never
	let replyOpts: Record<string, unknown> | undefined
	g.client.sendMessage = (async (_peer: unknown, o: Record<string, unknown>) => {
		replyOpts = o
		return { id: 101, chatId: main.id }
	}) as never
	const replied = g.store.resolve({
		...g.request("юки запости это в @main_feed", 21, "11", 14),
		parent: rows[3] as unknown as Api.Message,
	})
	assert.ok(replied?.kind === "publish")
	await replied.run(g.client, g.runtime)
	assert.equal(replyOpts?.message, "Утро монтажёра\n\nКофе, таймлайн и тишина в дискорде")
})

it("never publishes a clarifying question as the post", async () => {
	const f = fixture()
	const draft = f.request("юки подготовь пост про утро монтажёра", 10)
	f.store.remember(draft, 11, "в какой канал?")
	const nonReply = f.store.resolve(f.request("юки запости это в @main_feed", 12, "11"))
	assert.ok(nonReply?.kind === "cancel")
	assert.match(nonReply.text, /не было текста поста|черновик/iu)
	const g = fixture()
	const other = g.request("юки подготовь пост про утро монтажёра", 10)
	g.store.remember(other, 11, "в какой канал?")
	const question = { id: 11, out: true, chatId: room, senderId: "11", message: "в какой канал?" }
	const replyParent = { ...question } as unknown as Api.Message
	const replied = g.store.resolve({
		...g.request("юки запости это в @main_feed", 12, "11", 11),
		parent: replyParent,
	})
	assert.ok(replied?.kind === "cancel")
	assert.match(replied.text, /не было текста поста|черновик/iu)
	const h = fixture()
	const orphanParent = { ...question } as unknown as Api.Message
	const orphan = h.store.resolve({
		...h.request("юки запости это в @main_feed", 12, "11", 11),
		parent: orphanParent,
	})
	assert.ok(orphan?.kind === "cancel")
	assert.match(orphan.text, /не было текста поста|черновик/iu)
	assert.equal(f.sent.length + g.sent.length + h.sent.length, 0)
})

it("keeps real draft questions that merely mention framing words and filters only whole framing bubbles", async () => {
	for (const framing of [
		"в какой канал?",
		"как тебе?",
		"куда постить?",
		"как тебе такое?",
		"в основной или в щитпост?",
		"что думаешь?",
		"нормально?",
	])
		assert.equal(isFramingBubble(framing), true, framing)
	for (const content of [
		"Что нового в канале?",
		"Как тебе такой монтаж?",
		"Куда катится монтаж?",
		"Отправляем новый выпуск?",
		"Публикуем новый выпуск?",
		"Как вам наш новый канал?",
		"Когда отправляемся в поездку?",
	])
		assert.equal(isFramingBubble(content), false, content)

	const publishBubbles = async (bubbles: string[], expected: string) => {
		const f = fixture()
		const draft = f.request("юки подготовь пост про монтаж", 10)
		const rows = bubbles.map((message, index) => ({
			id: 11 + index,
			out: true,
			chatId: room,
			senderId: "11",
			message,
			entities: [],
		}))
		for (const row of rows) f.store.remember(draft, row.id, row.message)
		f.client.getInputEntity = async () =>
			new Api.InputPeerChannel({ channelId: bigInt(44567), accessHash: bigInt(1) })
		f.client.getMessages = (async (_peer: unknown, opts: { ids: number[] }) =>
			opts.ids.map((id) => rows.find((row) => row.id === id))) as never
		let opts: Record<string, unknown> | undefined
		f.client.sendMessage = (async (_peer: unknown, o: Record<string, unknown>) => {
			opts = o
			return { id: 101, chatId: main.id }
		}) as never
		const publish = f.store.resolve(f.request("юки запости это в @main_feed", 30, "11"))
		assert.ok(publish?.kind === "publish", bubbles.join(" | "))
		assert.equal(await publish.run(f.client, f.runtime), "запостила в основной")
		assert.equal(opts?.message, expected, bubbles.join(" | "))
		assert.equal(f.modelInputs.length, 0)
	}
	for (const content of [
		"Что нового в канале?",
		"Как тебе такой монтаж?",
		"Куда катится монтаж?",
		"Отправляем новый выпуск?",
		"Публикуем новый выпуск?",
	])
		await publishBubbles([content], content)
	await publishBubbles(
		["вот вариант:", "Утро монтажёра", "Как тебе такой монтаж?"],
		"Утро монтажёра\n\nКак тебе такой монтаж?",
	)
})

it("publishes multi-bubble drafts up to 4096 and explains genuinely too long drafts", async () => {
	const f = fixture()
	const draft = f.request("юки подготовь пост для канала", 10)
	const parts = ["а".repeat(1350), "б".repeat(1350), "в".repeat(1350)]
	const rows = parts.map((message, index) => ({
		id: 11 + index,
		out: true,
		chatId: room,
		senderId: "11",
		message,
		entities: [],
	}))
	for (const row of rows) f.store.remember(draft, row.id, row.message)
	f.client.getInputEntity = async () =>
		new Api.InputPeerChannel({ channelId: bigInt(44567), accessHash: bigInt(1) })
	f.client.getMessages = (async (_peer: unknown, opts: { ids: number[] }) =>
		opts.ids.map((id) => rows.find((row) => row.id === id))) as never
	let opts: Record<string, unknown> | undefined
	f.client.sendMessage = (async (_peer: unknown, o: Record<string, unknown>) => {
		opts = o
		return { id: 101, chatId: main.id }
	}) as never
	const publish = f.store.resolve(f.request("юки запости это в @main_feed", 30, "11"))
	assert.ok(publish?.kind === "publish")
	assert.equal(await publish.run(f.client, f.runtime), "запостила в основной")
	assert.equal(opts?.message, parts.join("\n\n"))
	assert.equal(String(opts?.message ?? "").length, 4054)
	assert.equal(f.modelInputs.length, 0)

	const g = fixture()
	const bigDraft = g.request("юки подготовь пост для канала", 10)
	const bigParts = ["я".repeat(1400), "я".repeat(1400), "я".repeat(1400)]
	for (const [index, message] of bigParts.entries()) g.store.remember(bigDraft, 11 + index, message)
	let sends = 0
	g.client.sendMessage = (async () => {
		sends++
		return { id: 101, chatId: main.id }
	}) as never
	const tooLong = g.store.resolve(g.request("юки запости в @main_feed это", 30, "11"))
	assert.ok(tooLong?.kind === "publish")
	const answer = await tooLong.run(g.client, g.runtime)
	assert.match(answer, /4096/u)
	assert.match(answer, /длинн/iu)
	assert.equal(sends, 0)
	assert.equal(g.modelInputs.length, 0)

	// A single oversized bubble must not wipe the previously saved draft.
	const h = fixture()
	const kept = h.request("юки подготовь пост для канала", 10)
	h.store.remember(kept, 11, "первый абзац")
	h.store.remember(kept, 12, "я".repeat(4200))
	let keptSends = 0
	h.client.sendMessage = (async () => {
		keptSends++
		return { id: 101, chatId: main.id }
	}) as never
	const keptPublish = h.store.resolve(h.request("юки запости в @main_feed это", 30, "11"))
	assert.ok(keptPublish?.kind === "publish")
	assert.match(await keptPublish.run(h.client, h.runtime), /4096/u)
	assert.equal(keptSends, 0)
})

it("reports accurate materialCurrent failure causes", async () => {
	const client = {
		getInputEntity: async () =>
			new Api.InputPeerChannel({ channelId: bigInt(44567), accessHash: bigInt(1) }),
		getMessages: async (_peer: unknown, opts: { ids: number[] }) =>
			opts.ids.map((id) => ({
				id,
				out: true,
				chatId: room,
				senderId: "11",
				message: "текст поста",
				entities: [],
			})),
	} as unknown as TelegramClient
	const material = {
		parts: [{ id: 11, text: "текст поста", links: "[]" }],
		source: room,
		author: "11",
	}
	assert.deepEqual(await materialCurrent(client, "material-test", material), {
		ok: true,
		entities: [],
	})
	client.getMessages = async () => [] as never
	assert.deepEqual(await materialCurrent(client, "material-test", material), {
		ok: false,
		reason: "deleted",
	})
	client.getMessages = async () =>
		[{ id: 11, out: true, chatId: room, senderId: "11", message: "другой", entities: [] }] as never
	assert.deepEqual(await materialCurrent(client, "material-test", material), {
		ok: false,
		reason: "changed",
	})
	const many = "а".repeat(101)
	client.getMessages = async () =>
		[
			{
				id: 11,
				out: true,
				chatId: room,
				senderId: "11",
				message: many,
				entities: Array.from(
					{ length: 101 },
					(_, index) => new Api.MessageEntityBold({ offset: index, length: 1 }),
				),
			},
		] as never
	assert.deepEqual(
		await materialCurrent(client, "material-test", {
			...material,
			parts: [{ id: 11, text: many, links: "[]" }],
		}),
		{ ok: false, reason: "entities" },
	)
	assert.deepEqual(
		await materialCurrent(client, "material-test", {
			...material,
			parts: [{ id: 11, text: "я".repeat(4097), links: "[]" }],
		}),
		{ ok: false, reason: "too-long" },
	)
	client.getMessages = async () =>
		[
			{
				id: 11,
				out: true,
				chatId: room,
				senderId: "11",
				message: "текст поста",
				entities: [new Api.MessageEntityBold({ offset: 5, length: 50 })],
			},
		] as never
	assert.deepEqual(await materialCurrent(client, "material-test", material), {
		ok: false,
		reason: "markup",
	})
	client.getMessages = async () => {
		throw Error("network")
	}
	assert.deepEqual(await materialCurrent(client, "material-test", material), {
		ok: false,
		reason: "unavailable",
	})
})

it("formats isolated compose output and never sends literal Markdown", async () => {
	const f = fixture()
	let opts: Record<string, unknown> | undefined
	f.client.sendMessage = (async (_peer: unknown, o: Record<string, unknown>) => {
		opts = o
		return { id: 101, chatId: main.id }
	}) as never
	f.runtime.llm.complete = async () =>
		({
			text: JSON.stringify({ text: "**Анонс** и ||секрет||" }),
			provider: "opencode-go",
			model: "deepseek-v4.1-flash",
			agentId: "userbot",
			execution: { mode: "direct-provider" },
			stopReason: "stop",
			usage: { totalTokens: 50 },
		}) as never
	const op = f.store.resolve(f.request("юки напиши пост в @main_feed про стрим"))
	assert.ok(op?.kind === "publish")
	assert.equal(await op.run(f.client, f.runtime), "запостила в основной")
	assert.equal(opts?.message, "Анонс и секрет")
	assert.equal(opts?.parseMode, false)
	assert.deepEqual(
		((opts?.formattingEntities ?? []) as Api.TypeMessageEntity[]).map((e) => e.className),
		["MessageEntityBold", "MessageEntitySpoiler"],
	)
})

it("keeps the just delivered draft for a destination-only request but permits a creative rewrite through the live agent", async () => {
	const f = fixture()
	const draft = f.request("юки подготовь пост про спойлеры", 10)
	const message = "финал покажем завтра"
	f.store.remember(draft, 11, message)
	f.client.getInputEntity = async () =>
		new Api.InputPeerChannel({ channelId: bigInt(44567), accessHash: bigInt.one })
	f.client.getMessages = (async () => [{ id: 11, out: true, chatId: room, message }]) as never
	for (const text of [
		"юки почему он сказал запости в @main_feed это",
		"юки если я попрошу запости в @main_feed это",
		"юки запости в @main_feed это но перепиши короче",
	]) {
		const task = f.store.resolve(f.request(text, 12))
		assert.equal(task, undefined, text)
	}
	const request = f.store.resolve(f.request("юки запости в @main_feed", 14))
	assert.ok(request?.kind === "publish")
	await request.run(f.client, f.runtime)
	assert.deepEqual(f.sent, [{ text: message, dest: main.id, image: false }])
	assert.equal(f.modelInputs.length, 0)
})
