import { briefFeedback } from "./conversation-tone.js"
import { isQuestion } from "./questions.js"

type Arrival = {
	id: number
	sender: string
	at: number
	passive: boolean
	substantive: boolean
	parentId?: number
	elaborates: boolean
}
export type TurnCheck = {
	topic: string
	parentId?: number
	sender: string
	id: number
	at: number
	text: string
	incidental: boolean
	directed: boolean
	keep: boolean
	/** Non-directed question in an always-on group: it can expire when the chat moves on. */
	questionStale?: boolean
}
const transient =
	/^(?:(?:юки+|yuki)[\s,!:]*)?(?:ал+[оё]+|ау+|эй|ку|здесь|ты (?:тут|там|жива)|привет(?:ик)?(?: всем)?|спасибо|спс|пока|споки|спокойной ночи(?: юки)?|[ах]{3,}|ха+|хех|ого|мяу)?[?!.…) ]*$/iu
const continuation =
	/^(?:(?:ну|а|да|ой|вот|так|и) +)?(?:не[ти]?|нет+|ага|да|ну да|ой|неа|наоборот|нее+|то есть|в смысле|я про|смотри|вот|лан|не то|почти)[.!), …]*$/iu
const intent =
	/(?:^|[ ,])(?:скажи|передай|напомн|найди|поищи|посмотр|проверь|оцени|объясн|подскаж|покаж|помог|скинь|отправ|поменяй|обнови|запости|сделай|напиши|опубликуй|давай|пожалуйста|прошу|можешь|сможешь|переведи|дай|убери|удали|выдай|ответь)|https?:|t\.me\//iu

// This view of the incoming stream has no message content. It is separate
// from the signal used to wake typing and cancel an optional follow-up.
export function createTurnFreshness(now = () => performance.now()) {
	const topics = new Map<string, Arrival[]>()
	const visible = new Map<
		string,
		{ sender: string; trigger: number; receipt: number; at: number }[]
	>()
	function delivered(topic: string, sender: string, trigger: number, receipt: number) {
		if (!Number.isSafeInteger(receipt) || receipt <= trigger) return
		const seen = visible.get(topic) ?? []
		if (seen.at(-1)?.trigger === trigger) seen.pop()
		seen.push({ sender, trigger, receipt, at: now() })
		visible.delete(topic)
		visible.set(topic, seen.slice(-4))
		if (visible.size > 192) visible.delete(visible.keys().next().value!)
	}
	function crowded(topic: string) {
		const t = now()
		return (visible.get(topic) ?? []).filter((v) => v.at <= t && t - v.at < 60000).length >= 2
	}
	function crossing(turn: TurnCheck) {
		if (turn.keep || turn.directed) return false
		if (!turn.questionStale && (isQuestion(turn.text) || intent.test(turn.text))) return false
		const prev = visible.get(turn.topic)?.at(-1)
		if (
			!prev ||
			prev.sender !== turn.sender ||
			prev.trigger >= turn.id ||
			prev.receipt <= turn.id ||
			turn.at > prev.at ||
			prev.at - turn.at > 20000
		)
			return false
		// They added a short aside before they could see our first answer.
		// Do not discard a specific correction or an invitation to continue.
		return (
			turn.text.length < 112 &&
			!/(?:не то|не так|ошиб(?:ка|ся|лась|лись|аешься)|поправ|уточн|наоборот|вообще-то|имею в виду|я про|то есть|помоги|важно|вопрос|срочн|мне плохо|мне грустно|ты же|уже наш|ты не|но я|извини|на самом деле|неправ|кстати|[?？])/iu.test(
				turn.text,
			)
		)
	}
	function arrive(
		topic: string,
		sender: string,
		id: number,
		text: string,
		passive: boolean,
		at = now(),
		parentId?: number,
	) {
		const items = topics.get(topic) ?? []
		if (items.some((i) => i.id === id)) return
		items.push({
			id,
			sender,
			at,
			passive,
			parentId,
			elaborates:
				!passive &&
				!!parentId &&
				!briefFeedback(text) &&
				!transient.test(text.trim()) &&
				(isQuestion(text) || intent.test(text) || text.trim().split(/\s+/u).length >= 4),
			substantive: !passive && !!text.trim() && !transient.test(text.trim()),
		})
		topics.delete(topic)
		topics.set(topic, items.slice(-48))
		if (topics.size > 192) topics.delete(topics.keys().next().value!)
	}
	function status(turn: TurnCheck) {
		if (turn.keep) return
		if (crossing(turn)) return "overlap"
		const age = now() - turn.at
		const later = topics.get(turn.topic)?.filter((i) => i.id > turn.id && !i.passive) ?? []
		// In always-on groups an ambient question stops being fresh once Yuki
		// has posted after it, even if nobody sent another text message yet.
		const postedSince =
			turn.questionStale &&
			(visible.get(turn.topic) ?? []).some((v) => v.receipt > turn.id && v.at >= turn.at)
		if (!later.length && !postedSince) return
		const text = turn.text.trim()
		const same = later.find((i) => i.sender === turn.sender && i.substantive)
		if (continuation.test(text) && same && same.at - turn.at < 12_000) return "clarified"
		if (
			turn.parentId &&
			turn.directed &&
			briefFeedback(text) &&
			later.some(
				(i) =>
					i.sender === turn.sender &&
					i.elaborates &&
					(i.parentId === turn.parentId || i.parentId === turn.id) &&
					i.at >= turn.at &&
					i.at - turn.at < 180_000,
			)
		)
			return "clarified"
		const ping = transient.test(text)
		if (ping && (same || age >= 30_000)) return "old-ping"
		if (turn.questionStale) {
			if (later.some((i) => i.sender !== turn.sender && i.substantive)) return "aside"
			if (same && same.at - turn.at < 60_000) return "clarified"
			if (postedSince) return "aside"
		} else if (isQuestion(text) || intent.test(text)) return
		if (turn.incidental && (same || later.length >= 2 || age >= 18_000)) return "aside"
		if (
			age >= 60_000 &&
			later.length >= 5 &&
			(!turn.directed ||
				ping ||
				/ахах|хах|(?:^|\s)(?:споки|спокойной ночи|привет|до завтра|ало+|ку)(?=$|[,!. ])/iu.test(
					text,
				))
		)
			return "backlog"
	}
	return { arrive, status, delivered, crowded }
}

