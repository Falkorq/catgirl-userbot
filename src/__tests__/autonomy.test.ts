import assert from "node:assert/strict"
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { it, type TestContext } from "node:test"
import type { PluginRuntime } from "openclaw/plugin-sdk/core"
import {
	characterHint,
	feel,
	normalizeCharacter,
	noteOwnOpinion,
	recoverCharacter,
} from "../character.js"
import { resolveConfig } from "../config.js"
import { openContinuity } from "../continuity.js"
import { openConversationMetrics } from "../conversation-metrics.js"
import {
	autonomyAllowed,
	initiativeCommand,
	initiativeRoomScope,
	openAutonomy,
} from "../initiative.js"
import { decideOpening, type Opening, parseChoice } from "../initiative-model.js"
import { openSocialMemory, type SocialContact } from "../social-memory.js"
import { selectNewsTopic } from "../yuki-news.js"

const hour = 3600000
const ten = Date.parse("2026-12-16T10:00:00+03:00")
type Options = Parameters<typeof openAutonomy>[0]
async function setup(t: TestContext) {
	const workspaceDir = await mkdtemp(join(tmpdir(), "yuki-two-"))
	t.after(() => rm(workspaceDir, { recursive: true, force: true }))
	const dms = ["7", "8", "9", "10", "11"]
	const groups = ["-101", "-102", "-103", "-104", "-105"]
	const chats = [...dms, ...groups]
	const config = resolveConfig({
		allowFrom: dms,
		groups: Object.fromEntries(groups.map((g) => [g, { allowFrom: ["*"] }])),
		prioritySenders: { owner: "7" },
		autonomy: {
			enabled: true,
			chats,
			introductions: dms.slice(1),
			subjects: ["игры", "аниме", "музыка"],
		},
		socialMemory: { enabled: true },
		backgroundSearch: { enabled: true, dailyLimit: 12 },
	})
	const sent: Array<{ chatId: string; replyToId?: number }> = []
	const decisions: Opening[] = []
	const contacts: SocialContact[] = []
	const abort = new AbortController()
	const clock = { at: ten }
	let searches = 0
	const options: Options = {
		workspaceDir,
		accountId: "default",
		config,
		signal: abort.signal,
		now: () => new Date(clock.at),
		contacts: () => contacts,
		isClear: () => true,
		mood: () => "",
		newsTopic: () => undefined,
		search: async () => {
			searches++
			return undefined
		},
		decide: async (opening) => {
			decisions.push(opening)
			return { kind: "text", text: `мя${decisions.length}` }
		},
		deliver: async (target, _, current) => {
			assert.ok(current())
			sent.push(target)
			return "sent"
		},
	}
	const contact = (chatId: string, senderId = chatId) => {
		const entry: SocialContact = {
			chatId,
			senderId,
			lastAt: ten - 8 * hour,
			blocked: false,
			notes: [],
		}
		contacts.push(entry)
		return entry
	}
	return {
		workspaceDir,
		config,
		options,
		sent,
		decisions,
		clock,
		contacts,
		abort,
		contact,
		searches: () => searches,
	}
}
it("shares the account budget with both separate editorial destinations, with no repost on restart", async (t) => {
	const { options, config, clock, sent, decisions } = await setup(t)
	config.autonomy.chats = []
	config.publications = [
		{ id: "-10011111", handle: "mytest", style: "casual", automatic: true },
		{ id: "-10022222", handle: "mymain", style: "main", automatic: true },
	]
	options.prepareEdition = async (id) => ({
		tail: 12,
		style: id === "-10011111" ? "casual" : "main",
		topic: "подбор звука",
	})
	const a = await openAutonomy(options)
	await a.tick()
	assert.equal(sent.length, 0)
	clock.at = ten + hour
	await a.tick()
	assert.equal(decisions[0].reason, "editorial")
	assert.equal(sent[0].chatId, "-10011111")
	await a.flush()
	clock.at = ten + 4 * hour
	const b = await openAutonomy(options)
	await b.tick()
	assert.equal(sent[1].chatId, "-10022222")
	clock.at = ten + 9 * hour
	await b.tick()
	assert.equal(sent.length, 2)
	config.autonomy.enabled = false
	clock.at = ten + 27 * hour
	await b.tick()
	assert.equal(sent.length, 2)
	await b.flush()
})
it("uses scoped interests and never turns a historical plan into a reminder", async (t) => {
	const { options, contact, decisions, config } = await setup(t)
	config.autonomy.chats = ["7"]
	const c = contact("7")
	c.notes.push({
		kind: "plan",
		text: "досмотрю сериал",
		at: ten - 8 * hour,
		historical: true,
		quiet: true,
		messageId: 11,
	})
	options.ownInterest = (scope) => (scope.senderId === "7" ? "головоломки" : undefined)
	const a = await openAutonomy(options)
	await a.tick()
	assert.equal(decisions[0]?.reason, "own")
	assert.equal(decisions[0]?.note, "головоломки")
	await a.flush()
})

