import assert from "node:assert/strict"
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it } from "node:test"
import { filterHistory } from "../history-filter.js"
import { createReplyEvidence } from "../reply-evidence.js"
import { createCorrectionLinks, createTurnFreshness, repeatedAside } from "../turn-freshness.js"

it("keeps a cancelled draft out of the next model prompt, including after restart, without storing its content", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "yuki-sent-"))
	t.after(() => rm(dir, { recursive: true, force: true }))
	let now = 1000
	const load = async () => {
		const store = createReplyEvidence("demo", () => now)
		await store.open(dir, () => assert.fail("I/O"))
		return store
	}
	const s = await load()
	const room = { chatId: "-12345678", threadId: 4 },
		text = "привет, вот и я"
	s.remember(room, text, "cancelled")
	await s.flush()
	const folder = join(dir, ".yuki", "telegram")
	assert.doesNotMatch(
		await readFile(join(folder, (await readdir(folder))[0]), "utf8"),
		/привет|12345678|demo/,
	)
	const ctx = {
		agentId: "userbot",
		sessionKey: "agent:userbot:telegram-userbot:demo:group:-12345678:thread:4",
		senderId: "91",
	}
	const messages = [
		{ role: "user", content: "что сказать?" },
		{ role: "assistant", content: text },
		{ role: "user", content: text },
		{ role: "assistant", content: text, tool_calls: [{ name: "x" }] },
		{ role: "assistant", content: [{ type: "text", text }] },
		{ role: "user", content: "ты не ответила" },
		{ role: "assistant", content: text },
	]
	const event = { runtime: "embedded", requestKind: "turn", payload: { messages } }
	const fresh = await load()
	const project = (key = ctx.sessionKey) =>
		filterHistory(
			event,
			{ ...ctx, sessionKey: key },
			() => undefined,
			(a) => (a === "demo" ? fresh : undefined),
		)
	const out = project()!.payload.messages
	assert.match(out[4].content, /отменён/)
	for (const i of [0, 1, 2, 3, 5, 6]) assert.equal(out[i], messages[i])
	assert.equal(Array.isArray(messages[4].content), true)
	for (const key of [
		ctx.sessionKey.replace("demo", "test"),
		ctx.sessionKey.replace("thread:4", "thread:5"),
		ctx.sessionKey.replace("-12345678", "-98765432"),
	])
		assert.equal(project(key), undefined)
	assert.match(fresh.hint(room) ?? "", /отменён/)
	fresh.remember(room, text)
	assert.equal(project(), undefined)
	fresh.remember(room, text, "partial")
	assert.match(project()!.payload.messages[4].content, /часть/)
	fresh.remember(room, text, "unconfirmed")
	assert.match(project()!.payload.messages[4].content, /подтверждена/)
	now += 86_400_000
	assert.equal(project(), undefined)
	assert.equal(fresh.hint(room), undefined)
	await fresh.flush()
})
it("preserves questions, real work and a speaker's sticker, skips superseded asides and stale pings", () => {
	let now = 0
	const s = createTurnFreshness(() => now)
	const turn = {
		sender: "8",
		topic: "group:1",
		id: 10,
		text: "привет",
		at: 0,
		keep: false,
		directed: false,
		incidental: true,
	}
	s.arrive(turn.topic, "8", 10, "привет", false)
	s.arrive(turn.topic, "8", 11, "", true)
	s.arrive("group:2", "8", 12, "новая тема", false)
	assert.equal(s.status(turn), undefined)
	now = 2000
	s.arrive(turn.topic, "8", 12, "там загадка", false)
	assert.equal(s.status({ ...turn, text: "нет", incidental: false, directed: true }), "clarified")
	for (let i = 13; i <= 22; i++) s.arrive(turn.topic, "7", i, "шум", false)
	now = 125000
	for (const text of ["юки", "алло", "юки ты тут?", "спокойной ночи"])
		assert.equal(s.status({ ...turn, text, directed: true }), "old-ping")
	assert.equal(s.status({ ...turn, text: "несколько миллионов" }), "aside")
	for (const text of [
		"это ии или нет",
		"порекомендуете что посмотреть",
		"скинь ссылку",
		"а кто это?",
		"запости в основной",
	])
		assert.equal(s.status({ ...turn, text }), undefined)
	assert.equal(s.status({ ...turn, keep: true }), undefined)
	assert.equal(s.status({ ...turn, topic: "group:3" }), undefined)
	assert.ok(repeatedAside("ага, там пять лет подряд", "там пять лет подряд, ага"))
	assert.equal(repeatedAside("ага, там пять лет подряд", "но есть исключения"), false)
})

it("attaches a follow-up link only to the same person's correction and the same topic", () => {
	let now = 0
	const f = createCorrectionLinks(() => now)
	const url = "https://example.org/music?v=mix-2"
	f.observe("a", "u", 1, "не то", true, false)
	assert.equal(f.observe("b", "u", 2, url, false, true), undefined)
	assert.equal(f.observe("a", "v", 2, url, false, true), undefined)
	assert.deepEqual(f.observe("a", "u", 2, url, false, true), { id: 2, link: url })
	assert.deepEqual(f.observe("a", "u", 3, "вот это он", false, true), { id: 2, link: url })
	assert.equal(f.observe("a", "u", 4, "вот это он", false, true), undefined)
	f.observe("a", "u", 5, "не он", true, false)
	now += 31000
	assert.equal(f.observe("a", "u", 6, url, false, true), undefined)
	f.observe("a", "u", 7, "не то", true, false)
	assert.equal(f.observe("a", "u", 8, "https://t.me/other_feed/100", false, true), undefined)
})

it("recognizes extra detail typed before the previous answer arrived without suppressing a correction or a new request", () => {
	let now = 1000
	const f = createTurnFreshness(() => now)
	const turn = {
		sender: "9",
		topic: "room",
		id: 12,
		at: 800,
		keep: false,
		directed: false,
		incidental: false,
		text: "зато дешевле",
	}
	f.delivered("room", "9", 10, 13)
	assert.equal(f.status(turn), "overlap")
	assert.equal(f.status({ ...turn, text: "у них такое правило если не ошибаюсь" }), "overlap")
	assert.equal(f.status({ ...turn, text: "тут ошибка в расчёте" }), undefined)
	assert.equal(f.status({ ...turn, text: "кажется ты ошиблась" }), undefined)
	assert.equal(f.status({ ...turn, id: 14 }), undefined)
	assert.equal(f.status({ ...turn, topic: "other" }), undefined)
	assert.equal(f.status({ ...turn, sender: "10" }), undefined)
	assert.equal(f.status({ ...turn, directed: true }), undefined)
	assert.equal(f.status({ ...turn, text: "я про другое" }), undefined)
	assert.equal(f.status({ ...turn, text: "можете посоветовать фильм на вечер" }), undefined)
	assert.equal(f.status({ ...turn, keep: true }), undefined)
	assert.equal(f.crowded("room"), false)
	f.delivered("room", "9", 10, 14)
	assert.equal(f.crowded("room"), false)
	f.delivered("room", "9", 15, 17)
	assert.equal(f.crowded("room"), true)
	now += 61000
	assert.equal(f.crowded("room"), false)
})
