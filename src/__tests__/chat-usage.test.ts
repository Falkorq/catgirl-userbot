import assert from "node:assert/strict"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { it, type TestContext } from "node:test"
import { zstdCompressSync } from "node:zlib"
import { chatUsageHint, chatUsageReply } from "../chat-usage.js"

const text = "Юки сколько токенов уходит на одно твое сообщение в среднем"
const group = { sessionKey: "agent:userbot:telegram-userbot:group:-42", chatId: "-42" }
const dm = { sessionKey: "agent:userbot:telegram-userbot:direct:7", chatId: "7" }
function user(sessionKey = group.sessionKey) {
	return {
		role: "user",
		content: "не выводить текст запроса",
		__openclaw: { transport: { channel: "telegram-userbot" }, requesterOrigin: { sessionKey } },
	}
}
const usage = { input: 80, cacheRead: 20, cacheWrite: 0, output: 15, reasoningTokens: 5 }
function answer(counts: unknown = usage, content = "секретный текст", stopReason = "stop") {
	return {
		role: "assistant",
		stopReason,
		content: [{ type: "text", text: content }],
		usage: counts,
	}
}
async function fixture(t: TestContext) {
	const home = await mkdtemp(join(tmpdir(), "yuki-usage-"))
	const path = join(home, "agents", "userbot", "agent")
	await mkdir(path, { recursive: true })
	const workspaceDir = join(home, "workspace-userbot")
	const db = new DatabaseSync(join(path, "openclaw-agent.sqlite"))
	t.after(async () => {
		db.close()
		await rm(home, { recursive: true, force: true })
	})
	db.exec(`
		CREATE TABLE session_nodes(session_key TEXT PRIMARY KEY,current_session_id TEXT,archived_at INTEGER);
		CREATE TABLE session_windows(session_key TEXT,session_id TEXT,channel TEXT,account_id TEXT,parent_session_key TEXT,spawned_by TEXT);
		CREATE TABLE transcript_events(session_id TEXT,seq INTEGER,created_at INTEGER,message_role TEXT,event_json TEXT,event_zstd BLOB);
		CREATE TABLE session_transcript_active_events(session_id TEXT,active_position INTEGER,event_seq INTEGER);
	`)
	for (const [key, id] of [
		[group.sessionKey, "g"],
		[dm.sessionKey, "p"],
	]) {
		db.prepare("INSERT INTO session_nodes VALUES(?,?,NULL)").run(key, id)
		db.prepare(
			"INSERT INTO session_windows VALUES(?,?,'telegram-userbot','default',NULL,NULL)",
		).run(key, id)
	}
	let seq = 0
	function add(m: { role: string }, session = "g", ageMs = 60_000, active = true) {
		seq++
		const raw = JSON.stringify({ type: "message", message: m })
		db.prepare("INSERT INTO transcript_events VALUES(?,?,?,?,?,?)").run(
			session,
			seq,
			Date.now() - ageMs,
			m.role,
			seq % 2 === 0 ? raw : null,
			seq % 2 === 0 ? null : zstdCompressSync(Buffer.from(raw)),
		)
		if (active)
			db.prepare("INSERT INTO session_transcript_active_events VALUES(?,?,?)").run(
				session,
				seq,
				seq,
			)
	}
	return {
		add,
		db,
		workspaceDir,
		hint: (target = group) => chatUsageHint({ workspaceDir, text, ...target }),
		reply: (question: string, target = group) =>
			chatUsageReply({ workspaceDir, text: question, ...target }),
	}
}