it("does not invent default subjects or interests when autonomy config omits them", async (t) => {
	const { options, config, contact, sent, decisions } = await setup(t)
	config.autonomy.chats = ["7"]
	config.autonomy.subjects = []
	contact("7")
	options.ownInterest = () => undefined
	const a = await openAutonomy(options)
	await a.tick()
	assert.equal(decisions.length, 0)
	assert.equal(sent.length, 0)
	await a.flush()
})

it("does not hardcode interests in the opening prompt", async () => {
	const prompts: string[] = []
	const model = {
		llm: {
			complete: async (request: Record<string, unknown>) => {
				prompts.push(String(request.systemPrompt))
				return {
					text: '{"kind":"silence"}',
					provider: "opencode-go",
					model: "deepseek-v4.1-flash",
					agentId: "userbot",
					usage: {},
					execution: { mode: "direct-provider" },
				}
			},
		},
	} as unknown as PluginRuntime
	await decideOpening(
		model,
		{ reason: "own", group: false, mood: "" },
		new AbortController().signal,
	)
	assert.equal(prompts.length, 1)
	assert.doesNotMatch(
		prompts[0] ?? "",
		/коты, игры|странные механики|монтаж и визуал|ночные мысли|аниме и персонажи/u,
	)
	assert.match(prompts[0] ?? "", /переданный повод/u)
})

