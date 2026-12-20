import { Api } from "telegram"

import { batchKey, localReplyId } from "./inbound-turns.js"
import { isQuestion } from "./questions.js"

// Recognize only standalone chat openers typed with the wrong keyboard layout.
// Never transliterate a filename, a longer message or the user's actual input.
const keyboard = "qwertyuiop[]asdfghjkl;'zxcvbnm,."
const russian = "йцукенгшщзхъфывапролджэячсмитьбю"
function mistypedOpener(text: string): string | undefined {
	if (!/^[.>a-z]{3,9}$/iu.test(text)) return
	const word = Array.from(
		text.toLowerCase().replace(">", "."),
		(key) => russian[keyboard.indexOf(key)],
	).join("")
	return /^(?:юки{1,3}|прив|привет|слушай|смотри|кстати|погоди|короче|мяу)$/u.test(word)
		? word
		: undefined
}
const interjection = /^(?:ой{1,3}|упс|опс)[!.…]{0,3}$/iu
const unfinished = /^(?:слушай|смотри|кстати|короче|ща|щас|сек|а еще|а ещё)[,…]?$/iu

// A reply to somebody else may end with a typo in Yuki's name. Telegram
// delivers the correction outside the reply, often in another debounce batch.
// Retain the shape of the preceding turn, never its body or quoted content.
export function createNameCorrectionTracker() {
	const recent = new Map<string, { sender: string; at: number; hesitated: boolean }>()
	return (topic: string, sender: string, message: Api.Message, at: number): boolean => {
		const last = recent.get(topic)
		recent.delete(topic)
		if (message.fwdFrom || message.media || message.groupedId || message.entities?.length)
			return false
		const text = message.message?.trim() ?? ""
		if (!text || text.startsWith("/") || text.startsWith(">")) return false
		if (
			last &&
			last.sender === sender &&
			at >= last.at &&
			at - last.at < 15_000 &&
			!localReplyId(message) &&
			!message.replyTo?.replyToPeerId
		) {
			if (interjection.test(text)) {
				recent.set(topic, { ...last, hesitated: true })
				return false
			}
			if (
				(last.hesitated && /^юки[*.!]*$/iu.test(text)) ||
				/^(?:(?:ой|упс|опс)[,!. ]+\*?юки[*.!]*|\*юки|юки\*)$/iu.test(text)
			)
				return true
		}
		if (/\p{L}.*\s(?:юи|юик|юкии|yui)[.!…]*$/iu.test(text)) {
			recent.set(topic, { sender, at, hesitated: false })
			if (recent.size > 128) recent.delete(recent.keys().next().value!)
		}
		return false
	}
}

function plainText(message?: Api.Message, sameParent = false, linkedPost = false): string {
	if (
		!message ||
		(message.media && !(linkedPost && message.media instanceof Api.MessageMediaWebPage)) ||
		message.groupedId ||
		message.fwdFrom ||
		(message.replyTo &&
			((!sameParent && (!message.replyTo.forumTopic || localReplyId(message))) ||
				message.replyTo.replyToPeerId ||
				message.replyTo.quoteText)) ||
		message.viaBotId
	)
		return ""
	if (
		message.entities?.some(
			(e) =>
				!linkedPost ||
				!(e instanceof Api.MessageEntityUrl || e instanceof Api.MessageEntityTextUrl),
		)
	)
		return ""
	return message.message?.trim() ?? ""
}

const call = /^(?:юки{1,3}|yuki)[,…! ]*$/iu
const checkIn =
	/^(?:(?:ну|а) )?как (?:дела|жизнь|настроение|самочувствие|ты|у (?:тебя|тя)(?: дела)?)$/iu
const tail = /^(?:твои|тво[её]|у тебя|у тя|сама)[?!. )]*$/iu
const withoutCall = (s: string) => s.replace(/^(?:юки{1,3}|yuki)[, !]+/iu, "")

// Conversational fragments need time for their object or dependent clause.
// Keep the raw messages intact. A closed short thought gets the usual delay.
const leadIn =
	/^(?:(?:ну|а|и|так|слушай|смотри|короче|кстати)[, ]+){0,2}(?:(?:я )?(?:тут )?(?:подумал[а]?|хотел[а]? (?:бы )?(?:тебе |у тебя )?(?:спросить|сказать|показать|уточнить)|хочу (?:спросить|сказать|показать|уточнить))|(?:ты )?(?:можешь|знаешь что|не помнишь|помнишь|не знаешь)(?: мне)?|у меня (?:тут )?(?:вопрос|такая тема|есть идея|вот что)|как (?:ты )?думаешь|дело в том|если честно|мне кажется|в общем|вот (?:смотри|что)|я (?:тут|просто|в итоге|насч[её]т))[,.:…]?$/iu
