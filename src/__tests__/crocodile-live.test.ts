import assert from "node:assert/strict"
import { it } from "node:test"
import bigInt from "big-integer"
import { Api } from "telegram"
import { resolveConfig } from "../config.js"
import { gameBot, LiveCrocodile } from "../crocodile-live.js"

type Job = Parameters<LiveCrocodile["handle"]>[0]
const chatId = "-10012345",
	botId = "91",
	host = "21",
	player = "22"
const clue = "Маленький зверёк с иголками"
const request = "Юки нажми на инлайн кнопку хочу быть ведущим"
const data = Buffer.from([0, 255, 1])

function fixture() {
	let now = 1_800_000_000_000
	let seq = 10
	const sent: string[] = []
	const clicks: number[] = []
	const controls = {
		allowed: true,
		click: true,
		wait: (_ms: number, _signal: AbortSignal) => {},
	}
	const game = new LiveCrocodile(
		() => now,
		async (ms, signal) => {
			now += ms
			controls.wait(ms, signal)
		},
	)
	function message(
		sender: string,
		text: string,
		extra = {},
		profile: { firstName?: string; lastName?: string } = {},
	) {
		const user = new Api.User({
			id: bigInt(sender),
			bot: sender === botId,
			username: sender === botId ? "Crocodile_Game_Bot" : undefined,
			firstName: profile.firstName ?? (sender === host ? "Alpha" : "Боря"),
			lastName: profile.lastName,
		})
		const m = new Api.Message({
			date: Math.floor(now / 1000),
			id: ++seq,
			message: text,
			peerId: new Api.PeerChannel({ channelId: bigInt(12345) }),
			fromId: new Api.PeerUser({ userId: user.id }),
		})
		Object.defineProperties(m, Object.getOwnPropertyDescriptors({ sender: user, ...extra }))
		return m
	}
	function start() {
		const notice = message(botId, "Alpha объясняет слово 🐊", {
			entities: [new Api.MessageEntityMentionName({ offset: 0, length: 5, userId: bigInt(host) })],
		})
		game.observe(notice, chatId, botId)
		assert.ok(game.active(chatId))
		return notice
	}
	function win() {
		const notice = message(botId, "Боря отгадал(а) слово ёжик", {
			replyMarkup: new Api.ReplyInlineMarkup({
				rows: [
					new Api.KeyboardButtonRow({
						buttons: [new Api.KeyboardButtonCallback({ text: "🖐 Хочу быть ведущим!", data })],
					}),
				],
			}),
		})
		game.observe(notice, chatId, botId)
		return notice
	}
	function input(sender: string, text: string, overrides: Partial<Job> = {}) {
		return game.handle({
			chatId,
			botId,
			message: message(sender, text),
			selfId: "99",
			staff: false,
			signal: new AbortController().signal,
			permitted: (click) => controls.allowed && (!click || controls.click),
			generate: async () => ["ёжик"],
			send: async (word, signal) => {
				assert.equal(signal.aborted, false)
				sent.push(word)
				return ++seq
			},
			press: async (id, bytes, current) => {
				assert.ok(current())
				assert.deepEqual(bytes, data)
				clicks.push(id)
				return "sent"
			},
			...overrides,
		})
	}
	return {
		game,
		controls,
		sent,
		clicks,
		start,
		win,
		message,
		input,
		advance: (ms: number) => {
			now += ms
		},
	}
}

it("requires an exact, enabled group and an admitted numeric game bot", () => {
	const group = { allowFrom: [botId], crocodileEnabled: true, crocodileBotId: botId }
	const cfg = (patch = {}) => resolveConfig({ groups: { [chatId]: { ...group, ...patch } } })
	assert.equal(gameBot(cfg(), chatId), botId)
	for (const config of [
		cfg({ enabled: false }),
		cfg({ crocodileEnabled: false }),
		cfg({ crocodileBotId: "@Crocodile_Game_Bot" }),
		cfg({ allowFrom: [host] }),
		resolveConfig({ groups: { "*": group } }),
		resolveConfig({ groups: { [chatId]: group }, denyFrom: [botId] }),
		resolveConfig({ groups: { [chatId]: group }, groupPolicy: "disabled" }),
	])
		assert.equal(gameBot(config, chatId), undefined)
})

