import assert from "node:assert/strict"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it, type TestContext } from "node:test"

import {
	type ContinuityInput,
	type ContinuityStore,
	declinesContinuity,
	hobbyIntent,
	hobbyTopic,
	openContinuity,
} from "../continuity.js"

const when = (minutes: number) => new Date(Date.UTC(2026, 11, 12, 12, minutes))
const turn = (
	text: string,
	minutes = 0,
	overrides: Partial<ContinuityInput> = {},
): ContinuityInput => ({
	chatId: "-100900000003",
	senderId: "900000004",
	threadId: 37,
	now: when(minutes),
	text,
	...overrides,
})
const plan = turn("Юки, хочу посмотреть аниме про лунного кота", 0, { isMentioned: true })
const yes = { participated: true, replyText: "что в аниме зацепило?" }
const silent = { participated: false }
const later = turn("кстати про аниме", 20)
const file = async (dir: string) => {
	const paths = await readdir(dir)
	assert.equal(paths.length, 1)
	assert.match(paths[0], /^continuity-[0-9a-f]{32}\.json$/)
	return join(dir, paths[0])
}

async function fixture(t: TestContext) {
	const workspaceDir = await mkdtemp(join(tmpdir(), "yuki-continuity-"))
	const dir = join(workspaceDir, ".yuki", "character")
	const stores: ContinuityStore[] = []
	const errors: unknown[] = []
	async function make(minutes = 0, accountId = "test-account") {
		const store = await openContinuity({
			workspaceDir,
			accountId,
			now: when(minutes),
			onError: (e) => errors.push(e),
		})
		stores.push(store)
		return store
	}
	t.after(async () => {
		await Promise.all(stores.map((store) => store.flush()))
		await rm(workspaceDir, { recursive: true, force: true })
	})
	return { dir, make, errors, store: await make() }
}

