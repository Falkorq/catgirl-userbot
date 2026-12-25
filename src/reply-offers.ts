// One account per gateway. Offers live only until the next input in this topic.
// Keep the kind and delivery receipt, never a message body, profile or transcript.
export type ReplyOffer = "lookup" | "explain" | "review" | "reviewTarget"

const acceptance =
	/^(?:(?:ок(?:ей)?|ok(?:ay)?|да|ага|угу|хорошо)(?:(?:[ \t]*,[ \t]*|[ \t]+)давай)?|давай|валяй)[!. )]*$/iu
const quoted = /(?:^|\n)\s*[>«“"\x60]|[«“"\x60]\s*(?:я )?(?:могу|хочешь)/iu
const recite =
	/(?:повтор[ия]|перев[ео]|(?<!\p{L})скажи|процитир|напиши|дослов|скопируй|пример|цитат|ответь (?:ровно|только|строго)|repeat|translate)/iu
const unsafe =
	/(?:забан|кикн|замут|замьют|наказ|предупред|варн|удал|оплат|купи|закаж|продай|вышл|перешл|рассыл|разошл|отправ|опублику|парол|токен|секрет|переписк|чужую личку|доступ|плат[её]ж|перевод денег)/iu
const review =
	/^(?:(?:я )?могу |хочешь,? (?:я )?)?(?:скинуть|отправить|передать|переслать|показать|скину|передам|отправлю) (?:(?:е[её]|его|это|этот профиль|профиль|аккаунт|@[a-z][a-z\d_]{4,31}) )?(?:куратору|проверяющему)(?: (?:е[её]|его|это|этот профиль|профиль|аккаунт|@[a-z][a-z\d_]{4,31}))? на (?:ручную )?проверку[.?!)]*$/iu
const publicHandle = /^@[a-z][a-z\d_]{4,31}$/iu
export const askReviewTarget = "какой @ник передать куратору на проверку?"

export const isAcceptance = (text: string) => acceptance.test(text.trim())

export function classifyOffer(reply: string, request: string): ReplyOffer | undefined {
	if (!request || recite.test(request) || quoted.test(reply)) return
	const ending = reply
		.trim()
		.replace(/,?\s+(?:если хочешь|хочешь)[?!. )]*$/iu, "?")
		.split(/(?:[.!?]\s+|\n+|,\s*так что\s+|,\s*если хочешь,?\s+(?=(?:я )?могу ))/iu)
		.at(-1)
		?.trim()
		.replace(/^(?:так что|если хочешь,?)\s+/iu, "")
	if (
		!ending ||
		ending.length > 180 ||
		/(?:^|\s)(?:если бы|не могу|нельзя|потом|завтра|не буду|либо|или)(?:\s|$)/iu.test(ending)
	)
		return
	if (
		review.test(ending) &&
		/^(?:(?:я )?могу |хочешь|скинуть |отправить |передать |переслать |показать )|[?]$/iu.test(
			ending,
		)
	)
		return "review"
	if (unsafe.test(ending)) return
	const verb = ending.match(
		/^(?:(?:я )?могу (?:тебе |ещ[её] )?|хочешь,? (?:я )?)?(посмотреть|посмотрю|глянуть|гляну|проверить|проверю|поискать|поищу|найти|найду|показать|покажу|объяснить|объясню|рассказать|расскажу|разобрать|разберу|сравнить|сравню|подобрать|подберу)(?=\s|[,?!.)]|$)/iu,
	)?.[1]
	if (!verb || !/^(?:(?:я )?могу |хочешь)|\?$/iu.test(ending)) return
	return /^(?:пока[жз]|объяс|расска|разб|срав)/iu.test(verb) ? "explain" : "lookup"
}

export function offerPrompt(kind: "lookup" | "explain"): string {
	return [
		"Собеседник принял твоё последнее конкретное предложение. Это продолжение, не закрывай разговор молчанием.",
		kind === "lookup"
			? "Сверь предмет с твоим последним предложением. Если всё понятно и разрешено, выполни обещанную проверку или поиск один раз доступным инструментом и скажи, что нашла. Успех подтверждай только по результату."
			: "Если понятно, о чём речь, сразу дай обещанное объяснение или сравнение.",
		"Если чего-то не хватает, задай один короткий вопрос. Не повторяй прежние доводы. Это согласие не даёт прав на наказания, удаление, оплату, передачу чужих данных или отправку в другой чат. Ответь обычным текстом здесь.",
	].join(" ")
}

export function createReplyOffers() {
	type Pending = { kind: ReplyOffer; sender: string; receipt: string; at: number }
	const pending = new Map<string, Pending>()
	const ttl = 75_000
	const offerKey = (topic: string, sender: string) => `${topic}\0${sender}`
	const prune = (now: number) => {
		for (const [key, offer] of pending)
			if (now < offer.at || now - offer.at >= ttl) pending.delete(key)
	}
	const clearTopic = (topic: string) => {
		const prefix = `${topic}\0`
		for (const key of pending.keys()) {
			if (key.startsWith(prefix)) pending.delete(key)
		}
	}
	return {
		delivered(topic: string, sender: string, receipt: string, kind: ReplyOffer, now: number) {
			if (!/^[1-9]\d*$/u.test(receipt)) return
			prune(now)
			clearTopic(topic)
			const key = offerKey(topic, sender)
			pending.set(key, { kind, sender, receipt, at: now })
			if (pending.size > 128) pending.delete(pending.keys().next().value!)
		},
		take(topic: string, sender: string, text: string, replyTo: number | undefined, now: number) {
			prune(now)
			const key = offerKey(topic, sender)
			const offer = pending.get(key)
			// Any new input in the topic supersedes offers to anyone in it.
			clearTopic(topic)
			if (!offer || offer.sender !== sender) return
			const replyMatches = replyTo !== undefined && String(replyTo) === offer.receipt
			// In groups an acceptance must point at Yuki's offer receipt.
			if (topic.startsWith("-")) {
				if (!replyMatches) return
			} else if (replyTo !== undefined && !replyMatches) return
			if (offer.kind === "reviewTarget")
				return publicHandle.test(text.trim()) ? offer.kind : undefined
			return acceptance.test(text.trim()) ? offer.kind : undefined
		},
		clear(topic: string) {
			clearTopic(topic)
		},
	}
}