it("links a host's invitation to a native notice and keeps a reply to another player's guess in the round", async () => {
	const f = fixture()
	await f.input(
		host,
		"Юки сейчас я запущу бота и тебе нужно будет угадать слово по моим подсказкам",
	)
	assert.equal(f.game.active(chatId), false)
	f.game.observe(f.message(botId, "Alpha объясняет слово 💫"), chatId, botId)
	assert.equal(await f.input(host, clue), true)
	assert.equal(await f.input(player, "привет"), false)
	const attempt = f.message(player, "морской ёж")
	assert.equal(await f.input(player, attempt.message, { message: attempt }), true)
	const clarification = f.message(host, "Нет, одно слово", {
		replyTo: new Api.MessageReplyHeader({ replyToMsgId: attempt.id }),
	})
	const hints: string[] = []
	const generate: Job["generate"] = async (hint) => {
		hints.push(hint)
		return []
	}
	await f.input(host, clarification.message, { message: clarification, generate })
	await f.input(host, "угадай", { generate })
	assert.deepEqual(hints, [
		"К слову морской ёж. Нет, одно слово",
		"К слову морской ёж. Нет, одно слово",
	])
	assert.deepEqual(f.sent, ["ёжик"])
	assert.ok(f.game.duplicate(chatId, "Ежик!"))
	assert.equal(f.game.duplicate(chatId, "привет"), false)
	assert.equal(f.game.blocksTool(chatId, "варн"), false)
})

it("discards a late completion after a win, round change, reset, stop, or a newer clue", async () => {
	for (const event of ["win", "start", "reset", "stop", "clue"]) {
		const f = fixture()
		f.start()
		const started = Promise.withResolvers<AbortSignal>()
		const late = Promise.withResolvers<string[]>()
		const processing = f.input(host, clue, {
			generate: async (_hint, _previous, _count, signal) => {
				started.resolve(signal)
				return late.promise
			},
		})
		const signal = await started.promise
		if (event === "win") f.win()
		if (event === "start") f.start()
		if (event === "reset") f.game.reset()
		if (event === "stop") {
			assert.equal(await f.input("30", "стоп"), false)
			assert.equal(signal.aborted, false)
			assert.equal(await f.input(host, "юки стоп"), true)
		}
		if (event === "clue")
			await f.input(host, "А ещё он колючий", { generate: async () => ["дикобраз"] })
		assert.ok(signal.aborted, event)
		late.resolve(["ёжик"])
		await processing
		assert.deepEqual(f.sent, event === "clue" ? ["дикобраз"] : [], event)
		assert.equal(f.game.active(chatId), event === "clue" || event === "start")
	}
})

it("checks the winning notice between guesses and blocks a second copy from another session", async () => {
	const f = fixture()
	const start = f.start()
	await f.input(host, clue, { generate: async () => [] })
	f.controls.wait = (ms, signal) => {
		if (!f.sent.length) return
		assert.ok(ms >= 4100)
		f.win()
		assert.ok(signal.aborted)
	}
	await f.input(host, "перебирай", { generate: async () => ["ёжик", "дикобраз", "ехидна"] })
	assert.deepEqual(f.sent, ["ёжик"])
	f.game.observe(start, chatId, botId)
	assert.equal(f.game.active(chatId), false)
	assert.equal(f.game.blocksTool(chatId, "Ежик!"), true)
	assert.equal(f.game.blocksTool("-100999", "ёжик"), false)
	assert.equal(f.game.blocksTool(chatId, "всё, я угадала"), false)
	f.advance(45_000)
	assert.equal(f.game.blocksTool(chatId, "ёжик"), false)
})