it("only reads for direct questions about Yuki's own per-answer usage on exact routes", async () => {
	const params = {
		...group,
		text,
		get workspaceDir(): string {
			throw new Error("unexpected read")
		},
	}
	for (const question of [
		"Юки сколько токенов у тебя осталось?",
		"Юки сколько токенов у тебя в среднем в контексте?",
		"сколько токенов ты тратишь в среднем за день?",
		"токены стали дороже",
		"на ответ юки потрачено 15 токенов",
		"сколько токенов в среднем на мой ответ?",
		"Юки, сколько токенов в среднем тратит другой бот?",
		"Юки сколько токенов в среднем стоит ответ?",
		"> Юки сколько токенов уходит на ответ?",
		"вот пересылка\nЮки сколько токенов на ответ?",
	]) {
		assert.equal(
			await chatUsageHint({
				...group,
				text: question,
				get workspaceDir() {
					return params.workspaceDir
				},
			}),
			undefined,
		)
	}
	for (const sessionKey of [dm.sessionKey, "agent:userbot:main", `${group.sessionKey}:thread:7`]) {
		assert.equal(
			await chatUsageHint({
				...group,
				text,
				sessionKey,
				get workspaceDir() {
					return params.workspaceDir
				},
			}),
			undefined,
		)
	}
	for (const question of [
		text,
		"сколько токенов ты тратишь на ответ?",
		"юки какой у тебя средний расход токенов?",
	]) {
		const hint = await chatUsageHint({
			...group,
			text: question,
			workspaceDir: join(tmpdir(), "missing-yuki", "workspace-userbot"),
		})
		assert.match(hint ?? "", /мало полных замеров/u)
	}
})

it("sums tool calls into their own answer and excludes silence, interruption and unfinished turns", async (t) => {
	const { add, hint } = await fixture(t)
	add(user())
	add(answer())
	add(user())
	add(answer({ ...usage, input: 20, cacheRead: 80 }, "", "toolUse"))
	add({ role: "toolResult" })
	add(
		answer({
			...usage,
			input: 0,
			cacheRead: 0,
			output: 10,
			reasoningTokens: 2,
			contextUsage: { state: "available", promptTokens: 200 },
		}),
	)
	for (const m of [
		answer(usage, "NO_REPLY"),
		answer(usage, "<silence>"),
		answer(usage, "", "aborted"),
		answer(null),
		answer(usage, ""),
	]) {
		add(user())
		add(m)
	}
	add(user())
	add(answer(null, "", "toolUse"))
	add(answer())
	add(user())
	add(answer(usage, "", "toolUse"))
	add(user())
	const result = (await hint()) ?? ""
	assert.match(result, /выборке 2\./u)
	assert.match(result, /вход 200 токенов \(из кэша 50\), выход 20 \(из них на рассуждения 6\)/u)
	assert.doesNotMatch(result, /секретный|запроса|telegram-userbot|42|NO_REPLY/u)
})

it("isolates the current branch, requester, day and peer, omitting absent values but keeping measured zero", async (t) => {
	const { add, hint } = await fixture(t)
	for (let i = 0; i < 2; i++) {
		add(user(dm.sessionKey), "p")
		add(answer({ ...usage, input: 9999 }), "p")
		add(user(), "g", 86_420_000)
		add(answer(), "g", 86_410_000)
		add(user(), "g", 0, false)
		add(answer(), "g", 0, false)
		add(user(dm.sessionKey))
		add(answer())
		add(user())
		add(answer({ totalTokens: 65, output: 5, cacheRead: 0, reasoningTokens: 0 }))
	}
	assert.match((await hint(dm)) ?? "", /вход 10019 токенов/u)
	assert.match(
		(await hint()) ?? "",
		/выборке 2\..*вход 60 токенов \(из кэша 0\), выход 5 \(из них на рассуждения 0\)/u,
	)
	add(user())
	add(answer({ totalTokens: 65, output: 5 }))
	add(user())
	add(answer({ ...usage, usageReport: { state: "unavailable" } }))
	add(user())
	add(answer({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 }))
	assert.match((await hint()) ?? "", /выборке 3\..*из кэша нет данных.*рассуждения нет данных/u)
})

it("uses the latest twenty complete measurements and never estimates from a broken or tiny sample", async (t) => {
	const { db, add, hint } = await fixture(t)
	add(user())
	add(answer({ ...usage, input: 5000 }))
	assert.match((await hint()) ?? "", /контекста не показывает среднее/u)
	for (let i = 0; i < 20; i++) {
		add(user())
		add(answer())
	}
	add(user())
	add(answer())
	db.exec("UPDATE transcript_events SET event_json='{' WHERE seq=44")
	assert.match((await hint()) ?? "", /выборке 20\..*вход 100 токенов/u)
	db.exec("UPDATE session_windows SET account_id='unrelated'")
	assert.match((await hint()) ?? "", /мало полных замеров/u)
	db.exec("DROP TABLE transcript_events")
	assert.match((await hint()) ?? "", /мало полных замеров/u)
})