it("never opens wildcard or disabled destinations, even when ordinary messages are allowed", async (t) => {
	const { config, options, clock, sent } = await setup(t)
	assert.equal(config.backgroundSearch.dailyLimit, 4)
	assert.equal(
		autonomyAllowed(resolveConfig({ allowFrom: ["*"], dmPolicy: "open" }), {
			chatId: "8",
			senderId: "8",
		}),
		false,
	)
	config.autonomy.disabledChats = ["8", "9"]
	config.autonomy.disabledUsers = ["10"]
	const a = await openAutonomy(options)
	clock.at = ten - 1
	await a.tick()
	assert.equal(sent.length, 0)
	clock.at = ten
	await Promise.all([a.tick(), a.tick()])
	assert.deepEqual(
		sent.map((s) => s.chatId),
		["11"],
	)
	clock.at = ten + 13 * hour
	await a.tick()
	assert.equal(sent.length, 1)
})
it("introduces itself at most once, even after restart and without an answer", async (t) => {
	const { options, config, clock, sent } = await setup(t)
	config.autonomy.chats = ["8"]
	const a = await openAutonomy(options)
	await a.tick()
	await a.flush()
	const b = await openAutonomy(options)
	clock.at += 24 * hour
	await b.tick()
	clock.at += 90 * 24 * hour
	await b.tick()
	assert.equal(sent.length, 1)
})
it("enforces four sends per Moscow day across all chats and resets on the next day", async (t) => {
	const { options, clock, sent, contact } = await setup(t)
	contact("7")
	const a = await openAutonomy(options)
	for (let i = 0; i < 6; i++) {
		clock.at = ten + i * 2 * hour
		await a.tick()
	}
	assert.equal(sent.length, 4)
	assert.equal(new Set(sent.map((s) => s.chatId)).size, 4)
	clock.at = ten + 24 * hour
	await a.tick()
	assert.equal(sent.length, 5)
})
it("limits the owner to two different openings even after multiple answers", async (t) => {
	const { options, clock, sent, contact, config } = await setup(t)
	config.autonomy.chats = ["7"]
	const owner = contact("7")
	const a = await openAutonomy(options)
	for (let i = 0; i < 3; i++) {
		clock.at = ten + 5 * i * hour
		owner.lastAt = clock.at - 2 * hour
		owner.notes = [{ kind: "plan", text: `поиграю ${i}`, at: clock.at - 6 * hour }]
		await a.tick()
	}
	assert.equal(sent.length, 2)
})
it("does not deliver an outdated decision or run another decision on a second tick", async (t) => {
	const { options, clock, config, sent } = await setup(t)
	config.autonomy.chats = ["8"]
	const a = await openAutonomy(options)
	let calls = 0
	options.decide = async () => {
		calls++
		a.activity("8")
		return { kind: "text", text: "мя" }
	}
	await Promise.all([a.tick(), a.tick()])
	clock.at += 24 * hour
	await a.tick()
	await a.flush()
	assert.equal(calls, 1)
	assert.deepEqual(sent, [])
})
it("pauses on uncertain delivery, never repeats an uncertain greeting on restart", async (t) => {
	const { options, clock, config } = await setup(t)
	config.autonomy.chats = ["8"]
	let attempts = 0
	options.deliver = async () => {
		attempts++
		throw new Error("transport lost")
	}
	const a = await openAutonomy(options)
	await a.tick()
	assert.ok(a.isHalted())
	clock.at += 24 * hour
	await (await openAutonomy(options)).tick()
	assert.equal(attempts, 1)
})
it("links a group plan only to its own author and thread and respects opt-outs", async (t) => {
	const { options, config, contact, clock, sent, decisions } = await setup(t)
	config.autonomy.chats = ["-101"]
	const person = contact("-101", "25")
	person.threadId = 81
	person.notes = [{ kind: "plan", text: "досмотрю аниме", messageId: 190, at: ten - 6 * hour }]
	const a = await openAutonomy(options)
	await a.pause(person, true)
	clock.at += 2 * hour
	await a.tick()
	assert.equal(sent.length, 0)
	await a.pause(person, false)
	clock.at += 2 * hour
	await a.tick()
	assert.deepEqual(sent, [{ chatId: "-101", threadId: 81, senderId: "25", replyToId: 190 }])
	assert.equal(decisions[0].reason, "plan")
	assert.equal(initiativeCommand("юки, не пиши мне первой"), "pause")
	assert.equal(initiativeCommand("можешь снова писать первой"), "resume")
	assert.equal(initiativeCommand("он сказал «не пиши первой»"), undefined)
	for (const text of [
		"не пиши первая",
		"не пиши мне первой, пожалуйста",
		"пожалуйста не пиши мне первой",
		"не пиши мне первой в этом чате",
		"не пиши мне первой в этом группе",
		"не пиши первой в этот чат",
		"хватит писать мне первой",
		"Юки, пожалуйста, не пиши первой",
	])
		assert.equal(initiativeCommand(text), "pause", text)
	for (const text of ["не пиши", "пиши первой"])
		assert.equal(initiativeCommand(text), undefined, text)
	assert.equal(initiativeCommand("можешь снова писать первой, пожалуйста"), "resume")
	for (const [text, command, scope] of [
		["не пиши мне первой в этом чате", "pause", "chat"],
		["не пиши мне первой в этой группе", "pause", "chat"],
		["не пиши мне первой в этот чат", "pause", "chat"],
		["не пиши мне первой в эту группу", "pause", "chat"],
		["не пиши мне первой тут", "pause", "here"],
		["не пиши мне первой здесь", "pause", "here"],
		["Юки, пожалуйста, не пиши мне первой в этой группе", "pause", "chat"],
		["можешь снова писать мне первой в этом чате", "resume", "chat"],
		["можешь снова писать мне первой в этой группе", "resume", "chat"],
		["можешь снова писать мне первой тут", "resume", "here"],
		["можешь снова писать мне первой здесь", "resume", "here"],
		["включи инициативу здесь", "resume", "here"],
		["отключи инициативу тут", "pause", "here"],
	] as const) {
		assert.equal(initiativeCommand(text), command, text)
		assert.equal(initiativeRoomScope(text), scope, text)
	}
	for (const text of [
		"не пиши мне первой",
		"можешь снова писать мне первой",
		"он сказал не пиши первой тут",
		"не пиши",
	]) {
		assert.equal(initiativeRoomScope(text), undefined, text)
	}
	assert.equal(initiativeCommand("не пиши мне первой"), "pause")
	assert.equal(initiativeCommand("можешь снова писать мне первой"), "resume")
	assert.equal(initiativeCommand("он сказал не пиши первой тут"), undefined)
	assert.equal(initiativeCommand("не пиши"), undefined)
})