it("deduplicates е and ё within a round and releases that word in the next round", async () => {
	const f = fixture()
	f.start()
	await f.input(host, clue)
	await f.input(host, "сворачивается в клубок", { generate: async () => ["ежик"] })
	await f.input(host, "перебирай", { generate: async () => ["ёжик", "ежик", "дикобраз"] })
	assert.deepEqual(f.sent, ["ёжик", "дикобраз"])
	f.win()
	f.start()
	await f.input(host, clue)
	assert.deepEqual(f.sent, ["ёжик", "дикобраз", "ёжик"])
})

it("rechecks permission at generation and between attempts and never retries an unknown delivery", async () => {
	for (const stage of ["initial", "generation", "gap", "unknown"]) {
		const f = fixture()
		f.start()
		await f.input(host, clue, { generate: async () => [] })
		if (stage === "initial") f.controls.allowed = false
		if (stage === "gap")
			f.controls.wait = () => {
				if (f.sent.length) f.controls.allowed = false
			}
		await f.input(host, "перебирай", {
			generate: async () => {
				assert.notEqual(stage, "initial")
				if (stage === "generation") f.controls.allowed = false
				return ["ёжик", "дикобраз"]
			},
			...(stage === "unknown"
				? {
						send: async (word: string) => {
							f.sent.push(word)
							return undefined
						},
					}
				: {}),
		})
		if (stage === "unknown") await f.input(host, clue)
		assert.deepEqual(f.sent, stage === "initial" || stage === "generation" ? [] : ["ёжик"], stage)
	}
})

it("reserves the current button once for a participant, even across concurrent requests", async () => {
	const f = fixture()
	f.start()
	await f.input(host, clue)
	await f.input(player, "дикобраз")
	const win = f.win()
	await f.input("30", request, { staff: true })
	f.controls.click = false
	await f.input(player, request)
	f.controls.click = true
	assert.deepEqual(f.clicks, [])
	await Promise.all([f.input(player, request), f.input(host, request)])
	await f.input(player, request)
	assert.deepEqual(f.clicks, [win.id])
	assert.deepEqual(f.sent, ["ёжик"])
})

it("expires an unclaimed keyboard after two minutes, reset, or a new round", async () => {
	for (const event of ["timeout", "reset", "start"]) {
		const f = fixture()
		f.start()
		f.win()
		if (event === "timeout") f.advance(120_000)
		if (event === "reset") f.game.reset()
		if (event === "start") f.start()
		await f.input(host, request)
		assert.deepEqual(f.clicks, [], event)
	}
})

it("never retries an uncertain click and invalidates readback if the round or rights change", async () => {
	for (const event of ["uncertain", "start", "revoke"]) {
		const f = fixture()
		f.start()
		const win = f.win()
		await f.input(host, request, {
			press: async (id, _data, current) => {
				assert.ok(current())
				f.clicks.push(id)
				if (event === "start") f.start()
				if (event === "revoke") f.controls.click = false
				assert.equal(current(), event === "uncertain")
				return "uncertain"
			},
		})
		f.controls.click = true
		await f.input(host, request)
		assert.deepEqual(f.clicks, [win.id])
		assert.equal(f.sent.length, event === "uncertain" ? 1 : 0)
	}
})

it("routes the host's personal questions and feelings back to chat without adding game hints", async () => {
	for (const text of [
		"по-твоему кто лучше всех рисует",
		"если выбирать настолки какая игра тебе ближе",
		"мне грустно, ведь ты забудешь наш разговор",
		"а кто тебе подарил эту открытку",
		"можешь посоветовать фильм?",
		"Юки как дела",
	]) {
		const f = fixture()
		f.start()
		await f.input(host, clue)
		assert.equal(f.game.focused(chatId), true)
		const generate: Job["generate"] = async () => assert.fail("ordinary chat became a clue")
		assert.equal(await f.input(host, text, { generate }), false, text)
		assert.equal(f.game.focused(chatId), false)
		assert.equal(f.game.active(chatId), true)
		assert.equal(f.game.blocksTool(chatId, "погода"), false)
		assert.equal(await f.input(host, "а из русских", { generate }), false)
		assert.equal(await f.input(player, "приятного вечера", { generate }), false)
		assert.equal(await f.input(host, "повтори", { generate }), false)
		assert.equal(
			await f.input(host, "перебирай", {
				generate: async (hint, _, count, _signal, history) => {
					assert.equal(hint, clue)
					assert.deepEqual(history, [clue])
					assert.equal(count, 3)
					return ["дикобраз"]
				},
			}),
			true,
		)
		assert.deepEqual(f.sent, ["ёжик", "дикобраз"])
	}
})