const twoDays = "Юки, сколько ушло токенов за эти два дня?"
const hour = 3_600_000

it("only intercepts explicit questions about this chat's spend for one supported period", async () => {
	const workspaceDir = join(tmpdir(), "missing-yuki", "workspace-userbot")
	for (const question of [
		twoDays,
		"юки какой расход токенов за 2 дня",
		"сколько за сегодня потратила токенов?",
		"вчера сколько токенов ушло?",
		"сколько ты съела токенов за сегодня и вчера",
		"ты сколько токенов потратила за последние 24 часа",
		"юки, сколько токенов в этом чате за 48ч",
	]) {
		assert.match(
			(await chatUsageReply({ ...group, text: question, workspaceDir })) ?? "",
			/в этом чате .*нет точных данных/u,
		)
	}
	for (const question of [
		text,
		"Юки сколько токенов уходит на ответ за сегодня",
		"Юки, сколько токенов осталось за эти два дня?",
		"Юки, сколько токенов тратит другой бот сегодня",
		"сколько токенов я использовал вчера?",
		"юки сколько токенов ты потратила за 48 часов во всех чатах?",
		"сколько токенов ушло за сегодня и за неделю",
		"сколько токенов за 124 часа",
		"сколько токенов ушло сегодня или вчера",
		"сколько токенов и денег ушло за 24 часа",
		"стоимость токенов за сегодня",
		"вот пересылка\nЮки сколько ушло токенов сегодня?",
		"«Юки, сколько ушло токенов вчера?»",
		"> Юки сколько токенов за сегодня",
	]) {
		assert.equal(await chatUsageReply({ ...group, text: question, workspaceDir }), undefined)
	}
	for (const target of [
		{ ...group, sessionKey: dm.sessionKey },
		{ ...group, sessionKey: "agent:userbot:main" },
		{ ...group, sessionKey: "agent:userbot:telegram:group:-42" },
		{ ...group, sessionKey: "agent:userbot:telegram-userbot:group:-42:thread:7" },
		{ chatId: "07", sessionKey: "agent:userbot:telegram-userbot:direct:07" },
		{ chatId: "0", sessionKey: "agent:userbot:telegram-userbot:direct:0" },
	]) {
		assert.equal(await chatUsageReply({ ...target, text: twoDays, workspaceDir }), undefined)
	}
})

it("distinguishes Moscow midnight from rolling 24/48h and counts calls crossing midnight", async (t) => {
	t.mock.method(Date, "now", () => Date.parse("2026-12-16T01:00:00+03:00"))
	const { add, reply } = await fixture(t)
	function call(tokens: number, age: number) {
		add(user(), "g", age + 100)
		add(answer({ totalTokens: tokens }), "g", age)
	}
	call(100_000, 48 * hour + 1)
	call(10_000, 48 * hour)
	call(1_000, 25 * hour)
	call(100, 24 * hour)
	call(10, hour + 1)
	call(1, hour)
	call(1, 0)
	call(1_000_000, -500)
	assert.match(
		(await reply("Юки сколько токенов ушло сегодня?")) ?? "",
		/сегодня по Москве.* 2 токена$/u,
	)
	assert.match(
		(await reply("а вчера сколько токенов ушло?")) ?? "",
		/вчера по Москве.* 1 110 токенов$/u,
	)
	assert.match((await reply(twoDays)) ?? "", /вчера и сегодня по Москве.* 1 112 токенов$/u)
	assert.match(
		(await reply("сколько токенов ушло за последние 24 часа")) ?? "",
		/за последние 24 часа.* 112 токенов$/u,
	)
	assert.match(
		(await reply("скок токенов за 48ч")) ?? "",
		/за последние 48 часов.* 11 112 токенов$/u,
	)
	assert.equal(await reply("сколько токенов за сутки"), await reply("сколько токенов за 24 часа"))
	assert.equal(
		await reply("сколько токенов за двое суток"),
		await reply("сколько токенов за 48 часов"),
	)
})

