import { setTimeout as wait } from "node:timers/promises"
import { Api } from "telegram"
import { isGroupChatAllowed, isGroupSenderAllowed, type PluginConfig } from "./config.js"
import { leaderButton, leaderButtonRequest } from "./crocodile-button.js"
import { CrocodileGame, type CrocodileRound, shouldHandleGuess } from "./crocodile-game.js"
import { localReplyId } from "./inbound-turns.js"
import { isQuestion } from "./questions.js"

export function gameBot(config: PluginConfig, chatId: string) {
	const g = config.groups[chatId]
	const id = g?.crocodileBotId
	if (
		/^-100[1-9]\d*$/u.test(chatId) &&
		Object.hasOwn(config.groups, chatId) &&
		g?.crocodileEnabled === true &&
		typeof id === "string" &&
		/^[1-9]\d*$/u.test(id) &&
		isGroupChatAllowed(config, chatId) &&
		isGroupSenderAllowed(config, chatId, id)
	)
		return id
}

type Player = { id: string; name: string; at: number }
type GameTurn = {
	round: CrocodileRound
	host?: string
	hostName?: string
	hints: { id: number; text: string }[]
	players: Set<string>
	playerGuesses: Map<number, string>
	attempts: Map<number, string>
	repeated: Set<string>
	last: number
	focusedAt?: number
	guessExempt?: Map<string, boolean>
	pending?: AbortController
	sentAt?: number
	budget: number
}
type Room = {
	boundary: number
	starter?: Player
	previous?: Player
	turn?: GameTurn
	offer?: { id: number; at: number; players: Set<string>; data: Buffer; used: boolean }
	closed?: { at: number; words: Set<string> }
}
type Job = {
	chatId: string
	botId: string
	selfId: string
	message: Api.Message
	staff: boolean
	/** Command-authorized senders are never captured as player guesses. */
	exemptFromGuess?: boolean
	/** Optional live check for Telegram group admins, called only for guess candidates. */
	isGroupAdmin?: () => Promise<boolean>
	signal: AbortSignal
	permitted: (click: boolean) => boolean
	generate: (
		hint: string,
		previous: string[],
		count: number,
		signal: AbortSignal,
		history: string[],
	) => Promise<string[]>
	send: (word: string, signal: AbortSignal) => Promise<number | undefined>
	press: (
		messageId: number,
		data: Buffer,
		current: () => boolean,
	) => Promise<"sent" | "uncertain" | "unavailable">
}
const again = /^(?:юки[ ,]+)?(?:угадай|угадывай|попробуй угадать)[.! ]*$/iu
export function announcesGame(text: string) {
	return (
		/^(?:юки|yuki)[ ,!]+(?:сейчас |щас )?я (?:запущу|запускаю) (?:бота|крокодила)(?=[ ,.!]|$)/iu.test(
			text.trim(),
		) &&
		/угада(?:ть|й|ешь|йка)|угадыва/iu.test(text) &&
		/моим подсказкам/iu.test(text)
	)
}
const more =
	/^(?:юки[ ,]+)?(?:перебирай(?: (?:другие )?(?:слова|варианты))?(?: пока бот крокодил не скажет,? что ты угадала)?|(?:слова|варианты) перебирай|ещ[её] (?:подумай|варианты|попробуй)|давай (?:ещ[её]|дальше)|попробуй ещ[её]|перечитай)[.! ]*$/iu
const repeat =
	/^(?:юки[ ,]+)?(?:не (?:реплаем|ответом)|без (?:реплая|ответа)|напиши ещ[её] раз(?: но нормально)?|повтори(?: (?:слово|без реплая|отдельно))?)[.! ]*$/iu
const stop =
	/^(?:юки[ ,]+)?(?:стоп(?: игра)?|остановись|хватит (?:перебирать|играть|угадывать)|не (?:угадывай|перебирай)|перестань играть)[.! ]*$/iu