it("does not interrupt a clue for bystanders but cancels unsent guesses when the host changes subject", async () => {
	const f = fixture()
	f.start()
	const pending = Promise.withResolvers<string[]>()
	const entered = Promise.withResolvers<AbortSignal>()
	const work = f.input(host, clue, {
		generate: async (_hint, _words, _count, signal) => {
			entered.resolve(signal)
			return pending.promise
		},
	})
	const signal = await entered.promise
	for (const text of [
		"какие новости",
		"куда",
		"тебе привет",
		"что случилось?",
		"Юки помоги",
		"добрый вечер",
	])
		assert.equal(await f.input(player, text), false, text)
	assert.equal(signal.aborted, false)
	assert.ok(f.game.focused(chatId))
	assert.equal(await f.input(host, "как у тебя настроение"), false)
	assert.ok(signal.aborted)
	pending.resolve(["ёжик"])
	await work
	assert.deepEqual(f.sent, [])
	f.win()
	await f.input(player, request)
	assert.deepEqual(f.clicks, [], "conversation does not grant button access")
})

it("releases an idle round and accepts an explicit return, a linked clue or a fresh notice", async () => {
	for (const resume of ["linked", "direct", "form", "restart"]) {
		const f = fixture()
		const notice = f.start()
		await f.input(host, clue)
		f.advance(120_000)
		assert.equal(f.game.focused(chatId), false)
		assert.equal(f.game.active(chatId), true)
		assert.equal(await f.input(host, "кстати сегодня выпал снег"), false)
		assert.equal(await f.input(player, "красота"), false)
		assert.equal(await f.input(host, "давай ещё"), false)
		assert.equal(f.game.blocksTool(chatId, "снег"), false)
		if (resume === "restart") f.start()
		const raw = {
			linked: "с иголками и длинным хвостом",
			direct: "Юки, угадай слово: с иголками и длинным хвостом",
			form: "в единственном числе",
			restart: "как называется зверь с иголками?",
		}[resume]!
		const message = f.message(
			host,
			raw,
			resume === "linked"
				? { replyTo: new Api.MessageReplyHeader({ replyToMsgId: notice.id }) }
				: {},
		)
		const seen: string[] = []
		assert.ok(
			await f.input(host, raw, {
				message,
				generate: async (hint, _prev, _count, _signal, history) => {
					seen.push(hint, ...history)
					return ["дикобраз"]
				},
			}),
			resume,
		)
		assert.deepEqual(seen, [
			resume === "direct" ? "с иголками и длинным хвостом" : raw,
			...(resume === "restart" ? [] : [clue]),
		])
		assert.ok(f.game.focused(chatId))
		assert.deepEqual(f.sent, ["ёжик", "дикобраз"])
	}
})

it("keeps personal replies out of the game even if they quote a guess, and drops stale role bindings", async () => {
	const f = fixture()
	f.start()
	let guessId = 0
	await f.input(host, clue, {
		send: async (word) => {
			guessId = f.message("99", word).id
			return guessId
		},
	})
	const personal = f.message(host, "а тебе это нравится?", {
		replyTo: new Api.MessageReplyHeader({ replyToMsgId: guessId }),
	})
	assert.equal(await f.input(host, personal.message, { message: personal }), false)
	const next = f.message(botId, "Боря объясняет слово", {
		entities: [new Api.MessageEntityMentionName({ offset: 0, length: 4, userId: bigInt(player) })],
	})
	f.game.observe(next, chatId, botId)
	assert.equal(await f.input(host, "перебирай"), false)
	assert.ok(await f.input(player, "Когда ты ошибся и пытаешься это скрыть"))
	assert.deepEqual(f.sent, ["ёжик"])
})