const dangling =
	/(?:^|\s)(?:дело в том что|потому что|так как|в том смысле что|я имею в виду|мне (?:нравится|интересно)|если бы|а если|вот если|хочу чтобы|скажи пожалуйста|расскажи (?:мне )?(?:о|про)|как насч[её]т|вместо того чтобы|чтобы|насч[её]т|по поводу|например|котор(?:ый|ые|ая|ое)|про|для|из-за|но|или)[,:…]?$/iu
const separateTopic =
	/^(?:(?:а|и|ну) )?(?:другой вопрос|ещ[её] (?:один )?вопрос|о другом|смени(?:м)? тему|теперь о другом|кстати)(?!\p{L})/iu
const requestStart =
	/^(?:(?:а|и|ну|пожалуйста)[, ]+)?(?:скажи|покажи|посмотри|проверь|расскажи|помоги|найди|поищи|почитай|напиши|переведи|объясни|сравни|подбери|пришли|отправь)(?=\s|$)/iu
function incomplete(raw: string): boolean {
	if (!raw || raw.length > 140 || /[?!。！？\n]|(?:https?:\/\/|www\.)/iu.test(raw)) return false
	const text = withoutCall(raw).replace(/\s+/gu, " ")
	return leadIn.test(text) || dangling.test(text) || /[\p{L}\d][,:]$/u.test(text)
}

