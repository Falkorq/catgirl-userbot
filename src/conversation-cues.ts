import { createHash } from "node:crypto"
import { isQuestion } from "./questions.js"

const fragment =
	/^(?:(?:а|ну|и|так)[, ]+){0,2}(?:(?:в|на|из|у|с|про|о|к|за|по) )?(?:каки[ехм]|како(?:й|м|е|го|му)|какая|какую|котор(?:ый|ая|ые|ых|ую)|кто|что|кого|кому|чем|где|когда)(?: (?:именно|ещ[её]|из них))?[ ?!.…]*$/iu

// Never insert a previous message into the system prompt. The gateway may
// supply a snapshot of the bubble actually visible when this turn arrived.
export function ambiguousFollowupPrompt(text: string, visibleAnswer?: string): string | undefined {
	if (text.length > 60 || /[\r\n]/u.test(text) || !fragment.test(text.trim())) return
	const visible = visibleAnswer?.trim()
	const groups =
		visible &&
		/(?:^|[^\p{L}])(?:групп(?:ах|ы|е|у|ой|а)?|чат(?:ах|ы|е|а|ов)?)(?!\p{L})/iu.test(visible)
	const competing =
		visible &&
		/(?:геро(?:и|ев|ях)|персонаж|аниме|интерес|люблю|игр[аыеу]|кот[ыа]|[\r\n])/iu.test(visible)
	const source = visible
		? "Собеседник уточняет уже видимую ему часть ответа. Более поздние сообщения не могли быть поводом для этого вопроса."
		: "Сверь короткое уточнение с предыдущим обменом в этой беседе."
	return [
		source,
		groups && !competing && /каки[ехм]/iu.test(text)
			? "В этой части ответа речь о группах. Не перечисляй чужие чаты или их участников и не придумывай названия."
			: "Если возможны разные темы и нет явной привязки, коротко переспроси, что имелось в виду. При однозначной связи ответь сразу.",
	].join(" ")
}