it("keeps second-person definitions as clues and refuses to target an unrelated reply for repetition", async () => {
	const f = fixture()
	f.start()
	const clues = ["предмет, который у тебя под ногами", "как называется чувство когда тебе грустно"]
	const seen: string[] = []
	for (const text of clues)
		assert.ok(
			await f.input(host, text, {
				generate: async (hint) => {
					seen.push(hint)
					return ["ковёр"]
				},
			}),
		)
	assert.deepEqual(seen, clues)
	const message = f.message(player, "повтори", {
		replyTo: new Api.MessageReplyHeader({ replyToMsgId: 1 }),
	})
	assert.equal(await f.input(player, message.message, { message, staff: true }), false)
	assert.deepEqual(f.sent, ["ковёр"])
})

it("keeps focus and records clues addressed to Yuki", async () => {
	const f = fixture()
	f.start()
	const initial: string[] = []
	assert.equal(
		await f.input(host, clue, {
			generate: async (hint) => {
				initial.push(hint)
				return []
			},
		}),
		true,
	)
	assert.deepEqual(initial, [clue])
	assert.equal(f.game.focused(chatId), true)
	for (const [text, expected] of [
		["Юки, колючий зверёк", "колючий зверёк"],
		["Юки, подсказка: живёт в лесу", "живёт в лесу"],
		["Юки, подсказка про зверька", "про зверька"],
	] as const) {
		const seen: string[] = []
		assert.equal(
			await f.input(host, text, {
				generate: async (hint) => {
					seen.push(hint)
					return []
				},
			}),
			true,
			text,
		)
		assert.deepEqual(seen, [expected], text)
		assert.equal(f.game.focused(chatId), true, text)
	}
	const guess = f.message(player, "дикобраз")
	assert.equal(await f.input(player, guess.message, { message: guess }), true)
	const updates: string[] = []
	const history: string[] = []
	assert.equal(
		await f.input(host, "А ещё он сворачивается в клубок", {
			generate: async (hint, _previous, _count, _signal, clues) => {
				updates.push(hint)
				history.push(...(clues ?? []))
				return []
			},
		}),
		true,
	)
	assert.deepEqual(updates, ["А ещё он сворачивается в клубок"])
	assert.deepEqual(history, [clue, "колючий зверёк", "живёт в лесу", "про зверька"])
	assert.equal(f.game.focused(chatId), true)
})

it("still routes the host's addressed personal questions to chat", async () => {
	for (const text of ["Юки, помоги выбрать", "Юки, как дела?", "Юки, какой вариант?"]) {
		const f = fixture()
		f.start()
		await f.input(host, clue, { generate: async () => [] })
		assert.equal(f.game.focused(chatId), true)
		assert.equal(
			await f.input(host, text, {
				generate: async () => assert.fail("addressed personal text became a clue"),
			}),
			false,
			text,
		)
		assert.equal(f.game.focused(chatId), false, text)
		assert.equal(f.game.active(chatId), true, text)
	}
})