const side =
	/^(?:о|ну|да|не|нет|ура|ух ты|пон|поняла|ждемс?|класс|куратор|ты знаешь|давай|спасибо|аллилуйя|ты права|[ах]+|это будет круто|я гений|я сама умность|юки я верю в тебя|я поэтому и сказала перебирай)[.!? ]*$/iu
const unrelated =
	/^(?:юки|yuki)(?:$|[ ,!?])|(?:права? нет|нет прав|в личке|подар(?:ок|ки)|в лс|ты мне|я тебя|почему ты|что с тобой|я хотела тебе|нажми|перешли|забань|замуть|запомни|отключи|ты мне нравишься)/iu
// A native round can remain open for 15 minutes after everyone has moved on.
// Treat unthreaded chat as part of it only while there is recent game activity.
const focusMs = 120_000
const personal =
	/(?:^|[^\p{L}])(?:по[ -]твоему|на твой взгляд|тебе|тебя|с тобой|ты (?:думаешь|любишь|помнишь|забудешь|видела|смотрела|играла|хочешь)|тво[йяиёе] любим\p{L}*|мне (?:грустно|обидно|страшно|жаль)|(?:что|как) (?:дела|жизнь)|можешь|расскажи|посоветуй|порекомендуй|помоги|давай (?:сменим тему|поговорим)|(?:доброе утро|добрый (?:день|вечер)|спокойной ночи|хорошего (?:дня|вечера)))(?!\p{L})/iu
// A hypothetical "you" in a definition is not a question about Yuki.
const definition =
	/^(?:как называется (?:то|предмет|ситуация|чувство|вещь|человек|процесс|состояние)|(?:предмет|вещь|штука|человек|то|тот|та|место|состояние|чувство|ситуация)[, ]+(?:что|где|чем|когда|кто|котор\p{L}*))(?!\p{L})/iu
const resumeClue =
	/^(?:а |нет[, ]+|это )?(?:подсказк[аи]|загаданное слово|слово (?:состоит|из|начинается|заканчивается|связано)|(?:другая|другую) форм[ау]|(?:в )?(?:единственн|множественн)\p{L}* числ\p{L}*|синоним|антоним|(?:возвращаемся|верн[её]мся) к (?:игре|крокодилу))(?!\p{L})/iu
const explicitPlay =
	/^(?:юки[ ,]+)?(?:перебирай|(?:слова|варианты) перебирай|угадай|угадывай|попробуй угадать|повтори слово|стоп игра|хватит (?:перебирать|играть|угадывать)|не (?:угадывай|перебирай)|перестань играть)(?!\p{L})/iu
const directedClue = /^(?:юки|yuki)[ ,!]+(?:угадай(?: слово)?|подсказка)[, :!]+(.+)$/isu
const addressedHint = /^(?:юки|yuki)[ ,!]+(.+)$/isu
const addressPrefix = /^(?:юки|yuki)[\s,!:.]+(.+)$/isu
const guessShape = /^[а-яё-]{3,40}(?: [а-яё-]{2,32})?$/iu
const guessStop =
	/(?:^| )(?:привет|пока|спасибо|прости|как|кто|почему|где|мне|тут|будет|я|он|она|ты|вы|они|это|так|все|да|нет|ладно|точно|нормально|понятно|окей|хорошо|подожди|стоп|смотри)(?: |$)/iu
// A single reaction or moderation word during a round is ordinary chat, not a
// guess; it must reach the model instead of being stored as a player answer.
const ambiguousGuess =
	/^(?:ага|угу|ясно|понятно|понял|поняла|интересно|смешно|согласен|согласна|лол|рофл|кринж|прикольно|забавно|круто|класс|классно|странно|верно|правильно|неправильно|может|наверное|конечно|реально|правда|хаха|хах|хм|ого|вау|жаль|обидно|страшно|жесть|капец|топ|имба|ок|окей|хорошо|ладно|точно|нормально|да|нет|варн|бан|мут|спасибо|привет|пока|прости|хз|не знаю|без понятия|не уверен|не уверена)$/iu