/** A request for a deliverable must finish, even if a clarification arrives. */
export function canInterruptAside(request: string, answer: string) {
	return (
		request.length <= 220 &&
		answer.length <= 600 &&
		!/(?:напиши|составь|сделай|расскажи подробно|объясни|разбери|инструкци|пришли|переведи|скопируй|дослов|цитир|реши |список|пошагов|продолжи|проверь|найди|сравни|отч[её]т|задани|задач|пример|(?<!\p{L})код|скрипт|программ|формат|строго|текст для|отправь|перешли|покажи|посмотри|повтори|сгенерируй|выполни|сохрани|скачай|подготовь|запиши|сценарий|markdown|json|yaml|write |send |translate |solve )/iu.test(
			request,
		) &&
		!/[\x60<>{}\\]|https?:\/\/|(?:^|\n)\s*(?:[>*+#•-]|\d+[.)]\s)/iu.test(answer) &&
		!/[\x60]|https?:\/\//iu.test(request)
	)
}

type Room = { chatId: string; threadId?: number }
type Speaker = Room & { senderId: string }
type Streak = { at: number; incoming?: number }
type Answer = {
	at: number
	answerHash: string
	receipt: number
	echoes: Map<string, Streak>
}

const ttl = 120_000
const hash = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 32)
const roomKey = (s: Room) => hash(JSON.stringify([s.chatId, s.threadId]))
const validId = (id: number) => Number.isSafeInteger(id) && id > 0

/** Compare the words of one delivered bubble, ignoring cosmetic formatting. */
export function cueHash(text: string): string {
	const value = text
		.normalize("NFKC")
		.toLowerCase()
		.replace(/ё/g, "е")
		.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
		.trim()
		.replace(/[.!… ]+$/u, "")
	return value ? hash(value) : ""
}

const ordinaryEchoWord =
	/^(?:привет|приветик|приветствую|здравствуй|здравствуйте|здарова|хай|доброе|добрый|утро|день|вечер|ночи|всем|как|дела|делишки|жизнь|настроение|твои|у|тебя|да|ага|угу|ок|окей|окэй|хорошо|ладно|спасибо|спс|благодарю|большое|огромное|тебе|вам|и|а|ну|понял|поняла|понятно|ясно|принял|приняла|согласен|согласна|конечно|нет|не|за|что|пожалуйста|hi|hello|hey|ok|okay|yes|yeah|yep|no|nope|thanks|thank|you|thx|sure|alright|cool)$/iu

/** Ordinary short greetings and acknowledgements are not playful mimicry. */
function ordinaryEcho(text: string): boolean {
	const words = text
		.normalize("NFKC")
		.toLowerCase()
		.replace(/ё/g, "е")
		.replace(/[^\p{L}\p{N}]+/gu, " ")
		.trim()
		.split(" ")
		.filter(Boolean)
	return words.length > 0 && words.length <= 4 && words.every((word) => ordinaryEchoWord.test(word))
}

const request =
	/^(?:(?:юки|yuki|пожалуйста)[ ,!]+)*(?:скажи|ответь|покажи|помоги|можешь|давай|повтори|объясни|расскажи|сделай|проверь|посмотри|запомни|забудь|найди|удали|забань|варни|замуть)(?!\p{L})/iu

/** Per gateway account. Only hashed group, speaker and answer keys survive a turn. */
export function createConversationCues(now = Date.now) {
	const rooms = new Map<string, Answer>()
	const fresh = (at: number, t: number) => t >= at && t - at < ttl
	function clear(scope: Room) {
		rooms.delete(roomKey(scope))
	}
	function rememberAnswer(
		scope: Room & { senderId?: string },
		cue: { answerHash: string; receipt: number; incoming?: number },
	) {
		if (!scope.chatId.startsWith("-") || !validId(cue.receipt)) return
		const key = roomKey(scope)
		const previous = rooms.get(key)
		if (previous && previous.receipt >= cue.receipt) return
		rooms.delete(key)
		if (!/^[a-f0-9]{32}$/u.test(cue.answerHash)) return
		const t = now()
		const echoes = new Map<string, Streak>()
		// A new playful answer changes the text being copied. Carry the streak
		// only for the speaker whose echo prompted that particular answer.
		if (scope.senderId && previous && fresh(previous.at, t)) {
			const speaker = hash(scope.senderId)
			const streak = previous.echoes.get(speaker)
			if (
				streak &&
				fresh(streak.at, t) &&
				(cue.incoming === undefined || cue.incoming === streak.incoming)
			)
				echoes.set(speaker, streak)
		}
		rooms.set(key, { at: t, receipt: cue.receipt, answerHash: cue.answerHash, echoes })
		if (rooms.size > 128) rooms.delete(rooms.keys().next().value!)
	}

	function observeEcho(
		scope: Speaker,
		text: string,
		options: {
			replyToYuki?: boolean
			hasRequest?: boolean
			incoming?: number
			parentId?: number
		} = {},
	): "none" | "playful" | "quiet" {
		if (!scope.chatId.startsWith("-") || !scope.senderId) return "none"
		const room = rooms.get(roomKey(scope))
		if (!room) return "none"
		const t = now()
		if (!fresh(room.at, t)) {
			clear(scope)
			return "none"
		}
		const speaker = hash(scope.senderId)
		const last = room.echoes.get(speaker)
		const { incoming, parentId } = options
		if (incoming !== undefined) {
			if (
				!validId(incoming) ||
				incoming <= room.receipt ||
				(last?.incoming && incoming <= last.incoming)
			)
				return "none"
		}
		if (
			options.replyToYuki === false ||
			options.hasRequest ||
			(parentId !== undefined && parentId !== room.receipt) ||
			!text.trim() ||
			text.length > 500 ||
			/[?？]|^\s*[>/«“"]/u.test(text) ||
			isQuestion(text) ||
			request.test(text.trim()) ||
			cueHash(text) !== room.answerHash ||
			ordinaryEcho(text)
		) {
			room.echoes.delete(speaker)
			return "none"
		}
		const quiet = !!last && fresh(last.at, t)
		room.echoes.delete(speaker)
		room.echoes.set(speaker, { at: t, incoming })
		if (room.echoes.size > 32) room.echoes.delete(room.echoes.keys().next().value!)
		return quiet ? "quiet" : "playful"
	}
	return { rememberAnswer, observeEcho, clear }
}