it("matches full FirstName LastName when binding starter and explainer roles", async () => {
	const hostProfile = { firstName: "Alpha", lastName: "Beta" }
	const f = fixture()
	const announce = f.message(
		host,
		"Юки сейчас я запущу бота и тебе нужно будет угадать слово по моим подсказкам",
		{},
		hostProfile,
	)
	await f.input(host, announce.message, { message: announce })
	f.game.observe(f.message(botId, "Alpha   BETA объясняет слово 🐊"), chatId, botId)
	assert.equal(f.game.active(chatId), true)
	const clues: string[] = []
	const clueMessage = f.message(host, clue, {}, hostProfile)
	assert.equal(
		await f.input(host, clueMessage.message, {
			message: clueMessage,
			generate: async (hint) => {
				clues.push(hint)
				return []
			},
		}),
		true,
	)
	assert.deepEqual(clues, [clue])

	const reply = fixture()
	const notice = reply.message(botId, "Alpha Beta объясняет слово 🐊")
	reply.game.observe(notice, chatId, botId)
	const other = reply.message(
		player,
		clue,
		{ replyTo: new Api.MessageReplyHeader({ replyToMsgId: notice.id }) },
		{ firstName: "Alpha", lastName: "Gamma" },
	)
	assert.equal(
		await reply.input(player, other.message, {
			message: other,
			generate: async () => assert.fail("a player with the same first name became the explainer"),
		}),
		false,
	)
	const hostReply = reply.message(
		host,
		clue,
		{ replyTo: new Api.MessageReplyHeader({ replyToMsgId: notice.id }) },
		{ firstName: "alpha", lastName: " BETA " },
	)
	const seen: string[] = []
	assert.equal(
		await reply.input(host, hostReply.message, {
			message: hostReply,
			generate: async (hint) => {
				seen.push(hint)
				return []
			},
		}),
		true,
	)
	assert.deepEqual(seen, [clue])

	const firstOnly = fixture()
	const firstNotice = firstOnly.message(botId, "Alpha объясняет слово 🐊")
	firstOnly.game.observe(firstNotice, chatId, botId)
	const fullSender = firstOnly.message(
		host,
		clue,
		{ replyTo: new Api.MessageReplyHeader({ replyToMsgId: firstNotice.id }) },
		{ firstName: "Alpha", lastName: "Beta" },
	)
	assert.equal(
		await firstOnly.input(host, fullSender.message, {
			message: fullSender,
			generate: async () => [],
		}),
		true,
	)

	const next = fixture()
	const first = next.message(botId, "Alpha объясняет слово 🐊", {
		entities: [new Api.MessageEntityMentionName({ offset: 0, length: 5, userId: bigInt(host) })],
	})
	next.game.observe(first, chatId, botId)
	const spoken = next.message(host, clue, {}, hostProfile)
	await next.input(host, spoken.message, { message: spoken, generate: async () => [] })
	next.win()
	next.game.observe(next.message(botId, "Alpha Beta объясняет слово 🐊"), chatId, botId)
	const following = next.message(host, "Он любит мёд", {}, hostProfile)
	assert.equal(
		await next.input(host, following.message, {
			message: following,
			generate: async () => [],
		}),
		true,
	)
})

it("keeps player guesses separate and ignores their side control during a live clue", async () => {
	const f = fixture()
	f.start()
	await f.input(host, clue, { generate: async () => [] })
	const pending = Promise.withResolvers<string[]>()
	const entered = Promise.withResolvers<AbortSignal>()
	const work = f.input(host, "А ещё он колючий", {
		generate: async (_hint, _previous, _count, signal) => {
			entered.resolve(signal)
			return pending.promise
		},
	})
	const signal = await entered.promise

	const guess = f.message(player, "дикобраз")
	assert.equal(await f.input(player, guess.message, { message: guess }), true)
	for (const text of [
		"перебирай",
		"угадай",
		"повтори",
		"стоп",
		"какие новости",
		"Юки, помоги выбрать",
	])
		assert.equal(await f.input(player, text), false, text)
	assert.equal(signal.aborted, false)
	assert.equal(f.game.active(chatId), true)
	assert.equal(f.game.focused(chatId), true)
	assert.deepEqual(f.sent, [])

	pending.resolve(["ёжик"])
	await work
	assert.deepEqual(f.sent, ["ёжик"])

	const hints: string[] = []
	const history: string[] = []
	const clarification = f.message(host, "Нет, это не он", {
		replyTo: new Api.MessageReplyHeader({ replyToMsgId: guess.id }),
	})
	assert.equal(
		await f.input(host, clarification.message, {
			message: clarification,
			generate: async (hint, _previous, _count, _signal, clues) => {
				hints.push(hint)
				history.push(...(clues ?? []))
				return []
			},
		}),
		true,
	)
	assert.deepEqual(hints, ["К слову дикобраз. Нет, это не он"])
	assert.deepEqual(history, [clue, "А ещё он колючий"])
	assert.equal(f.game.focused(chatId), true)
})