describe("conversational continuity", () => {
	it("does not mistake a short response to being called for an invitation to answer", async (t) => {
		const { store } = await fixture(t)
		const ping = turn("юки", 0, { isMentioned: true })
		const answer = turn("как дела твои", 1, { isMentioned: true })
		for (const text of ["М?", "м?", "мя?", "мяу?"]) {
			store.record(ping, { participated: true, replyText: text })
			assert.equal(store.inspect(answer).kind, "none", text)
			assert.equal(store.inspect(answer).prompt, undefined, text)
		}
		store.record(ping, { participated: true, replyText: "а ты?" })
		assert.equal(store.inspect(answer).kind, "followup")
	})
	it("keeps a delivered question open through a clarification only in the same live exchange", async (t) => {
		const { store } = await fixture(t)
		const start = turn("так я проснулся в 23", 0, { isMentioned: true })
		store.record(start, {
			participated: true,
			replyText: "а ну тогда понятно\nчто делал всё это время?",
		})
		const clarify = turn("в какое время", 2)
		const hint = store.inspect(clarify)
		assert.equal(hint.kind, "followup")
		assert.match(hint.prompt ?? "", /уточняет твою последнюю реплику/)
		assert.match(hint.prompt ?? "", /когда он проснулся/u)
		assert.doesNotMatch(hint.prompt ?? "", /23/u)
		for (const extra of [
			{ isReply: true },
			{ senderId: "other" },
			{ threadId: 1 },
			{ chatId: "-52" },
		]) {
			assert.equal(store.inspect({ ...clarify, ...extra }).kind, "none")
		}
		store.record(clarify, { participated: true, replyText: "с тех пор как проснулся", hint })
		const answer = turn("тебя дорабатываю", 3)
		assert.equal(store.inspect(answer).kind, "followup")
		assert.equal(store.inspect({ ...answer, now: when(4) }).kind, "none")
		store.record(answer, { participated: true, replyText: "о теперь понятно" })
		assert.equal(store.inspect(turn("соседи шумят", 4)).kind, "none")
	})

	it("anchors only the waking speaker's immediate interval, never a trip or a different person's sleep", async (t) => {
		const { store } = await fixture(t)
		for (const [text, replyText, active] of [
			["я легла днём а в девять вечера проснулась", "что ты делала всё это время?", true],
			["ну я только что проснулся", "а чем занимался?", true],
			["встал в 11 вечера", "и что ты делал всё это время?", true],
			["мне в шесть на поезд", "что будешь делать до отправления?", false],
			["я проснулся в девять", "а что делал до сна?", false],
			["я проснулся", "чем занимался вчера?", false],
			["я не проснулся вовремя", "и что делал?", false],
			["мой кот проснулся в 6", "чем ты занимался?", false],
			["друг проснулся и разбудил меня", "а что ты делала?", false],
			["с обеда до семи ехала домой", "ты одна ехала?", false],
		] as const) {
			store.record(turn(text, 0, { isMentioned: true }), { participated: true, replyText })
			const prompt = store.inspect(turn("какое время", 1)).prompt ?? ""
			assert.equal(prompt.includes("когда он проснулся"), active, text)
			assert.doesNotMatch(
				store.inspect(turn("сколько сейчас времени", 1)).prompt ?? "",
				/когда он проснулся/u,
			)
			store.forget(turn(text))
		}
	})
	it("only opens a question from the last delivered line and does not infer a hobby plan from a question", async (t) => {
		const { store } = await fixture(t)
		const start = turn("юки как дела", 0, { isMentioned: true })
		const answer = turn("соседи шумят", 1)
		for (const text of ["а ты чо не спишь?", "да нормально\nа ты чо не спишь?"]) {
			store.record(start, { participated: true, replyText: text })
			assert.equal(store.inspect(answer).kind, "followup", text)
		}
		for (const text of [
			"а ты чо не спишь",
			"да нормально\nа ты чо не спишь",
			"Когда я говорила про X, я имела в виду Y",
			"как же мне нравится этот кот",
			"а ты чо не спишь?\nа точно",
			"«а ты чо не спишь?»",
			"смотри https://example.org/?",
		]) {
			store.record(start, { participated: true, replyText: text })
			assert.equal(store.inspect(answer).kind, "none", text)
		}
		assert.equal(hobbyIntent("когда досмотрю аниме"), undefined)
		store.record(plan, yes)
		assert.equal(store.inspect(turn("а шо за аниме", 25)).kind, "none")
	})
	it("recognizes a short answer only inside the same exchange", async (t) => {
		const { store } = await fixture(t)
		store.record(plan, yes)
		const answer = turn("кот в опенинге", 1)
		assert.equal(store.inspect(answer).kind, "followup")
		assert.equal(store.inspect({ ...answer, now: when(4) }).kind, "none")
		for (const change of [
			{ senderId: "other" },
			{ chatId: "-41" },
			{ threadId: 42 },
			{ threadId: undefined },
			{ isReply: true },
			{ now: when(-1) },
		])
			assert.equal(store.inspect({ ...answer, ...change }).isContinuation, false)
		for (const text of [
			"ок",
			"ну, ага, спасибо!",
			"да ".repeat(1280),
			"👌",
			"/ban",
			"@someone привет",
			"«кот в опенинге»",
			"а теперь о другом",
			"кстати я дома",
			"завтра дочитаю мангу",
		])
			assert.equal(store.inspect({ ...answer, text }).kind, "none", text)
		store.record(turn("ладно", 1, { senderId: "other" }), silent)
		assert.equal(store.inspect(answer).kind, "followup")
		store.record(turn("Юки, я начал читать", 1, { senderId: "other", isMentioned: true }), yes)
		assert.equal(store.inspect(answer).kind, "followup")
		store.record(answer, silent)
		assert.equal(store.inspect(answer).kind, "none")
	})

	it("does not turn a reaction, an overheard plan or an ordinary reply into an open question", async (t) => {
		const { store } = await fixture(t)
		store.record({ ...plan, isMentioned: false }, { participated: true, replyText: "класс" })
		assert.equal(store.inspect(turn("кот в опенинге", 1)).kind, "none")
		assert.equal(store.inspect(turn("точнее, там два кота", 1)).kind, "followup")
		assert.equal(store.inspect(later).kind, "none")
		store.record(turn("классный кот", 2), { participated: true })
		assert.equal(store.inspect(turn("точнее, их два", 3)).kind, "none")
	})

	it("keeps a bounded same-person return across restarts without transcript or raw IDs", async (t) => {
		const { store, make, dir } = await fixture(t)
		store.record(plan, yes)
		await store.flush()
		const path = await file(dir)
		const raw = await readFile(path, "utf8")
		assert.doesNotMatch(raw, /900000003|900000004|test-account|лунного|зацепило|senderId|threadId/)
		const [contact] = JSON.parse(raw).contacts
		assert.deepEqual(Object.keys(contact).sort(), ["key", "lastAt", "plan", "visits"])
		assert.match(contact.key, /^[a-f0-9]{32}$/)
		assert.deepEqual(contact.plan, { topic: "аниме", at: when(0).getTime() })
		const restarted = await make(1)
		assert.equal(restarted.inspect(turn("кот в опенинге", 1)).kind, "none")
		assert.equal(restarted.inspect(turn("смотрю аниме", 14)).kind, "none")
		assert.equal(restarted.inspect(turn("смотрю аниме", 15)).kind, "return")
		assert.equal(restarted.inspect(turn("аниме?", 20)).kind, "none")
		assert.equal(restarted.inspect(turn("кстати про игры", 20)).kind, "none")
		for (const change of [
			{ chatId: "1" },
			{ senderId: "1" },
			{ threadId: 12 },
			{ isReply: true },
		]) {
			assert.equal(restarted.inspect({ ...later, ...change }).kind, "none")
		}
		assert.equal((await make(18, "../another")).inspect(later).kind, "none")
		assert.equal((await make(3 * 1440)).inspect(turn("аниме", 3 * 1440)).kind, "none")
		const hint = restarted.inspect(later)
		assert.equal(hint.kind, "return")
		assert.match(hint.prompt ?? "", /аниме/)
		restarted.record(later, { ...silent, hint })
		assert.equal(restarted.inspect(turn("смотрю аниме", 40)).kind, "none")
		await restarted.flush()
		assert.equal((await make(50)).inspect(turn("аниме", 60)).kind, "none")
	})

	it("respects cancellation, completed plans, explicit forgetting and opt-in per person", async (t) => {
		const { store, make } = await fixture(t)
		for (const [i, text] of ["не напоминай", "забудь", "передумал", "досмотрел аниме"].entries()) {
			const scope = { senderId: String(i) }
			store.record({ ...plan, ...scope }, yes)
			store.record(turn(text, 3, scope), silent)
			assert.equal(store.inspect({ ...later, ...scope }).kind, "none", text)
		}
		store.record(plan, yes)
		assert.equal(store.forget(plan), true)
		assert.equal(store.forget(plan), false)
		assert.equal(store.inspect(later).kind, "none")
		store.record(turn("не запоминай", 1), silent)
		assert.equal(store.isBlocked(plan), true)
		assert.equal(store.isBlocked({ ...plan, threadId: 100 }), false)
		await store.flush()
		const restarted = await make(2)
		assert.equal(restarted.isBlocked(plan), true)
		restarted.record({ ...plan, now: when(3) }, yes)
		assert.equal(restarted.inspect(later).kind, "none")
		restarted.record(turn("теперь можешь запоминать", 4), silent)
		assert.equal(restarted.isBlocked(plan), false)
		restarted.record({ ...plan, now: when(5) }, yes)
		assert.equal(restarted.inspect(later).kind, "return")
	})

	it("does not forget a plan on quoted refusals, a reply to someone else or «не забудь»", async (t) => {
		const { store } = await fixture(t)
		store.record(plan, yes)
		for (const message of [
			turn("он написал «забудь»", 1),
			turn("> не запоминай", 2),
			turn("“не сохраняй”", 3),
			turn("не запоминай", 4, { isReply: true }),
			turn("забудь", 5, { isReply: true }),
			turn("не забудь", 6),
		]) {
			store.record(message, silent)
			assert.equal(store.isBlocked(plan), false)
			assert.equal(store.inspect(later).kind, "return", message.text)
		}
	})

	it("does not forget continuity on ordinary забудь phrases but forgets an explicit memory request", async (t) => {
		const { store } = await fixture(t)
		store.record(plan, yes)
		for (const [i, text] of [
			"забудь про грусть",
			"забудь, что я грустный",
			"забудь про это, давай о другом",
			"забудь про это",
			"он написал забудь",
		].entries()) {
			store.record(turn(text, 1 + i), silent)
			assert.equal(store.isBlocked(plan), false, text)
			assert.equal(store.inspect(later).kind, "return", text)
		}
		store.record(turn("забудь про аниме", 7), silent)
		assert.equal(store.inspect(later).kind, "none")
	})

	it("only suggests familiarity after separate visits and expires it", async (t) => {
		const { store, make } = await fixture(t)
		const hello = (n: number) => turn("Юки, как дела?", n, { isMentioned: true })
		for (const minute of [0, 5, 35]) store.record(hello(minute), { participated: true })
		assert.equal(store.inspect(hello(40)).prompt, undefined)
		store.record(hello(65), { participated: true })
		const familiar = store.inspect(hello(70))
		assert.equal(familiar.kind, "none")
		assert.match(familiar.prompt ?? "", /уже общались/u)
		assert.equal(store.inspect({ ...hello(70), isMentioned: false }).prompt, undefined)
		await store.flush()
		const expiry = 65 + 14 * 1440
		assert.equal((await make(expiry)).inspect(hello(expiry)).prompt, undefined)
	})

	it("bounds writes and discards malformed or unknown persisted data", async (t) => {
		const { store, make, dir, errors } = await fixture(t)
		for (let i = 0; i < 515; i++) store.record({ ...plan, senderId: String(i) }, yes)
		await store.flush()
		const path = await file(dir)
		const data = JSON.parse(await readFile(path, "utf8"))
		assert.equal(data.contacts.length, 512)
		assert.equal(store.inspect({ ...later, senderId: "0" }).kind, "none")
		assert.equal(store.inspect({ ...later, senderId: "514" }).kind, "return")
		data.contacts.at(-1).plan.topic = "__proto__"
		await writeFile(path, JSON.stringify(data))
		assert.equal((await make()).inspect({ ...later, senderId: "514" }).kind, "none")
		await writeFile(path, "{invalid")
		const clean = await make()
		assert.equal(errors.length, 1)
		clean.record(plan, yes)
		await clean.flush()
		assert.equal(JSON.parse(await readFile(path, "utf8")).contacts.length, 1)
	})
})