it("follows up plan notes only within 48 hours instead of 7 days", async (t) => {
	for (const [hours, expected] of [
		[47, true],
		[48, false],
		[49, false],
	] as const) {
		const { options, config, contact, clock, decisions } = await setup(t)
		config.autonomy.chats = ["8"]
		const c = contact("8")
		c.lastAt = ten - 8 * hour
		c.notes = [{ kind: "plan", text: "досмотрю сериал", at: ten - hours * hour, messageId: 11 }]
		const a = await openAutonomy(options)
		await a.tick()
		assert.equal(
			decisions.some((d) => d.reason === "plan"),
			expected,
			`${hours}h`,
		)
		if (expected) {
			assert.equal(decisions[0]?.reason, "plan")
			assert.equal(decisions[0]?.note, "досмотрю сериал")
		}
		clock.at += hour
		await a.flush()
	}
})

it("skips overlapping own initiatives across different chats within 7 days", async (t) => {
	const { options, config, clock, sent, decisions, contact } = await setup(t)
	config.autonomy.chats = ["-101", "-102"]
	contact("-101", "21").lastAt = ten - 8 * hour
	contact("-102", "22").lastAt = ten - 8 * hour
	options.ownInterest = () => undefined
	let reply = "второстепенные герои аниме часто интереснее главных персонажей"
	options.decide = async (opening) => {
		decisions.push(opening)
		return { kind: "text", text: reply }
	}
	const a = await openAutonomy(options)
	await a.tick()
	assert.equal(sent.length, 1)
	clock.at += 3 * hour
	// Same topic worded slightly differently in the second chat -> must be skipped
	reply = "часто второстепенные герои аниме оказываются интереснее главных"
	await a.tick()
	assert.equal(sent.length, 1)
	assert.ok(decisions.at(-1)?.recentThemes?.length)
	// Completely different topic -> allowed
	clock.at += 3 * hour
	reply = "ночью внезапно хочется пересобрать плейлист для прогулок"
	await a.tick()
	assert.equal(sent.length, 2)
})
it("caps search on silent choices too and persists the budget", async (t) => {
	const { options, clock, contact, config, searches } = await setup(t)
	config.autonomy.chats = ["7", "8", "9", "10", "11"]
	for (const id of config.autonomy.chats) contact(id)
	options.newsTopic = () => ({ id: "minecraft", title: "Minecraft" })
	options.decide = async () => ({ kind: "silence" })
	for (let i = 0; i < 6; i++) {
		clock.at = ten + i * hour
		await (await openAutonomy(options)).tick()
	}
	assert.equal(searches(), 4)
})
it("does not send stale news or repeat a delivered URL across rooms", async (t) => {
	const { options, clock, config, contact, decisions } = await setup(t)
	config.autonomy.chats = ["7", "8"]
	contact("7")
	contact("8")
	options.newsTopic = () => ({ id: "minecraft", title: "Minecraft" })
	const news = {
		url: "https://www.minecraft.net/en-us/article/test",
		fact: "test",
		title: "Minecraft",
		publishedAt: new Date(ten).toISOString(),
		topic: "minecraft",
	}
	options.search = async () => news
	const a = await openAutonomy(options)
	await a.tick()
	clock.at += 3 * hour
	await a.tick()
	assert.equal(decisions[0].news?.url, news.url)
	assert.equal(decisions[1].news, undefined)
})
it("does not revive a withdrawn plan as an interest or random opening after restart", async (t) => {
	for (const decline of [
		"я передумал смотреть аниме про кота",
		"больше не напоминай",
		"не хочу об этом",
		"не хочу смотреть аниме про кота",
	]) {
		const { workspaceDir, options, config, searches, decisions, clock } = await setup(t)
		config.autonomy.chats = ["7"]
		const scope = { chatId: "7", senderId: "7" }
		const params = { workspaceDir, accountId: "default", now: new Date(ten) }
		const memory = await openSocialMemory(params)
		memory.observe({ ...scope, text: "я люблю аниме про кота", now: new Date(ten - 10 * hour) })
		memory.observe({
			...scope,
			text: "сегодня досмотрю аниме про кота",
			now: new Date(ten - 9 * hour),
		})
		memory.observe({ ...scope, text: decline, now: new Date(ten - 8 * hour) })
		await memory.flush()
		const reloaded = await openSocialMemory(params)
		options.contacts = reloaded.contacts
		options.newsTopic = selectNewsTopic
		const planner = await openAutonomy(options)
		await planner.tick()
		assert.equal(searches(), 0, decline)
		assert.equal(decisions.length, 0, decline)
		reloaded.observe({
			...scope,
			text: "я снова хочу посмотреть аниме про кота",
			now: new Date(ten),
		})
		await reloaded.flush()
		clock.at += 5 * hour
		await planner.tick()
		assert.equal(decisions[0]?.reason, "plan", decline)
	}
})
it("never passes a disliked topic to search or the group, including older positive aliases", async (t) => {
	for (const id of ["7", "-101"]) {
		const { config, contact, options, decisions, searches } = await setup(t)
		config.autonomy.chats = [id]
		const person = contact(id, "7")
		person.notes = [
			{ kind: "preference", text: "я больше не люблю Майнкрафт", at: person.lastAt },
			{ kind: "preference", text: "терпеть не могу Геншин", at: person.lastAt - hour },
			{ kind: "preference", text: "я люблю игру Minecraft", at: person.lastAt - 2 * hour },
			{ kind: "fact", text: "я играю в Геншин", at: person.lastAt - 3 * hour },
		]
		options.newsTopic = selectNewsTopic
		const planner = await openAutonomy(options)
		await planner.tick()
		assert.equal(searches(), 0)
		assert.equal(decisions.length, 0)
		person.notes.push({
			kind: "plan",
			text: "досмотрю фильм Титаник",
			messageId: 78,
			at: person.lastAt - 4 * hour,
		})
		await planner.tick()
		assert.equal(decisions[0]?.reason, "plan")
		assert.equal(decisions[0]?.note, "досмотрю фильм Титаник")
		assert.equal(searches(), 0)
	}
})
it("only a confirmed skip releases its fingerprint and news URL across restart", async (t) => {
	for (const status of ["skipped", "pending", "sent", "failed", "unknown"] as const) {
		const { options, workspaceDir, config, contact, clock } = await setup(t)
		config.autonomy.chats = ["7"]
		for (const id of ["7", "8"]) {
			const person = contact(id)
			person.notes = [{ kind: "preference", text: "я люблю Minecraft", at: person.lastAt }]
		}
		const news = {
			url: "https://www.minecraft.net/en-us/article/test",
			title: "Test",
			topic: "minecraft",
			fact: "Test",
			publishedAt: new Date(ten).toISOString(),
		}
		const used: string[][] = []
		let attempts = 0
		options.newsTopic = selectNewsTopic
		options.search = async (_, urls) => {
			used.push(urls)
			return news
		}
		options.decide = async () => ({ kind: "text", text: "в майнкрафт опять котов добавили" })
		const dir = join(workspaceDir, ".yuki", "initiative")
		let pending = ""
		options.deliver = async () => {
			attempts++
			if (status !== "pending") return status
			pending = await readFile(join(dir, (await readdir(dir))[0]), "utf8")
			return "unknown"
		}
		await (await openAutonomy(options)).tick()
		if (status === "pending") await writeFile(join(dir, (await readdir(dir))[0]), pending)
		if (status !== "skipped") config.autonomy.chats = ["8"]
		clock.at += 4 * hour
		await (await openAutonomy(options)).tick()
		assert.deepEqual(used, [[], status === "skipped" ? [] : [news.url]], status)
		assert.equal(attempts, status === "skipped" ? 2 : 1, status)
	}
})
it("fails closed on a corrupt activity ledger instead of resetting limits", async (t) => {
	const { options, workspaceDir } = await setup(t)
	const a = await openAutonomy(options)
	await a.flush()
	const dir = join(workspaceDir, ".yuki", "initiative")
	await writeFile(join(dir, (await readdir(dir))[0]), "{}")
	await assert.rejects(openAutonomy(options))
})
it("validates the isolated completion and cannot execute commands or change targets", async () => {
	const opening: Opening = { reason: "own", group: true, mood: "" }
	for (const input of [
		"not json",
		'{"kind":"text","text":"/ban @name"}',
		'{"kind":"text","text":"привет","to":100}',
		'{"kind":"text","text":"новость https://example.com"}',
		'{"kind":"sticker","emoji":"❤"}',
	])
		assert.deepEqual(parseChoice(input, opening), { kind: "silence" })
	assert.equal(
		parseChoice('{"kind":"sticker","emoji":"😹"}', { ...opening, reason: "joke" }).kind,
		"sticker",
	)
	let agent = "userbot"
	const model = {
		llm: {
			complete: async (request: Record<string, unknown>) => {
				assert.equal(request.agentId, "userbot")
				assert.equal(request.tools, undefined)
				assert.equal(request.sessionKey, undefined)
				return {
					text: '{"kind":"text","text":"ну мя"}',
					provider: "opencode-go",
					model: "deepseek-v4.1-flash",
					agentId: agent,
					usage: {},
					execution: { mode: "direct-provider" },
				}
			},
		},
	} as unknown as PluginRuntime
	assert.equal((await decideOpening(model, opening, new AbortController().signal)).kind, "text")
	agent = "main"
	await assert.rejects(decideOpening(model, opening, new AbortController().signal))
})
it("learns an opinion only from Yuki and keeps its evolution across reloads", () => {
	const c = normalizeCharacter(undefined)
	feel(c, "я обожаю хорроры", new Date(ten), false, true)
	assert.equal(c.opinions.length, 0)
	noteOwnOpinion(c, "мне нравятся хорроры", new Date(ten))
	noteOwnOpinion(c, "я не люблю хорроры", new Date(ten + hour))
	const restored = normalizeCharacter(c)
	assert.equal(restored.opinions.length, 2)
	assert.match(characterHint(restored, "как тебе хорроры"), /передумала/)
	const before = c.fatigue
	feel(c, "ахах", new Date(ten + 60_000), true, true)
	assert.ok(c.afterglow > 50 && c.fatigue > before)
	recoverCharacter(c, 24 * hour)
	assert.equal(c.fatigue, 12)
	assert.equal(c.afterglow, 50)
})
it("ties an opinion to its clause and ignores ambiguous negations", () => {
	const c = normalizeCharacter(undefined)
	for (const text of [
		"я люблю не хорроры, а комедии",
		"я не люблю когда ругают аниме",
		"мне нравится не рок а попса",
	])
		noteOwnOpinion(c, text, new Date(ten))
	assert.equal(c.opinions.length, 0)
	noteOwnOpinion(c, "я люблю рок, но не люблю попсу", new Date(ten))
	assert.deepEqual(c.opinions, [{ subject: "рок", like: true, at: ten }])
	noteOwnOpinion(c, "я не люблю хорроры но люблю рок", new Date(ten))
	assert.equal(c.opinions.at(-1)?.like, false)
})
it("treats direct requests to stop as stronger than laughter without penalizing ordinary questions", () => {
	for (const text of ["нам хватит времени?", "хватит ли денег", "хватит батарейки на вечер?"]) {
		const c = normalizeCharacter(undefined)
		feel(c, text, new Date(ten), true, false)
		assert.equal(c.afterglow, 50, text)
		assert.ok(c.engagement >= 45, text)
	}
	for (const text of ["ахах отстань", "спасибо, хватит уже", "ну хватит", "хватит спамить"]) {
		const c = normalizeCharacter(undefined)
		feel(c, text, new Date(ten), false, true)
		assert.ok(c.afterglow < 50 && c.engagement < 45, text)
	}
})
it("continues an autonomous question only with its addressee", async (t) => {
	const { workspaceDir } = await setup(t)
	const c = await openContinuity({ workspaceDir, accountId: "test", now: new Date(ten) })
	const scope = { chatId: "-101", senderId: "7" }
	c.initiated(scope, "и как тебе игра?", new Date(ten))
	const input = {
		...scope,
		text: "мне понравилась",
		now: new Date(ten + 1000),
		isReply: false,
		isMentioned: false,
		isReplyToSelf: false,
	}
	assert.equal(c.inspect(input).isContinuation, true)
	assert.equal(c.inspect({ ...input, senderId: "8" }).isContinuation, false)
	await c.flush()
})
it("persists room-level sticker sources without raw identifiers or accidentally counting reactions", async (t) => {
	const { workspaceDir } = await setup(t)
	const open = () =>
		openConversationMetrics({ workspaceDir, accountId: "account", onError: () => assert.fail() })
	const m = await open()
	for (let i = 0; i < 3; i++) m.expression("sticker", "-1001234567890", "requested")
	m.expression("reaction", "-1001234567890", "standalone")
	m.expression("unknown", "-1001234567890", "afterText")
	m.expression("sticker", "-1000000000001", "model")
	await m.flush()
	const next = await open()
	next.expression("sticker", "-1001234567890", "afterText")
	await next.flush()
	const dir = join(workspaceDir, ".yuki", "metrics")
	const raw = await readFile(join(dir, (await readdir(dir))[0]), "utf8")
	assert.doesNotMatch(raw, /1001234567890|1000000000001/u)
	assert.deepEqual(Object.values(JSON.parse(raw).stickerSources), [
		{ requested: 3, afterText: 1 },
		{ model: 1 },
	])
})
it("writes a data-minimal checkpoint at 100 addressed turns", async (t) => {
	const { workspaceDir } = await setup(t)
	const metrics = await openConversationMetrics({
		workspaceDir,
		accountId: "a",
		onError: () => assert.fail(),
	})
	for (let i = 0; i < 100; i++)
		metrics.observe({
			addressed: true,
			queueMs: 525,
			generationMs: 1203,
			composingMs: 4000,
			deliveryMs: 94,
			outcome: "text",
			question: false,
			failed: false,
			continued: false,
			text: "контрольный ответ",
		})
	await metrics.flush()
	const dir = join(workspaceDir, ".yuki", "metrics")
	for (const name of await readdir(dir)) {
		const raw = await readFile(join(dir, name), "utf8")
		assert.doesNotMatch(raw, /контрольный/)
		if (name.startsWith("first-100")) {
			const report = JSON.parse(raw)
			assert.equal(report.medianMs.delivery, 94)
			assert.equal(report.medianMs.composing, 4000)
			assert.equal(report.medianMs.textEndToEnd, 5822)
			assert.equal(report.timedTexts, 100)
		}
	}
	assert.equal((await readdir(dir)).length, 2)
})