function inFocus(turn: GameTurn, now: number) {
	return turn.focusedAt !== undefined && now >= turn.focusedAt && now - turn.focusedAt < focusMs
}
const norm = (word: string) => word.toLowerCase().replaceAll("ё", "е").trim()
function guessCandidate(turn: GameTurn, text: string) {
	if (!turn.hints.length || isQuestion(text) || !guessShape.test(text)) return
	if (guessStop.test(text) || side.test(text) || unrelated.test(text)) return
	if (ambiguousGuess.test(norm(text)) || !shouldHandleGuess(text)) return
	return text
}
function addressedGuessCandidate(turn: GameTurn, text: string) {
	const rest = addressPrefix.exec(text)?.[1]?.trim()
	if (!rest) return
	if (more.test(rest) || again.test(rest) || repeat.test(rest) || stop.test(rest)) return
	if (personal.test(rest) && !definition.test(rest)) return
	return guessCandidate(turn, rest)
}
function plain(m: Api.Message, chatId: string, now: number) {
	const rawDate = (m as unknown as { date?: unknown }).date
	const messageTime =
		typeof rawDate === "number"
			? rawDate * 1000
			: rawDate instanceof Date
				? rawDate.getTime()
				: Number.NaN
	return (
		m instanceof Api.Message &&
		m.peerId instanceof Api.PeerChannel &&
		`-100${m.peerId.channelId}` === chatId &&
		String(m.chatId) === chatId &&
		m.fromId instanceof Api.PeerUser &&
		m.sender instanceof Api.User &&
		!m.sender.deleted &&
		String(m.sender.id) === String(m.fromId.userId) &&
		String(m.senderId) === String(m.sender.id) &&
		Number.isSafeInteger(m.id) &&
		m.id > 0 &&
		!m.out &&
		!m.post &&
		!m.fwdFrom &&
		!m.viaBotId &&
		!m.fromScheduled &&
		!m.groupedId &&
		!m.replyTo?.forumTopic &&
		!m.replyTo?.replyToPeerId &&
		!m.replyTo?.replyFrom &&
		!m.replyTo?.quoteText &&
		!m.replyTo?.quote &&
		!m.replyTo?.replyToScheduled &&
		!(m.replyTo instanceof Api.MessageReplyStoryHeader) &&
		Number.isFinite(messageTime) &&
		Math.abs(messageTime - now) <= 60_000
	)
}
function fullName(user: Api.User) {
	return [user.firstName, user.lastName]
		.map((part) => part?.trim())
		.filter((part): part is string => !!part)
		.join(" ")
}
function gameName(a: string, b: string) {
	const normalizeName = (value: string) =>
		value
			.normalize("NFKC")
			.trim()
			.toLocaleLowerCase("ru-RU")
			.replace(/[\u200b\u200c\u200d]/gu, "")
			.replace(/\s+/gu, " ")
	if (!a || !b) return false
	const actual = normalizeName(a)
	const expected = normalizeName(b)
	return actual === expected || (!expected.includes(" ") && actual.split(" ", 1)[0] === expected)
}
export class LiveCrocodile {
	private readonly rooms = new Map<string, Room>()
	private readonly game: CrocodileGame
	constructor(
		private readonly now: () => number = Date.now,
		private readonly sleep = (ms: number, signal: AbortSignal) => wait(ms, undefined, { signal }),
	) {
		this.game = new CrocodileGame(now)
	}
	reset() {
		this.game.invalidate()
		this.rooms.clear()
	}
	private room(chatId: string) {
		const r = this.rooms.get(chatId) ?? { boundary: 0 }
		this.rooms.set(chatId, r)
		return r
	}
	private recordGuess(t: GameTurn, messageId: number, sender: string, text: string) {
		t.playerGuesses.set(messageId, text)
		if (t.playerGuesses.size > 32) t.playerGuesses.delete(t.playerGuesses.keys().next().value!)
		if (t.players.size < 128) t.players.add(sender)
	}
	// Staff, command-authorized senders and Telegram group admins must never be
	// consumed as player guesses; their messages stay on the normal chat path.
	private async privilegedGuess(sender: string, t: GameTurn, p: Job) {
		if (p.staff || p.exemptFromGuess) return true
		if (!p.isGroupAdmin) return false
		const cached = t.guessExempt?.get(sender)
		if (cached !== undefined) return cached
		let exempt = true
		try {
			exempt = (await p.isGroupAdmin()) === true
		} catch {}
		if (!t.guessExempt) t.guessExempt = new Map()
		t.guessExempt.set(sender, exempt)
		return exempt
	}
	observe(m: Api.Message, chatId: string, botId: string) {
		if (
			!plain(m, chatId, this.now()) ||
			String(m.senderId) !== botId ||
			!m.sender ||
			!(m.sender instanceof Api.User) ||
			!m.sender.bot
		)
			return
		const r = this.room(chatId)
		if (m.id <= r.boundary || !this.game.observeBot(m)) return
		r.boundary = m.id
		const old = r.turn
		r.turn = undefined
		r.offer = undefined
		if (old?.host)
			r.previous = {
				id: old.host,
				name: old.hostName ?? old.round.explainer,
				at: this.now(),
			}
		const round = this.game.getRound(chatId)
		if (round) {
			const player = [r.starter, r.previous].find(
				(x) => x && this.now() - x.at < 180000 && gameName(x.name, round.explainer),
			)
			const host = round.explainerId ?? player?.id
			r.starter = undefined
			r.turn = {
				round,
				host,
				hostName: player && player.id === host ? player.name : round.explainer,
				hints: [],
				players: new Set(host ? [host] : []),
				playerGuesses: new Map(),
				attempts: new Map(),
				repeated: new Set(),
				last: m.id,
				focusedAt: round.startedAt,
				budget: 16,
			}
		} else {
			const word = m.message
				.split(/отгадал(?:\(а\)|а)? слово[ :]+/iu)
				.at(-1)
				?.match(/^[а-яё-]+/iu)?.[0]
			r.closed = {
				at: this.now(),
				words: new Set([...(old?.round.guesses ?? []), ...(word ? [word] : [])].map(norm)),
			}
			const data = leaderButton(m, chatId, botId)
			if (data && old && this.now() - old.round.startedAt < 900_000)
				r.offer = { id: m.id, at: this.now(), players: old.players, data, used: false }
		}
	}
	active(chatId: string) {
		return this.game.isActive(chatId)
	}
	focused(chatId: string) {
		const turn = this.rooms.get(chatId)?.turn
		return !!turn && this.game.isActive(chatId, turn.round) && inFocus(turn, this.now())
	}
	// A normal reply can outlive its original turn while the user is typing.
	// Suppress only an actual, standalone duplicate on that path.
	duplicate(chatId: string, text: string) {
		const r = this.rooms.get(chatId)
		if (!r || !/^[а-яё-]{1,48}[.!?]?$/iu.test(text.trim())) return false
		const word = norm(text).replace(/[.!?]$/u, "")
		return (
			!!(r.closed && this.now() - r.closed.at < 45000 && r.closed.words.has(word)) ||
			!!(this.focused(chatId) && r.turn && [...r.turn.round.guesses].some((w) => norm(w) === word))
		)
	}
	// Keep generic account tools from starting a second, independent guessing loop.
	blocksTool(chatId: string, text: string) {
		const r = this.rooms.get(chatId)
		if (!r || !/^[а-яё-]{1,48}[.!?]?$/iu.test(text.trim())) return false
		const word = norm(text).replace(/[.!?]$/u, "")
		return (
			this.duplicate(chatId, text) ||
			(this.focused(chatId) &&
				!!r.turn?.hints.length &&
				!side.test(word) &&
				!/^(?:привет|пока|спасибо|ок|варн|забанен|удалила)$/u.test(word))
		)
	}
	async handle(p: Job): Promise<boolean> {
		const { chatId, message: m, signal } = p
		if (
			!plain(m, chatId, this.now()) ||
			!(m.sender instanceof Api.User) ||
			m.sender.bot ||
			String(m.senderId) === p.botId ||
			String(m.senderId) === p.selfId ||
			m.media ||
			!p.permitted(false)
		)
			return false
		const sender = String(m.senderId),
			text = m.message?.trim() ?? "",
			reply = localReplyId(m)
		if (!text) return false
		const r = this.room(chatId)
		const announced = announcesGame(text)
		if (announced || /^\/start@Crocodile_Game_Bot$/iu.test(text)) {
			if (
				!reply &&
				m.id > r.boundary &&
				!m.entities?.some((x) => x instanceof Api.MessageEntityBlockquote)
			)
				r.starter = { id: sender, name: fullName(m.sender), at: this.now() }
			return !announced
		}
		if (leaderButtonRequest(text)) {
			const o = r.offer
			if (
				!o ||
				o.used ||
				m.id <= o.id ||
				!p.permitted(true) ||
				!o.players.has(sender) ||
				m.entities?.some((x) => x instanceof Api.MessageEntityBlockquote)
			)
				return true
			const current = () =>
				!signal.aborted &&
				r.offer === o &&
				r.boundary === o.id &&
				this.now() - o.at < 120_000 &&
				p.permitted(true)
			if (!current()) return true
			o.used = true
			const result = await p.press(o.id, o.data, current)
			if (result !== "sent" && current())
				await p.send(
					result === "uncertain"
						? "не вижу подтверждения от бота, второй раз не жму"
						: "эта кнопка уже недоступна",
					signal,
				)
			return true
		}
		const t = r.turn
		if (!t || !this.game.isActive(chatId, t.round) || m.id <= r.boundary) return false
		// Unlinked notices may follow the native start command. A first clue
		// explicitly replying to the notice can also bind its author for this round.
		if (
			!t.host &&
			reply === t.round.startMessageId &&
			gameName(fullName(m.sender), t.round.explainer)
		) {
			t.host = sender
			t.hostName = fullName(m.sender)
		}
		const host = sender === t.host
		if (host) t.hostName = fullName(m.sender)
		const related =
			reply === t.round.startMessageId ||
			!!(
				reply &&
				(t.attempts.has(reply) || t.hints.some((x) => x.id === reply) || t.playerGuesses.has(reply))
			)
		const control = more.test(text) || again.test(text) || repeat.test(text) || stop.test(text)
		if (reply && !related && !(control && p.staff && (explicitPlay.test(text) || stop.test(text))))
			return false
		const directed = host ? directedClue.exec(text)?.[1]?.trim() : undefined
		const addressedText = !directed && host ? addressedHint.exec(text)?.[1]?.trim() : undefined
		const addressedClue =
			addressedText &&
			!control &&
			!isQuestion(addressedText) &&
			!side.test(addressedText) &&
			!(personal.test(addressedText) && !definition.test(addressedText)) &&
			!unrelated.test(addressedText) &&
			shouldHandleGuess(addressedText)
				? addressedText
				: undefined
		const addressedGuess = host ? undefined : addressedGuessCandidate(t, text)
		const clue = directed ?? addressedClue ?? text
		const explicitClue = host && (!!directed || resumeClue.test(text))
		if (
			!related &&
			!explicitClue &&
			!inFocus(t, this.now()) &&
			!addressedGuess &&
			!(control && (explicitPlay.test(text) || stop.test(text)))
		)
			return false
		// An explicit guess addressed to Yuki is tied to the game even after the
		// focus window; everyone else's addressed text still reaches normal chat.
		if (!host && addressedGuess && !(await this.privilegedGuess(sender, t, p))) {
			this.recordGuess(t, m.id, sender, addressedGuess)
			return true
		}
		// The host may start a conversation before the bot closes the round. Let
		// that reach the normal queue, including questions without a question mark.
		// Another participant speaking on the side must not cancel an ongoing guess.
		if (
			!control &&
			!explicitClue &&
			!addressedClue &&
			!side.test(text) &&
			((personal.test(text) && !definition.test(text)) ||
				(!related && m.mentioned) ||
				unrelated.test(text))
		) {
			if (host && m.id > t.last) {
				t.last = m.id
				t.focusedAt = undefined
				t.pending?.abort()
			}
			return false
		}
		if (!host) {
			const guess =
				!control && (related || inFocus(t, this.now())) ? guessCandidate(t, text) : undefined
			if (guess && !(await this.privilegedGuess(sender, t, p))) {
				this.recordGuess(t, m.id, sender, guess)
				return true
			}
			if (!control || !p.staff) return false
		}
		if (!host && !p.staff && !related && !t.players.has(sender)) return false
		if (t.players.size < 128) t.players.add(sender)
		if (m.id <= t.last) return true
		if (stop.test(text)) {
			this.game.invalidate(chatId)
			r.turn = undefined
			return true
		}
		if (!control && !shouldHandleGuess(clue)) return false
		if (side.test(text)) return true
		if (!p.selfId || t.host === p.selfId || !t.host) return false
		if (!control && text.length < 3 && !/\p{Extended_Pictographic}/u.test(text)) return true
		const prior = reply ? t.attempts.get(reply) : undefined
		const referred = prior ?? (reply ? t.playerGuesses.get(reply) : undefined)
		const retry = repeat.test(text)
		const many = more.test(text)
		if (control && !t.hints.length) return true
		const word = retry ? (prior ?? [...t.attempts.values()].at(-1)) : undefined
		if (retry && (!word || t.repeated.has(norm(word)))) return true
		t.last = m.id
		t.focusedAt = this.now()
		t.pending?.abort()
		const pending = new AbortController()
		t.pending = pending
		const run = AbortSignal.any([
			signal,
			pending.signal,
			t.round.signal,
			AbortSignal.timeout(42000),
		])
		const current = () =>
			!run.aborted &&
			r.turn === t &&
			t.pending === pending &&
			this.game.isActive(chatId, t.round) &&
			p.permitted(false)
		const hints = t.hints.map((x) => x.text)
		const ref = t.hints.find((x) => x.id === reply)
		const hint =
			many || again.test(text)
				? (ref?.text ?? hints.at(-1)!)
				: referred
					? `К слову ${referred}. ${clue}`.slice(0, 300)
					: clue
		if (!control) {
			t.hints.push({ id: m.id, text: hint })
			if (t.hints.length > 8) t.hints.shift()
		}
		if (t.budget <= 0) return true
		try {
			await this.sleep(750, run)
			if (!current()) return true
			const count = many ? 3 : 1
			const words = word ? [word] : await p.generate(hint, [...t.round.guesses], count, run, hints)
			for (const candidate of words.slice(0, count)) {
				if (!current() || t.budget <= 0) break
				const gap = t.sentAt === undefined ? 0 : Math.max(0, t.sentAt + 4100 - this.now())
				if (gap > 0) await this.sleep(gap, run)
				if (!current()) break
				if (word) t.repeated.add(norm(word))
				else if (!this.game.markGuess(chatId, candidate, t.round)) continue
				t.budget--
				t.sentAt = this.now()
				const receipt = await p.send(candidate, run)
				if (!receipt || !Number.isSafeInteger(receipt)) break
				t.sentAt = this.now()
				t.attempts.set(receipt, candidate)
			}
		} catch (error) {
			if (!run.aborted) throw error
		}
		return true
	}
}