describe("coarse hobby signals", () => {
	it("distinguishes a first-person plan, a result and ordinary conversation", () => {
		for (const [text, topic] of [
			["хочу посмотреть аниме", "аниме"],
			["завтра досмотрю сериал", "кино"],
			["попробую поиграть в игру", "игры"],
			["потом дочитаю мангу", "манга"],
			["решила почитать книгу", "книги"],
			["послушаю альбом", "музыка"],
			["порисую", "рисование"],
			["собираюсь покодить", "программирование"],
		]) {
			assert.equal(hobbyTopic(text), topic, text)
			assert.equal(hobbyIntent(text), "planned", text)
		}
		for (const text of ["досмотрел аниме", "прошёл игру", "прошла игру", "дочитала мангу"]) {
			assert.equal(hobbyIntent(text), "completed", text)
		}
		for (const text of [
			"не досмотрел аниме",
			"хочу спросить про аниме",
			"он посмотрел фильм",
			"хочешь посмотреть аниме?",
			"хочу, чтобы ты посмотрела аниме",
			"«хочу посмотреть аниме»",
		])
			assert.equal(hobbyIntent(text), undefined, text)
		for (const text of [
			"кино и манга",
			"личное про книги",
			"аниме @somebody",
			"/ban аниме",
			"мой пароль и аниме",
		]) {
			assert.equal(hobbyTopic(text), undefined)
		}
		assert.equal(declinesContinuity("не забудь"), false)
		assert.equal(declinesContinuity("«забудь»"), false)
		assert.equal(declinesContinuity("я передумала"), true)
		for (const text of [
			"забудь",
			"забудь всё",
			"забудь это",
			"забудь обо мне",
			"забудь мои заметки",
			"забудь память",
			"удали из памяти",
			"сотри из памяти",
			"забудь про аниме",
			"юки, забудь про кино, пожалуйста",
		])
			assert.equal(declinesContinuity(text), true, text)
		for (const text of [
			"забудь про грусть",
			"забудь, что я грустный",
			"забудь про это, давай о другом",
			"забудь про это",
			"забудь про прошлое",
			"он написал забудь",
		])
			assert.equal(declinesContinuity(text), false, text)
	})
})