it("records player guesses sent as replies and uses them for related clarifications", async () => {
	const f = fixture()
	const notice = f.start()
	const clueMessage = f.message(host, clue)
	let receipt = 0
	assert.equal(
		await f.input(host, clueMessage.message, {
			message: clueMessage,
			generate: async () => ["ёжик"],
			send: async (word) => {
				f.sent.push(word)
				receipt = f.message("99", word).id
				return receipt
			},
		}),
		true,
	)
	const replyToClue = f.message(player, "морской ёж", {
		replyTo: new Api.MessageReplyHeader({ replyToMsgId: clueMessage.id }),
	})
	assert.equal(
		await f.input(player, replyToClue.message, {
			message: replyToClue,
			generate: async () => assert.fail("a player guess as a reply became a clue"),
		}),
		true,
	)
	const replyToAttempt = f.message(player, "дикобраз", {
		replyTo: new Api.MessageReplyHeader({ replyToMsgId: receipt }),
	})
	assert.equal(await f.input(player, replyToAttempt.message, { message: replyToAttempt }), true)
	const other = "23"
	const replyToGuess = f.message(other, "лиса", {
		replyTo: new Api.MessageReplyHeader({ replyToMsgId: replyToClue.id }),
	})
	assert.equal(await f.input(other, replyToGuess.message, { message: replyToGuess }), true)
	const replyToStart = f.message(other, "крот", {
		replyTo: new Api.MessageReplyHeader({ replyToMsgId: notice.id }),
	})
	assert.equal(await f.input(other, replyToStart.message, { message: replyToStart }), true)
	const strayTarget = f.message(player, "посторонняя реплика").id
	const unrelatedReply = f.message(other, "суслик", {
		replyTo: new Api.MessageReplyHeader({ replyToMsgId: strayTarget }),
	})
	assert.equal(await f.input(other, unrelatedReply.message, { message: unrelatedReply }), false)

	const hints: string[] = []
	const history: string[] = []
	const clarification = f.message(host, "Нет, это не он", {
		replyTo: new Api.MessageReplyHeader({ replyToMsgId: replyToClue.id }),
	})
	assert.equal(
		await f.input(host, clarification.message, {
			message: clarification,
			generate: async (hint, _previous, _count, _signal, clues) => {
				hints.push(hint)
				history.push(...(clues ?? []))
				return []
			},
		}),
		true,
	)
	assert.deepEqual(hints, ["К слову морской ёж. Нет, это не он"])
	assert.deepEqual(history, [clue])
	assert.deepEqual(f.sent, ["ёжик"])
})

it("lets ordinary short reactions through during a focused round and keeps real guesses", async () => {
	const f = fixture()
	f.start()
	await f.input(host, clue, { generate: async () => [] })
	assert.equal(f.game.focused(chatId), true)
	const ordinary: [string, number][] = []
	for (const text of ["согласен", "интересно", "понял", "смешно", "лол", "ага"]) {
		const m = f.message(player, text)
		ordinary.push([text, m.id])
		assert.equal(await f.input(player, m.message, { message: m }), false, text)
	}
	// None of the reactions was stored as a player guess: a host reply to one is unrelated.
	const notRelated = f.message(host, "Нет, это не он", {
		replyTo: new Api.MessageReplyHeader({ replyToMsgId: ordinary[0][1] }),
	})
	assert.equal(
		await f.input(host, notRelated.message, {
			message: notRelated,
			generate: async () => assert.fail("ordinary chat became a guess"),
		}),
		false,
	)
	// A real focused guess is still recorded and can be clarified by the host.
	const guess = f.message(player, "дикобраз")
	assert.equal(await f.input(player, guess.message, { message: guess }), true)
	const hints: string[] = []
	const clarification = f.message(host, "Нет, это не он", {
		replyTo: new Api.MessageReplyHeader({ replyToMsgId: guess.id }),
	})
	assert.equal(
		await f.input(host, clarification.message, {
			message: clarification,
			generate: async (hint) => {
				hints.push(hint)
				return []
			},
		}),
		true,
	)
	assert.deepEqual(hints, ["К слову дикобраз. Нет, это не он"])
})