it("counts tool use, silent and aborted calls, without adding cache or reasoning twice", async (t) => {
	const { add, reply } = await fixture(t)
	add(user())
	add(answer({ ...usage, totalTokens: 11_101 }, "", "toolUse"))
	add({ role: "toolResult" })
	add(answer(usage, "NO_REPLY"))
	add(user())
	add(answer({ totalTokens: 5 }, "", "aborted"))
	const result = (await reply(twoDays)) ?? ""
	assert.match(result, /в этом чате.*11 221 токен$/u)
	assert.doesNotMatch(result, /секретный|запроса|telegram|NO_REPLY|роль|кэш|example|session/iu)
})

it("isolates direct chats, active branches, requester metadata and the root window", async (t) => {
	const { add, db, reply } = await fixture(t)
	add(user(dm.sessionKey), "p")
	add(answer({ totalTokens: 9999 }), "p")
	add(user(), "g", 60_000, false)
	add(answer({ totalTokens: 9999 }), "g", 60_000, false)
	add(user(dm.sessionKey))
	add(answer({ totalTokens: 8888 }))
	for (const o of [
		{ accountId: "other" },
		{ messageProvider: "telegram" },
		{ groupId: "-999" },
		{ chatType: "direct" },
	]) {
		const u = user()
		Object.assign(u.__openclaw.requesterOrigin, o)
		add(u)
		add(answer({ totalTokens: 7777 }))
	}
	add(user())
	add(answer())
	assert.match((await reply(twoDays)) ?? "", /115 токенов/u)
	assert.match((await reply(twoDays, dm)) ?? "", /9 999 токенов/u)
	for (const statement of [
		"UPDATE session_windows SET account_id='other'",
		"UPDATE session_windows SET parent_session_key='parent'",
		"UPDATE session_windows SET spawned_by='parent'",
		"UPDATE session_windows SET channel='telegram'",
		"UPDATE session_nodes SET archived_at=1",
		"UPDATE session_nodes SET current_session_id='p' WHERE current_session_id='g'",
		"DROP TABLE transcript_events",
	]) {
		db.exec("BEGIN")
		db.exec(statement)
		db.exec("COMMIT")
		assert.match((await reply(twoDays)) ?? "", /нет точных данных/u)
		if (statement.startsWith("DROP")) break
		db.exec(
			"UPDATE session_windows SET account_id='default',parent_session_key=NULL,spawned_by=NULL,channel='telegram-userbot'",
		)
		db.prepare(
			"UPDATE session_nodes SET archived_at=NULL,current_session_id='g' WHERE session_key=?",
		).run(group.sessionKey)
	}
})

it("doesn't invent zeroes or full totals for absent, corrupt or unmeasured data", async (t) => {
	const { add, db, reply } = await fixture(t)
	assert.match((await reply(twoDays)) ?? "", /нет точных данных/u)
	add(user())
	add(answer(null))
	add(answer({ totalTokens: 0 }))
	add(answer({ totalTokens: 1000, usageReport: { state: "unavailable" } }))
	add(answer({ totalTokens: 5, output: 6 }))
	add(answer())
	db.exec("UPDATE transcript_events SET event_json='{' WHERE seq=6")
	assert.match((await reply(twoDays)) ?? "", /нет точных данных/u)
	add(user())
	add(answer(usage))
	assert.match((await reply(twoDays)) ?? "", /как минимум 115 токенов, часть данных недоступна/u)
})

it("labels capped scans as partial and avoids reading oversized event payloads", async (t) => {
	const { add, db, reply } = await fixture(t)
	add(user())
	add(answer(usage, "a".repeat(300_000)))
	add(user())
	add(answer(usage))
	assert.match((await reply(twoDays)) ?? "", /как минимум 115 токенов/u)
	db.exec(
		"UPDATE transcript_events SET event_json=(SELECT event_json FROM transcript_events WHERE seq=4) WHERE seq=2",
	)
	db.exec("BEGIN")
	for (let i = 0; i < 2100; i++) {
		add(user())
		add(answer())
	}
	db.exec("COMMIT")
	assert.match((await reply(twoDays)) ?? "", /как минимум .*часть данных недоступна/u)
})
