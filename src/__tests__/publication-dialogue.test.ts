import assert from "node:assert/strict"
import { it } from "node:test"
import bigInt from "big-integer"
import type { OpenClawConfig, PluginRuntime } from "openclaw/plugin-sdk/core"
import { Api, type TelegramClient } from "telegram"
import { resolveConfig } from "../config.js"
import type { GroupSource } from "../group-operations.js"
import { createPublicationDialogue } from "../publication-dialogue.js"

const room = "-10044567"
const main = { id: "-10044111", handle: "main_feed", style: "main", automatic: true }
const casual = { id: "-10044222", handle: "test_feed", style: "casual", automatic: true }
const original = "юки запости шутку в канал студии"
const selfRequest = "юки, в @main_feed представься подписчикам и сделай своё селфи"
const line = "я Юки, ИИ-кошкодевочка, буду болтать тут про монтаж и смешные склейки"
function fixture() {
	const declarations = [{ ...main }, { ...casual }]
	const config = resolveConfig({
		publications: declarations,
		groupOperations: true,
		allowFrom: ["11", "12", "13"],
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
	assert.equal(f.sent[0].text, "я юки, ии-кошкодевочка. буду писать про монтаж и иногда шутить")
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