function safeFragment(message?: Api.Message, sameParent = false, linkedPost = false): string {
	const text = plainText(message, sameParent, linkedPost)
	if (!text || text.startsWith("/") || (/^[>«“"\x60]/u.test(text) && !mistypedOpener(text)))
		return ""
	return text
}

/** A timer is not evidence that two different requests belong to the same turn. */
export function breakTextBatch(
	pending: Api.Message[],
	message: Api.Message,
	linkedPost = false,
): boolean {
	const last = pending.at(-1)
	if (!last) return false
	if (
		pending.length >= 8 ||
		batchKey(last) !== batchKey(message) ||
		(last.id && message.id && last.id >= message.id)
	)
		return true
	const sameParent =
		!!localReplyId(last) &&
		localReplyId(last) === localReplyId(message) &&
		last.replyTo?.replyToTopId === message.replyTo?.replyToTopId
	const before = safeFragment(last, sameParent, linkedPost)
	const after = safeFragment(message, sameParent, linkedPost)
	if (!before || !after) return true
	if (pending.reduce((len, part) => len + (part.message?.length ?? 0), after.length) > 2400)
		return true
	if (
		incomplete(before) ||
		call.test(before) ||
		unfinished.test(before) ||
		interjection.test(before) ||
		mistypedOpener(before)
	)
		return false
	const next = withoutCall(after)
	if (separateTopic.test(next)) return true
	if (tail.test(next) || /^(?:или (?:нет|как)|точнее|в смысле|то есть)(?=[\s,?!]|$)/iu.test(next))
		return false
	const prior = withoutCall(pending.map((m) => plainText(m, sameParent, linkedPost)).join(" "))
	const priorRequest = isQuestion(prior) || requestStart.test(prior)
	if (!priorRequest) return false
	return (
		requestStart.test(next) ||
		(isQuestion(next) &&
			(/[?？]$/u.test(prior) || !/^(?:с|на|у|по|про|в|для|без|об|о|к|из) /iu.test(next)))
	)
}

function directOpening(messages: Api.Message[]) {
	if (!messages.length || messages.length > 3) return
	const first = messages[0]
	if (!messages.every((m) => batchKey(m) === batchKey(first) && plainText(m))) return
	const phrase = messages.map((m) => plainText(m)).join(" ")
	if (messages.length === 1 && call.test(phrase)) return "call"
	if (checkIn.test(withoutCall(phrase))) return "question"
}

export function isDirectCheckIn(text: string) {
	const phrase = withoutCall(text.trim().replace(/\s+/gu, " ")).replace(/[?!. )]+$/u, "")
	return (
		checkIn.test(phrase) ||
		/^(?:как дела (?:твои|у тебя|у тя)|как твои дела|как ты сама|как настроение тво[её])$/iu.test(
			phrase,
		)
	)
}

// Cover a late continuation even when the timer already handed the opener
// to the SDK. Never cancel a request with substance or replay an action.
export function createDirectOpenings() {
	const active = new Map<string, { kind: "call" | "question"; latest: Api.Message; at: number }>()
	const omit = new WeakSet<Api.Message>()
	return {
		begin(messages: Api.Message[], at: number) {
			const kind = directOpening(messages)
			if (!kind) return
			const latest = messages[messages.length - 1]
			const key = batchKey(latest)
			active.set(key, { kind, latest, at })
			return () => {
				if (active.get(key)?.latest === latest) active.delete(key)
			}
		},
		arrive(message: Api.Message, at: number, ordinary: boolean) {
			// Any intervening input from this person ends the opportunity to join,
			// including a reply, a forwarded post, a command or an attachment.
			for (const [key, item] of active) {
				if (
					String(item.latest.chatId) !== String(message.chatId) ||
					String(item.latest.senderId) !== String(message.senderId)
				)
					continue
				active.delete(key)
				const text = plainText(message)
				if (
					!ordinary ||
					!text ||
					key !== batchKey(message) ||
					message.id <= item.latest.id ||
					at < item.at ||
					at - item.at > 8000 ||
					text.startsWith("/") ||
					text.startsWith(">")
				)
					continue
				if (item.kind === "call" && !call.test(text)) omit.add(item.latest)
				// The question already contains its full meaning. Keep the answer
				// to it and do not send a second one just for a possessive pronoun.
				if (item.kind === "question" && tail.test(text)) omit.add(message)
			}
		},
		omitted: (message: Api.Message) => omit.has(message),
	}
}

/** A short opening in a DM may span several sends. Other chats keep their own timer. */
export function textBatchDelayMs(
	messages: Api.Message[],
	configuredMs: number,
	elapsedMs: number,
	direct = false,
): number {
	if (configuredMs <= 0) return 0
	if (direct && directOpening(messages)) return Math.max(3200, configuredMs)
	const first = plainText(messages[0])
	if (!mistypedOpener(first)) {
		if (messages.length === 1 && (interjection.test(first) || unfinished.test(first)))
			return Math.max(configuredMs, 2800)
		const last = safeFragment(messages.at(-1))
		if (incomplete(last)) {
			const wait = direct ? 3200 : 2400
			return Math.max(configuredMs, Math.min(wait, 9000 - elapsedMs))
		}
		return configuredMs
	}
	const waiting =
		messages.length === 1 ||
		(messages.length === 2 &&
			batchKey(messages[0]) === batchKey(messages[1]) &&
			interjection.test(plainText(messages[1])))
	const remaining = Math.max(0, 16_000 - elapsedMs)
	return Math.min(waiting ? Math.max(configuredMs, 8000) : configuredMs, remaining)
}

/** A pause alone isn't a correction. The sender must actually repeat the opening word. */
export function isTypingCorrection(messages: Api.Message[]): boolean {
	if (messages.length < 2) return false
	const opener = mistypedOpener(plainText(messages[0]))
	if (!opener) return false
	const index = interjection.test(plainText(messages[1])) ? 2 : 1
	const word = plainText(messages[index])
		.toLowerCase()
		.match(/^\*?([а-яёa-z]+)(?=$|[\s*!,?…])/u)?.[1]
	if (!word || (opener !== word && !(opener === "юки" && word === "yuki"))) return false
	const key = batchKey(messages[0])
	return messages.slice(1, index + 1).every((item) => batchKey(item) === key)
}

/** Reconstruct adjacent turns using the same pause limits without waiting on old messages. */
export function splitRecoveredMessages(
	messages: Api.Message[],
	debounceMs: number,
	separate?: (text: string) => boolean,
	direct = false,
): Api.Message[][] {
	const batches: Api.Message[][] = []
	let previous: Api.Message | undefined
	for (const message of messages) {
		if ((message.message ?? "").trimStart().startsWith("/")) {
			previous = undefined
			continue
		}
		if (!message.media && !message.groupedId && separate?.(message.message ?? "")) {
			batches.push([message])
			previous = undefined
			continue
		}
		const batch = batches.at(-1)
		const join =
			previous &&
			batch &&
			batchKey(previous) === batchKey(message) &&
			(message.groupedId ||
				(debounceMs > 0 &&
					message.date >= previous.date &&
					!breakTextBatch(batch, message) &&
					!message.media &&
					!previous.media &&
					(message.date - previous.date) * 1000 <=
						textBatchDelayMs(batch, debounceMs, (previous.date - batch[0].date) * 1000, direct)))
		if (join) batch.push(message)
		else batches.push([message])
		previous = message
	}
	return batches
}
