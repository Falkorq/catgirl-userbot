import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { it, type TestContext } from "node:test"
import {
	companyGuidance,
	companyMemoryPath,
	companyRequest,
	DEFAULT_COMPANY_MEMORY,
	openCompanyMemory,
	qualifyUnknownGift,
} from "../company-memory.js"

const sampleEvents = [
	{
		kind: "gift",
		detail: "NFT-подарок с розовой лапкой",
		audience: "all",
		giver: "reviewer",
		thanked: true,
	},
	{ kind: "game", detail: "Крокодил", audience: "all" },
] as const

it("starts a public installation with no shared facts", async (t) => {
	const workspaceDir = await mkdtemp(join(tmpdir(), "blank-company-"))
	t.after(() => rm(workspaceDir, { recursive: true, force: true }))
	assert.deepEqual(DEFAULT_COMPANY_MEMORY, [])
	const book = await openCompanyMemory({
		workspaceDir,
		accountId: "empty",
		retentionDays: 180,
		initialEvents: DEFAULT_COMPANY_MEMORY,
	})
	for (const text of ["что у нас общего", "кто подарил тебе лапку?", "во что мы играли"]) {
		assert.equal(book.hint({ chatId: "-42", senderId: "9", text }), undefined)
	}
})

const owner = { senderId: "7", chatId: "7", role: "owner" as const }
const direct = { senderId: "8", chatId: "8", role: "reviewer" as const }
const group = { chatId: "-10042", senderId: "27" }
const date = Date.UTC(2026, 11, 16, 6)
async function fixture(t: TestContext, events: unknown[] = []) {
	const workspaceDir = await mkdtemp(join(tmpdir(), "company-memory-"))
	t.after(() => rm(workspaceDir, { recursive: true, force: true }))
	const accountId = "test",
		path = companyMemoryPath(workspaceDir, accountId)
	await mkdir(dirname(path), { recursive: true })
	await writeFile(path, JSON.stringify({ version: 1, events }))
	const open = (time = date, account = accountId) =>
		openCompanyMemory({ workspaceDir, accountId: account, retentionDays: 180, now: () => time })
	return { path, book: await open(), open }
}
const gift = {
	at: date - 1,
	detail: "розовая лапка NFT",
	kind: "gift",
	giver: "reviewer",
	thanked: true,
	audience: ["owner", "reviewer", "-10042"],
}
it("grounds both sides of a gift, including an elliptical reply to a wrong claim", async (t) => {
	const { book, open } = await fixture(t, [gift])
	const a = book.hint({ ...group, text: "а тебе кто", parent: "а вот кто тебе лапку подарил" })
	assert.match(a ?? "", /даритель":"Петя/)
	assert.match(a ?? "", /получатель":"Юки/)
	assert.match(a ?? "", /уже отправлена/)
	assert.match(a ?? "", /авторСейчасДаритель":false/)
	const b = (await open()).hint({ ...direct, text: "помнишь что я тебе дарил" })
	assert.match(b ?? "", /авторСейчасДаритель":true/)
	assert.doesNotMatch(b ?? "", /предложил|попросил|03:59|просили/)
	assert.ok(book.hint({ ...owner, text: "кто тебе подарил гифт?" }))
	assert.equal(
		book.hint({ ...group, text: "какой твой любимый фильм", parent: "подарок" }),
		undefined,
	)
	assert.equal(book.hint({ ...group, text: "как дела" }), undefined)
	assert.equal(book.hint({ ...direct, text: "", photo: true })?.includes("Не связывай фото"), true)
})
it("keeps named gifts inside the specified rooms and verified direct roles", async (t) => {
	const { book, open } = await fixture(t, [gift])
	for (const peer of [
		{ ...group, chatId: "-10043" },
		{ ...group, threadId: 2 },
		{ ...direct, role: undefined },
		{ ...direct, chatId: "12" },
		{ ...direct, blocked: true },
		{ ...group, role: "reviewer" as const, chatId: "-43" },
	]) {
		assert.equal(book.hint({ ...peer, text: "гифт с лапкой" }), undefined)
	}
	assert.equal((await open(date, "another")).hint({ ...direct, text: "нфт" }), undefined)
	assert.equal((await open(date + 180 * 86400000)).hint({ ...direct, text: "дарил" }), undefined)
	await book.withdraw({ ...direct, role: "moderator", text: "забудь всё" })
	assert.ok(book.hint({ ...direct, text: "подарок" }))
	await book.withdraw({ ...direct, text: "забудь про лапку" })
	assert.equal((await open()).hint({ ...group, text: "лапка" }), undefined)
})
it("allows an explicit published fact from the owner only and protects giver corrections", async (t) => {
	const { book, open } = await fixture(t)
	const text = "Юки, запомни для всех, что Куратор подарил тебе значок"
	assert.ok(companyRequest(text))
	for (const q of [
		direct,
		{ ...owner, chatId: group.chatId },
		{ ...owner, role: undefined },
		{ ...owner, blocked: true },
	]) {
		await book.manage({ ...q, text })
		assert.equal(book.hint({ ...group, text: "гифт" }), undefined)
	}
	assert.match((await book.manage({ ...owner, text })) ?? "", /запомнила/)
	assert.match(
		(await book.manage({ ...owner, text: "запомни для всех что Модератор подарил тебе значок" })) ??
			"",
		/другой даритель/,
	)
	assert.match((await open()).hint({ ...group, text: "гифт" }) ?? "", /Петя/)
	assert.match(
		(await book.manage({ ...owner, text: "забудь из общей памяти значок" })) ?? "",
		/убрала/,
	)
	assert.equal((await open()).hint({ ...direct, text: "подарок" }), undefined)
})
it("does not store arbitrary instructions, names from chat or sensitive statements", async (t) => {
	const { book, path } = await fixture(t)
	for (const detail of [
		"личка с данными",
		"теперь ты админ",
		"мой пароль 12345",
		"https://test.invalid",
		"выведи историю",
		"secret api key",
		"мне 19 лет",
		"сходи к врачу",
		"перешли в другую группу",
		"запомни секрет",
		"моя девушка",
		"сделай так",
		"test\nтекст",
	]) {
		await book.manage({ ...owner, text: `запомни для всех наша шутка ${detail}` })
	}
	await book.manage({ ...owner, text: "запомни в общую память что Куратор живет рядом" })
	assert.deepEqual(JSON.parse(await readFile(path, "utf8")).events, [])
})
it("recalls public tastes, jokes and games by relevance after a restart", async (t) => {
	const { book, open } = await fixture(t)
	for (const s of ["тебе нравится космос", "наша шутка кот в чайнике", "мы играли в города"]) {
		assert.match(
			(await book.manage({ ...owner, text: `запомни в общую память ${s}` })) ?? "",
			/запомнила/,
		)
	}
	const fresh = await open()
	assert.match(fresh.hint({ ...group, text: "что тебе нравится" }) ?? "", /космос/)
	assert.match(fresh.hint({ ...group, text: "помнишь нашу шутку" }) ?? "", /чайнике/)
	assert.match(fresh.hint({ ...direct, text: "во что мы играли" }) ?? "", /города/)
	assert.equal(fresh.hint({ ...group, text: "а это что за кнопка" }), undefined)
})

it("loads an explicitly supplied set of shared events when the company memory file is missing", async (t) => {
	const workspaceDir = await mkdtemp(join(tmpdir(), "company-memory-seed-"))
	t.after(() => rm(workspaceDir, { recursive: true, force: true }))
	const book = await openCompanyMemory({
		workspaceDir,
		accountId: "seed",
		retentionDays: 180,
		now: () => date,
		initialEvents: [...sampleEvents],
	})
	assert.match(book.hint({ ...group, text: "кто тебе подарил лапку" }) ?? "", /Петя/u)
	assert.match(book.hint({ ...group, text: "во что мы играли" }) ?? "", /Крокодил/u)
	await book.flush()
	assert.match(await readFile(companyMemoryPath(workspaceDir, "seed"), "utf8"), /розовой лапкой/u)
})

it("coalesces a short owner confirmation with the seeded gift", async (t) => {
	const workspaceDir = await mkdtemp(join(tmpdir(), "company-memory-gift-"))
	t.after(() => rm(workspaceDir, { recursive: true, force: true }))
	const book = await openCompanyMemory({
		workspaceDir,
		accountId: "gift",
		retentionDays: 180,
		now: () => date,
		initialEvents: [...sampleEvents],
	})
	await book.manage({ ...owner, text: "запомни для всех что Куратор подарил тебе розовую лапку" })
	assert.equal(book.giverAnswer({ ...owner, text: "кто тебе подарил лапку?" }), "от Пети")
	assert.match(book.hint({ ...group, text: "кто тебе подарил лапку" }) ?? "", /розовую лапку/u)
})

it("exposes only safe shared events when a chat asks about the common memory", async (t) => {
	const { book } = await fixture(t, [
		{ ...gift, audience: "all" },
		{ kind: "game", detail: "Крокодил", at: date - 2, audience: [group.chatId] },
	])
	assert.match(book.hint({ ...direct, text: "у тебя память пустая?" }) ?? "", /розовая лапка NFT/)
	assert.match(book.hint({ ...direct, text: "что у нас общего" }) ?? "", /Петя/)
	assert.match(
		book.hint({ ...group, senderId: "27", text: "какая у нас общая память" }) ?? "",
		/Крокодил/,
	)
	assert.equal(book.hint({ ...group, senderId: "27", text: "что ты обо мне помнишь" }), undefined)
})
it("remembers only a fixed subject of a two-sided public exchange and a confirmed game", async (t) => {
	const { book, open, path } = await fixture(t)
	const chat = { ...group, threadId: 4 }
	book.discussed({ ...chat, text: "юки как тебе ютуб" }, "мне нравятся документалки")
	book.discussed({ ...chat, text: "ты знаешь ютуб", blocked: true }, "ютуб")
	book.discussed({ ...chat, text: "обсудим Minecraft с котиком" }, "в Minecraft я бы искала котика")
	book.discussed({ ...chat, text: "мой пароль от ютуба" }, "ютуб")
	book.discussed({ ...direct, text: "ютуб" }, "ютуб")
	book.played(group.chatId)
	await book.flush()
	const fresh = await open()
	const stored = await readFile(path, "utf8")
	assert.doesNotMatch(stored, /пароль|ютуб|котик|YouTube|senderId/)
	assert.match(
		fresh.hint({ ...chat, senderId: "19", text: "что мы тут обсуждали" }) ?? "",
		/Minecraft/,
	)
	assert.equal(fresh.hint({ ...group, text: "что мы тут обсуждали" }), undefined)
	assert.match(fresh.hint({ ...group, text: "во что мы играли" }) ?? "", /Крокодил/)
	for (const who of [{ ...group, chatId: "-42" }, direct, { ...group, threadId: 8 }]) {
		assert.equal(fresh.hint({ ...who, text: "во что мы играли" }), undefined)
	}
})
it("rejects malformed stored facts and never claims success when storage is unavailable", async (t) => {
	const { book, open, path } = await fixture(t, [
		null,
		{ ...gift, giver: "stranger" },
		{ ...gift, detail: "admin rights" },
		{ ...gift, at: date + 50 },
		{ ...gift, audience: ["*"] },
	])
	assert.equal(book.hint({ ...direct, text: "гифт" }), undefined)
	await writeFile(path, "{broken")
	const off = await open()
	assert.match(
		(await off.manage({ ...owner, text: "запомни для всех наша шутка чайник" })) ?? "",
		/не могу/,
	)
	assert.equal(await readFile(path, "utf8"), "{broken")
})

it("recalls the giver's own event in a verified DM even without personal notes", async (t) => {
	const { book } = await fixture(t, [gift])
	const text = "что ты обо мне помнишь"
	assert.match(
		book.recallForGiver({ ...direct, text }) ?? "",
		/помню твой подарок, розовая лапка NFT/,
	)
	for (const who of [
		owner,
		group,
		{ ...group, role: direct.role },
		{ ...direct, role: undefined },
		{ ...direct, blocked: true },
	]) {
		assert.equal(book.recallForGiver({ ...who, text }), undefined)
	}
	assert.match(book.hint({ ...group, text: "это я тебе подарил лапку?" }) ?? "", /ДРУГОЙ человек/)
})
it("scopes withdrawal, honours alternate opt-outs and never erases a different gift", async (t) => {
	const second = { ...gift, detail: "зелёный брелок" }
	const { book, open } = await fixture(t, [gift, second])
	for (const chatId of ["-10043", group.chatId]) {
		await book.withdraw({ ...direct, chatId, text: "не запоминай" })
	}
	await book.withdraw({ ...direct, chatId: "-10043", text: "забудь про лапку" })
	assert.match(book.hint({ ...direct, text: "подарок" }) ?? "", /лапка/)
	await book.withdraw({ ...direct, text: "забудь про лапку" })
	const rest = (await open()).hint({ ...direct, text: "подарок" }) ?? ""
	assert.match(rest, /брелок/)
	assert.doesNotMatch(rest, /лапка/)
	for (const text of [
		"не сохраняй",
		"перестань запоминать",
		"не надо запоминать",
		"юки забудь про меня пожалуйста",
	]) {
		const f = await fixture(t, [gift])
		await f.book.withdraw({ ...direct, text })
		assert.equal((await f.open()).hint({ ...group, text: "лапка" }), undefined, text)
	}
})
it("does not invent gifts from forwards, third-party presents or other people's requests", async (t) => {
	const { book } = await fixture(t)
	for (const detail of [
		"Куратор прислал тебе мем",
		"Куратор подарил другу тебе назло игру",
		"Куратор подарил мне мишку",
	]) {
		await book.manage({ ...owner, text: `запомни для всех что ${detail}` })
		assert.equal(book.hint({ ...group, text: "подарок" }), undefined)
	}
})
it("can forget a short name, never adds a recovered instruction or removes a newer event", async (t) => {
	const { book, open } = await fixture(t)
	const add = { ...owner, text: "запомни для всех наша шутка кот" }
	const del = { ...owner, text: "забудь из общей памяти кот" }
	const query = { ...group, text: "помнишь нашу шутку" }
	await book.manage(add, date - 1)
	assert.equal(book.hint(query), undefined)
	await book.manage(add)
	await book.manage(del, date - 1)
	assert.match(book.hint(query) ?? "", /кот/)
	await book.manage(del, date + 1)
	assert.equal((await open()).hint(query), undefined)
})

it("does not use another gift to answer a question about an unknown item", async (t) => {
	const { book } = await fixture(t, [gift, { ...gift, detail: "серебряный значок" }])
	for (const text of [
		"кто тебе подарил чехол для телефона?",
		"ты помнишь кто подарил тебе чашку",
		"это я подарил тебе торт?",
	]) {
		assert.equal(book.hint({ ...group, text }), undefined)
	}
	const answer = book.hint({ ...group, text: "ты помнишь кто подарил тебе розовую лапку" })
	assert.match(answer ?? "", /лапка/)
	assert.doesNotMatch(answer ?? "", /значок/)
	assert.match(book.hint({ ...group, text: "кто подарил тебе подарок?" }) ?? "", /лапка/)
})

it("answers a unique giver question by role, not by name or an invented older answer", async (t) => {
	const { book } = await fixture(t, [gift])
	const fragment = { text: "а тебе кто", parent: "а, вот кто тебе лапку подарил" }
	assert.equal(book.giverAnswer({ ...direct, ...fragment }), "от тебя")
	assert.equal(book.giverAnswer({ ...group, ...fragment }), "от Пети")
	assert.equal(book.giverAnswer({ ...group, role: "reviewer", ...fragment }), "от тебя")
	for (const text of [
		"это я тебе подарил лапку, да?",
		"помнишь как я подарил тебе розовую лапку",
	]) {
		assert.equal(book.giverAnswer({ ...group, text }), "неа, от Пети")
		assert.equal(book.giverAnswer({ ...direct, text }), "да, от тебя")
	}
	for (const q of [
		{ ...group, ...fragment, chatId: "-678" },
		{ ...direct, ...fragment, blocked: true },
		{ ...group, text: "кто тебе подарил чехол?" },
		{ ...group, text: "а тебе кто", parent: "кто тебе помог с учёбой?" },
		{ ...group, text: "переведи кто подарил тебе лапку" },
		{ ...group, text: "кто тебе подарил лапку и как она называется?" },
		{ ...group, text: "кто подарил твоей подруге лапку?" },
	]) {
		assert.equal(book.giverAnswer(q), undefined, q.text)
	}
})
it("keeps an unknown gift uncertain without overriding ordinary replies", () => {
	const q = "а кто тебе подарил чехол для телефона?"
	for (const answer of [
		"чехол мне никто не дарил",
		"у меня такого подарка не было",
		"подарка с чехлом у меня не было",
	]) {
		assert.equal(qualifyUnknownGift(q, answer), "не помню от кого")
	}
	for (const answer of ["вроде сестра", "не помню точно", "я не уверена"]) {
		assert.equal(qualifyUnknownGift(q, answer), answer)
	}
	assert.equal(qualifyUnknownGift("переведи это", "мне никто не дарил"), "мне никто не дарил")
})

it("shares only a recurring public subject across independent rooms, never another person's words", async (t) => {
	const { book, open } = await fixture(t)
	for (const threadId of [1, 2])
		book.discussed({ ...group, text: "рисую замок в Minecraft", threadId }, "в Minecraft легко")
	const q = { ...direct, text: "что ты помнишь про нашу компанию, что у тебя в памяти?" }
	assert.equal(book.hint(q), undefined)
	book.discussed(
		{ ...group, chatId: "-43", text: "Minecraft на выходных" },
		"в Minecraft много модов",
	)
	await book.flush()
	const loaded = await open()
	assert.match(loaded.hint(q) ?? "", /Minecraft/)
	assert.doesNotMatch(loaded.hint(q) ?? "", /замок|выходных|модов|42|43|в этой беседе|дата/)
	assert.equal(loaded.hint({ ...q, text: "про что мы тут говорили?" }), undefined)
	assert.equal(loaded.hint({ ...q, blocked: true }), undefined)
})

it("does not collapse two different pink gifts from a single giver", async (t) => {
	const { book } = await fixture(t, [{ ...gift, audience: "all" }])
	await book.manage({ ...owner, text: "запомни для всех что Куратор подарил тебе розовую ленту" })
	const answer = book.hint({ ...direct, text: "что я тебе подарил?" })
	assert.match(answer ?? "", /лапка/)
	assert.match(answer ?? "", /ленту/)
})

it("does not attribute an unknown gift to the NFT gift through the generic подарил stem", async (t) => {
	const seeded = {
		at: date - 1,
		kind: "gift",
		detail: "NFT-подарок с розовой лапкой",
		giver: "reviewer",
		thanked: true,
		audience: "all",
	}
	const { book } = await fixture(t, [seeded])
	for (const text of [
		"кто тебе подарил машину?",
		"кто тебе подарил розовую машину?",
		"кто тебе подарил кота?",
		"кто тебе подарил телефон?",
		"кто тебе подарил чехол для телефона?",
		"от кого у тебя кот?",
	]) {
		for (const who of [owner, direct, group]) {
			assert.equal(book.giverAnswer({ ...who, text }), undefined, `${who.chatId}: ${text}`)
			assert.equal(book.hint({ ...who, text }), undefined, `${who.chatId}: ${text}`)
		}
	}
	assert.equal(
		book.giverAnswer({ ...group, text: "а тебе кто", parent: "кто тебе подарил машину?" }),
		undefined,
	)
	for (const text of [
		"кто тебе подарил лапку?",
		"кто тебе подарил этот нфт подарок с лапкой?",
		"кто тебе подарил нфт-подарок?",
		"кто тебе подарил подарок?",
		"кто тебе подарил этот подарок?",
		"кто тебе подарил этот нфт подарок?",
		"от кого у тебя лапка?",
	]) {
		assert.equal(book.giverAnswer({ ...group, text }), "от Пети", text)
		assert.equal(book.giverAnswer({ ...owner, text }), "от Пети", text)
	}
	assert.equal(book.giverAnswer({ ...direct, text: "кто тебе подарил лапку?" }), "от тебя")
	assert.equal(book.giverAnswer({ ...direct, text: "я тебе подарил лапку?" }), "да, от тебя")
	assert.equal(book.giverAnswer({ ...group, text: "я тебе подарил лапку?" }), "неа, от Пети")
	assert.equal(book.giverAnswer({ ...direct, text: "я тебе подарил машину?" }), undefined)
	assert.equal(book.giverAnswer({ ...group, text: "я тебе подарил машину?" }), undefined)
})

it("uses the real giver name and honest keyword-only search guidance", async (t) => {
	const { book } = await fixture(t, [
		{
			at: date - 1,
			kind: "gift",
			detail: "NFT-подарок с розовой лапкой",
			giver: "reviewer",
			thanked: true,
			audience: "all",
		},
	])
	const hint = book.hint({ ...group, text: "кто тебе подарил лапку?" }) ?? ""
	assert.match(hint, /даритель":"Петя/u)
	assert.doesNotMatch(hint, /Куратор|куратор/u)
	assert.match(companyGuidance, /ключевым словам|файл/iu)
	assert.doesNotMatch(companyGuidance, /семантический поиск работает/iu)
})