// Ignore a repeated unsolicited observation only when the speaker is still
// elaborating the same point. An explicit request to repeat is always honored.
export function repeatedAside(previous: string, answer: string) {
	const words = (s: string) =>
		new Set(
			s
				.toLowerCase()
				.replace(/ё/gu, "е")
				.match(/[\p{L}\d]{3,}/gu) ?? [],
		)
	const a = words(previous),
		b = words(answer)
	if (a.size < 3 || b.size < 3) return false
	const shared = [...b].filter((x) => a.has(x)).length
	return shared / Math.max(a.size, b.size) >= 0.8
}

// A short correction followed by a link, or “вот это он”, can outlive
// Telegram's debounce. This is a scoped, temporary reference, never a command.
export function createCorrectionLinks(now = Date.now) {
	const known = new Map<string, { at: number; id: number; link?: string }>()
	function observe(
		topic: string,
		sender: string,
		id: number,
		text: string,
		addressed: boolean,
		independent: boolean,
	) {
		const k = JSON.stringify([topic, sender]),
			t = now(),
			prev = known.get(k)
		if (prev && prev.id >= id) return
		const body = text.trim()
		const fresh = prev && t >= prev.at && t - prev.at < 30000
		if (
			addressed &&
			/^(?:(?:юки|нет|ой|неа)[, ]+)*(?:не то(?:т|та)?|не (?:он|она|оно|эта|этот)|не подходит|другая версия)[.!) ]*$/iu.test(
				body,
			)
		) {
			known.set(k, { id, at: t })
			if (known.size > 128) known.delete(known.keys().next().value!)
			return
		}
		if (!fresh || !independent) {
			known.delete(k)
			return
		}
		if (!body) return
		if (/^https?:\/\/[^\s<>]{3,600}$/iu.test(body)) {
			try {
				const url = new URL(body)
				if (url.username || url.password || /^(?:t|telegram)\.me$/iu.test(url.hostname)) {
					known.delete(k)
					return
				}
			} catch {
				known.delete(k)
				return
			}
			known.set(k, { id, at: t, link: body })
			return { id, link: body }
		}
		known.delete(k)
		if (
			prev.link &&
			/^(?:а |да |вот )?(?:это(?:т|та)?(?: он[ао]?)?|оно|он[ао]?|тут|здесь|этот трек|то что надо)[.!) ]*$/iu.test(
				body,
			)
		)
			return { id: prev.id, link: prev.link }
	}
	return { observe }
}