it("records guesses addressed to Yuki and replies after focus expires, but ignores unrelated chat", async () => {
	const f = fixture()
	f.start()
	const clueMessage = f.message(host, clue)
	await f.input(host, clueMessage.message, { message: clueMessage, generate: async () => [] })
	f.advance(120_000)
	assert.equal(f.game.focused(chatId), false)
	assert.equal(await f.input(player, "дикобраз"), false)
	const addressed = f.message(player, "Юки, дикобраз")
	assert.equal(await f.input(player, addressed.message, { message: addressed }), true)
	const hints: string[] = []
	const clarification = f.message(host, "Нет, это не он", {
		replyTo: new Api.MessageReplyHeader({ replyToMsgId: addressed.id }),
	})
	assert.equal(
		await f.input(host, clarification.message, {
			message: clarification,
			generate: async (hint) => {
				hints.push(hint)
				return []
			},
		}),
		true,
	)
	assert.deepEqual(hints, ["К слову дикобраз. Нет, это не он"])
	const english = f.message(player, "Yuki, крот")
	assert.equal(await f.input(player, english.message, { message: english }), true)
	f.advance(120_000)
	assert.equal(f.game.focused(chatId), false)
	const reply = f.message(player, "ехидна", {
		replyTo: new Api.MessageReplyHeader({ replyToMsgId: clueMessage.id }),
	})
	assert.equal(await f.input(player, reply.message, { message: reply }), true)
	for (const text of [
		"Юки, помоги выбрать",
		"Юки, как дела",
		"Юки, согласен",
		"Юки, лол",
		"Юки, это дикобраз?",
	]) {
		assert.equal(await f.input(player, text), false, text)
	}
})

it("never consumes staff, group admins or command-authorized senders as player guesses", async () => {
	for (const kind of ["staff", "authorized", "admin"] as const) {
		const f = fixture()
		f.start()
		await f.input(host, clue, { generate: async () => [] })
		let checks = 0
		const overrides: Partial<Job> =
			kind === "staff"
				? { staff: true }
				: kind === "authorized"
					? { exemptFromGuess: true }
					: {
							isGroupAdmin: async () => {
								checks++
								return true
							},
						}
		const guess = f.message(player, "дикобраз")
		assert.equal(
			await f.input(player, guess.message, { message: guess, ...overrides }),
			false,
			`${kind}: guess`,
		)
		const warn = f.message(player, "варн")
		assert.equal(
			await f.input(player, warn.message, { message: warn, ...overrides }),
			false,
			`${kind}: warn`,
		)
		const addressed = f.message(player, "Юки, крот")
		assert.equal(
			await f.input(player, addressed.message, { message: addressed, ...overrides }),
			false,
			`${kind}: addressed`,
		)
		if (kind === "admin") assert.equal(checks, 1, "admin status is cached per sender")
		const reply = f.message(host, "Нет, это не он", {
			replyTo: new Api.MessageReplyHeader({ replyToMsgId: guess.id }),
		})
		assert.equal(
			await f.input(host, reply.message, {
				message: reply,
				generate: async () => assert.fail("privileged guess became related"),
			}),
			false,
			`${kind}: related`,
		)
		const normal = f.message(player, "ехидна")
		assert.equal(
			await f.input(player, normal.message, { message: normal }),
			true,
			`${kind}: normal guess`,
		)
	}
})

it("handles year and emoji clues", async () => {
	const f = fixture()
	f.start()
	const seen: string[] = []
	for (const text of ["В 2024 году зверёк с иголками 🦔", "🐊"]) {
		assert.equal(
			await f.input(host, text, {
				generate: async (hint) => {
					seen.push(hint)
					return []
				},
			}),
			true,
			text,
		)
		assert.equal(f.game.focused(chatId), true, text)
	}
	assert.deepEqual(seen, ["В 2024 году зверёк с иголками 🦔", "🐊"])
})
