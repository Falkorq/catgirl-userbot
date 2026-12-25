import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { writeJsonAtomic } from "./atomic-write.js"
import { localHour } from "./character.js"
import { isChatAllowed, isGroupSenderAllowed, type PluginConfig } from "./config.js"
import type { Choice, Opening } from "./initiative-model.js"
import { automaticPublication, type Edition, editorSender } from "./publications.js"
import {
	interestSubject,
	negativePreference,
	type SocialContact,
	sameSubject,
} from "./social-memory.js"
import type { NewsTopic, VerifiedNews } from "./yuki-news.js"

const minute = 60_000,
	hour = 60 * minute,
	day = 24 * hour
const hash = (...args: unknown[]) =>
	createHash("sha256").update(JSON.stringify(args)).digest("hex").slice(0, 32)
type Status = "pending" | "sent" | "unknown" | "failed" | "skipped"
type Receipt = {
	chat: string
	at: number
	reason: Opening["reason"]
	key: string
	status: Status
	url?: string
	fingerprint: string
	words?: string[]
}
const ownStopwords = new Set([
	"если",
	"когда",
	"просто",
	"вообще",
	"кстати",
	"почему",
	"можно",
	"нужно",
	"сейчас",
	"очень",
	"всегда",
	"потом",
	"тоже",
	"типа",
	"вроде",
	"прям",
	"такой",
	"такая",
	"такое",
	"такие",
	"чтобы",
	"будто",
	"кажется",
	"знаешь",
	"думаю",
])
function contentWords(text: string): string[] {
	const seen = new Set<string>()
	const out: string[] = []
	for (const match of text.toLowerCase().matchAll(/[a-zа-яё]{4,}/giu)) {
		const word = match[0]
		if (ownStopwords.has(word) || seen.has(word)) continue
		seen.add(word)
		out.push(word)
		if (out.length >= 16) break
	}
	return out
}
function hasTopicOverlap(words: string[], prev: string[]): boolean {
	if (words.length < 2 || prev.length < 2) return false
	let overlap = 0
	for (const w of words) {
		if (
			prev.some(
				(p) => p === w || (w.length >= 5 && p.length >= 5 && w.slice(0, 5) === p.slice(0, 5)),
			)
		)
			overlap++
	}
	return overlap / Math.min(words.length, prev.length) > 0.45
}
type Ledger = {
	version: 1
	known: string[]
	introduced: string[]
	paused: string[]
	last: Record<string, number>
	seen: Record<string, number>
	receipts: Receipt[]
	searches: number[]
	considered: Record<string, number>
}
export type Scope = { chatId: string; senderId: string; threadId?: number }
type Target = Scope & { replyToId?: number; edition?: Edition }
type Candidate = { target: Target; opening: Opening; key: string; score: number; topic?: NewsTopic }
type Options = {
	workspaceDir: string
	accountId: string
	config: PluginConfig
	signal: AbortSignal
	now?: () => Date
	contacts: (now: Date) => SocialContact[]
	isClear: (scope: Scope) => boolean
	mood: (chatId: string, now: Date) => string
	ownInterest?: (scope: Scope, now: Date) => string | undefined
	newsTopic: (text: string) => NewsTopic | undefined
	search: (topic: NewsTopic, usedUrls: string[], now: Date) => Promise<VerifiedNews | undefined>
	decide: (opening: Opening) => Promise<Choice>
	prepareEdition?: (id: string, at: number) => Promise<Edition | undefined>
	deliver: (
		target: Target,
		choice: Exclude<Choice, { kind: "silence" }>,
		current: () => boolean,
	) => Promise<Exclude<Status, "pending">>
	onSent?: (target: Target, choice: Exclude<Choice, { kind: "silence" }>) => void
	onError?: (phase: string) => void
}
export function autonomyAllowed(config: PluginConfig, { chatId, senderId }: Scope) {
	const a = config.autonomy
	if (senderId === editorSender) return automaticPublication(config, chatId)
	return (
		!!a?.enabled &&
		a.chats.includes(chatId) &&
		!a.disabledChats.includes(chatId) &&
		!a.disabledUsers.includes(senderId) &&
		isChatAllowed(config, chatId) &&
		(chatId.startsWith("-")
			? Object.hasOwn(config.groups, chatId) && isGroupSenderAllowed(config, chatId, senderId)
			: chatId === senderId && config.allowFrom.includes(chatId))
	)
}
export type InitiativeRoomScope = "chat" | "here"
const initiativePause =
	/^(?:не пиши(?: (?:мне )?(?:больше )?(?:первой|первая))|не начинай(?: (?:больше )?(?:со мной )?разговор)|(?:хватит|перестань(?:те)?)(?: (?:мне )?)?(?:больше )?писать(?: (?:мне )?)?(?:больше )?(?:первой|первая)|отключи инициативу)$/u
const initiativeResume =
	/^(?:можешь (?:снова |опять )?писать (?:мне )?(?:первой|первая)|включи инициативу)$/u
const initiativePlace =
	/ (?:в|во) (?:этом|этой) (?:чате|группе)$| (?:в|во) (?:этот|эту) (?:чат|группу)$| (?:здесь|тут)$/u
function parseInitiativeCommand(
	text: string,
): { command: "pause" | "resume"; scope?: InitiativeRoomScope } | undefined {
	const normalized = text
		.toLowerCase()
		.replace(/\s+/gu, " ")
		.trim()
		.replace(/^(?:юки|yuki)[ ,!]+/u, "")
		.replace(/^(?:пожалуйста[ ,]+)/u, "")
		.replace(/(?:[ ,]+пожалуйста)?[.!?… ]*$/u, "")
	const place = initiativePlace.exec(normalized)
	const scope: InitiativeRoomScope | undefined = place
		? /(?:^| )(?:здесь|тут)$/u.test(place[0])
			? "here"
			: "chat"
		: undefined
	const core = place ? normalized.slice(0, place.index).trimEnd() : normalized
	const command = initiativePause.test(core)
		? ("pause" as const)
		: initiativeResume.test(core)
			? ("resume" as const)
			: undefined
	return command ? { command, ...(scope ? { scope } : {}) } : undefined
}
export function initiativeCommand(text: string): "pause" | "resume" | undefined {
	return parseInitiativeCommand(text)?.command
}
export function initiativeRoomScope(text: string): InitiativeRoomScope | undefined {
	return parseInitiativeCommand(text)?.scope
}
function validateLedger(data: Ledger): Ledger {
	if (
		data?.version !== 1 ||
		![data.known, data.introduced, data.paused].every(
			(a) => Array.isArray(a) && a.every((s) => typeof s === "string"),
		) ||
		![data.last, data.seen, data.considered].every(
			(r) =>
				r &&
				typeof r === "object" &&
				!Array.isArray(r) &&
				Object.values(r).every(Number.isSafeInteger),
		) ||
		!Array.isArray(data.receipts) ||
		!data.receipts.every(
			(r) =>
				r &&
				Number.isSafeInteger(r.at) &&
				typeof r.chat === "string" &&
				typeof r.fingerprint === "string" &&
				(r.words === undefined ||
					(Array.isArray(r.words) && r.words.every((w) => typeof w === "string"))) &&
				["sent", "pending", "skipped", "unknown", "failed"].includes(r.status),
		) ||
		!Array.isArray(data.searches) ||
		!data.searches.every(Number.isSafeInteger)
	)
		throw new Error("Invalid autonomy ledger")
	return data
}
const add = (list: string[], value: string) => {
	if (!list.includes(value)) list.push(value)
}
const moscowDay = (at: number) => Math.floor((at + 3 * hour) / day)
const awake = (now: Date) => localHour(now) >= 10 && localHour(now) < 23
export async function openAutonomy(o: Options) {
	const path = join(o.workspaceDir, ".yuki", "initiative", `delivery-${hash(o.accountId)}.json`)
	let state: Ledger = {
		version: 1,
		known: [],
		introduced: [],
		paused: [],
		last: {},
		seen: {},
		considered: {},
		receipts: [],
		searches: [],
	}
	try {
		state = validateLedger(JSON.parse(await readFile(path, "utf8")))
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e
	}
	const now = () => o.now?.() ?? new Date()
	const rev = new Map<string, number>()
	const BACKOFF_MS = [15 * minute, 60 * minute, 3 * hour]
	let haltUntil = 0,
		consecutiveFailures = 0,
		running: Promise<void> | undefined,
		tail = Promise.resolve()
	const isHaltedNow = () => now().getTime() < haltUntil
	function tripBackoff(phase: string) {
		const delay = BACKOFF_MS[Math.min(consecutiveFailures, BACKOFF_MS.length - 1)]
		consecutiveFailures += 1
		haltUntil = now().getTime() + delay
		o.onError?.(phase)
	}
	function save() {
		const snapshot = structuredClone(state)
		tail = tail
			.catch(() => {})
			.then(async () => {
				await writeJsonAtomic(path, snapshot, { dirMode: 0o700, spaces: 0 })
			})
		void tail.catch(() => {
			if (!isHaltedNow()) tripBackoff("storage")
		})
		return tail
	}
	function activity(chatId: string, at = now().getTime()) {
		rev.set(chatId, (rev.get(chatId) ?? 0) + 1)
		if (!o.config.autonomy.chats.includes(chatId) && !automaticPublication(o.config, chatId)) return
		if (!chatId.startsWith("-")) add(state.known, chatId)
		const prev = state.last[chatId] ?? 0
		state.last[chatId] = Math.max(prev, at)
		if (
			!prev ||
			at - prev >= 5 * minute ||
			state.receipts.some((r) => r.chat === chatId && r.at >= prev)
		)
			void save()
	}
	const person = (s: Scope) => hash(s.chatId, s.senderId)
	function pause(s: Scope, value: boolean, wholeChat = false) {
		const k = wholeChat ? s.chatId : person(s)
		if (value) add(state.paused, k)
		else state.paused = state.paused.filter((id) => id !== k)
		activity(s.chatId)
		return save()
	}
	function allowed(s: Scope) {
		return (
			!isHaltedNow() &&
			!o.signal.aborted &&
			autonomyAllowed(o.config, s) &&
			!state.paused.includes(s.chatId) &&
			!state.paused.includes(person(s)) &&
			o.isClear(s)
		)
	}
	function candidates(at: number, contacts: SocialContact[]) {
		const today = moscowDay(at)
		const charged = state.receipts.filter((r) => r.status !== "skipped" && r.status !== "failed")
		const daily = charged.filter((r) => moscowDay(r.at) === today)
		if (daily.length >= 4 || charged.some((r) => at - r.at < 90 * minute)) return []
		const result: Candidate[] = []
		if (o.prepareEdition)
			for (const pub of o.config.publications ?? []) {
				const chatId = pub.id
				const target = { chatId, senderId: editorSender }
				if (
					!allowed(target) ||
					localHour(new Date(at)) < (pub.style === "main" ? 14 : 11) ||
					daily.some((r) => r.chat === chatId) ||
					at - (state.considered[chatId] ?? 0) < 3 * hour ||
					at - (state.last[chatId] ?? 0) < hour
				)
					continue
				result.push({
					target,
					opening: { group: true, reason: "editorial", mood: "" },
					key: hash(chatId, today, "editorial"),
					score: 55,
				})
			}
		for (const chatId of o.config.autonomy.chats) {
			if (o.config.publications?.some((p) => p.id === chatId)) continue
			const group = chatId.startsWith("-")
			const owner = chatId === o.config.prioritySenders?.owner
			const history = charged.filter((r) => r.chat === chatId)
			const latest = history.at(-1)
			if (
				daily.filter((r) => r.chat === chatId).length >= (owner ? 2 : 1) ||
				at - (state.considered[chatId] ?? 0) < 3 * hour
			)
				continue
			const others = contacts.filter(
				(c) => c.chatId === chatId && (!group ? c.senderId === chatId : true),
			)
			const last = Math.max(state.last[chatId] ?? 0, ...others.map((c) => c.lastAt))
			if (at - last < 60 * minute || (latest && (at - latest.at < 5 * hour || latest.at >= last)))
				continue
			if (!group && others.length === 0 && !state.known.includes(chatId)) {
				const target = { chatId, senderId: chatId }
				if (
					!o.config.autonomy.introductions.includes(chatId) ||
					state.introduced.includes(chatId) ||
					!allowed(target)
				)
					continue
				result.push({
					target,
					opening: { group: false, reason: "introduction", mood: "" },
					key: hash(chatId, "intro"),
					score: 35,
				})
				continue
			}
			for (const c of others) {
				const target: Target = { chatId, senderId: c.senderId, threadId: c.threadId }
				if (
					c.blocked ||
					!allowed(target) ||
					c.lastAt > at ||
					at - c.lastAt > (group ? 5 : 30) * day
				)
					continue
				const mood = o.mood(chatId, new Date(at))
				const hoursAway = Math.floor((at - c.lastAt) / hour)
				const recent = c.notes.filter((n) => !n.historical && n.at <= at && at - n.at <= 30 * day)
				// Compare old notes too, including notes saved before negative preferences
				// were reconciled. newsTopic is a local, fixed catalogue, never a search.
				const declined = c.notes
					.filter((n) => (!n.historical && n.quiet) || negativePreference(n.text))
					.map((n) => ({
						...n,
						topic: o.newsTopic(interestSubject(n.text))?.id,
					}))
				const muted = (text: string, when: number) =>
					declined.some(
						(n) =>
							n.at >= when &&
							(sameSubject(n.text, text) || (!!n.topic && n.topic === o.newsTopic(text)?.id)),
					)
				const noteKeyFor = (n: { kind: string; text: string }) =>
					hash(
						person(target),
						target.threadId,
						n.kind === "plan" ? "plan" : n.kind === "joke" ? "joke" : "interest",
						n.text,
					)
				const note = [...recent]
					.sort((a, b) => b.at - a.at)
					.filter((n) => !n.quiet && !negativePreference(n.text) && !muted(n.text, n.at))
					.filter((n) => {
						const nk = noteKeyFor(n)
						return !history.some((r) => r.key === nk) && !state.seen[nk]
					})
					.find(
						(n) =>
							(n.kind === "plan" &&
								at - n.at >= 4 * hour &&
								at - n.at < 48 * hour &&
								(!group || n.messageId)) ||
							(n.kind === "joke" && at - n.at > day && (!group || n.messageId)) ||
							n.kind === "preference" ||
							(n.kind === "fact" && !!o.newsTopic(n.text)),
					)
				// A refusal by itself should not trigger a random opening instead.
				if (!note && (c.declinedAt === c.lastAt || declined.some((n) => n.at === c.lastAt)))
					continue
				const reason =
					note?.kind === "plan"
						? "plan"
						: note?.kind === "joke"
							? "joke"
							: note
								? "interest"
								: !group && hoursAway >= 72
									? "reunion"
									: "own"
				if (group && reason === "own" && at - last > day) continue
				const interest = o.ownInterest?.(target, new Date(at))
				const own = interest && !muted(interest, 0) ? interest : undefined
				const configuredSubjects = o.config.autonomy.subjects ?? []
				const allowedSubjects = configuredSubjects.filter((subject) => !muted(subject, 0))
				const ownSubject =
					reason === "own"
						? (own ??
							(allowedSubjects.length
								? allowedSubjects[today % allowedSubjects.length]
								: undefined))
						: undefined
				// No built-in tastes: without a learned or configured subject there is no own opener.
				if (reason === "own" && !ownSubject) continue
				if (group && (reason === "plan" || reason === "joke")) target.replyToId = note?.messageId
				const key = hash(
					person(target),
					target.threadId,
					reason,
					note?.text ?? Math.floor(at / (3 * day)),
				)
				if (history.some((r) => r.key === key) || state.seen[key]) {
					if (hoursAway < 24 || state.seen[hash(chatId, "own", moscowDay(at))]) continue
					if (!group && hoursAway < 72) continue
					result.push({
						target: { chatId, senderId: c.senderId, threadId: c.threadId },
						key: hash(chatId, "own", moscowDay(at)),
						score: 10,
						opening: {
							group,
							reason: group ? "own" : "reunion",
							hoursAway,
							mood,
							...(group && own ? { note: own } : {}),
						},
					})
					continue
				}
				const subject = note?.text ?? (reason === "own" ? (ownSubject ?? "") : "")
				const topic = !note && muted(subject, 0) ? undefined : o.newsTopic(subject)
				// Don't provide private notes for an address to the whole group.
				const context =
					reason === "own" && ownSubject
						? ownSubject
						: !group || target.replyToId
							? note?.text.slice(0, 180)
							: topic?.title
				if (group && note && !context) continue
				const score =
					reason === "plan"
						? 90
						: reason === "joke"
							? 70
							: reason === "interest"
								? 60
								: reason === "reunion"
									? 45
									: 22
				result.push({
					target,
					key,
					topic,
					score: score + (owner ? 5 : 0),
					opening: { reason, group, note: context, hoursAway, mood },
				})
			}
		}
		return result.sort(
			(a, b) =>
				b.score - a.score ||
				(state.considered[a.target.chatId] ?? 0) - (state.considered[b.target.chatId] ?? 0),
		)
	}
	async function work() {
		const date = now(),
			at = date.getTime()
		if (isHaltedNow() || o.signal.aborted || !o.config.autonomy.enabled || !awake(date)) return
		state.receipts = state.receipts.filter((r) => at - r.at < 90 * day)
		state.searches = state.searches.filter((t) => moscowDay(t) >= moscowDay(at))
		for (const [k, v] of Object.entries(state.seen)) if (at - v >= 30 * day) delete state.seen[k]
		const contacts = o.contacts(date)
		const choice = candidates(at, contacts)[0]
		if (!choice) return
		const { target, opening, key } = choice
		const chat = target.chatId,
			revision = rev.get(chat)
		const current = () => {
			const date = now()
			return (
				rev.get(chat) === revision &&
				allowed(target) &&
				awake(date) &&
				moscowDay(date.getTime()) === moscowDay(at) &&
				date.getTime() - at < 2 * minute
			)
		}
		state.considered[chat] = at
		await save()
		if (!current()) return
		if (opening.reason === "editorial") {
			const draft = await o.prepareEdition?.(chat, at)
			if (!draft || !current()) return
			target.edition = draft
			opening.edition = {
				style: draft.style,
				topic: draft.topic,
				...(draft.prompt ? { prompt: draft.prompt } : {}),
			}
		}
		const search = o.config.backgroundSearch
		const topic = choice.topic
		if (
			search.enabled &&
			topic &&
			(opening.reason === "interest" || opening.reason === "own") &&
			state.searches.length < search.dailyLimit
		) {
			state.searches.push(at)
			await save()
			if (!current()) return
			const used = state.receipts.flatMap((r) => (r.status !== "skipped" && r.url ? [r.url] : []))
			const news = await o.search(topic, used, date)
			if (!current()) return
			if (news && !used.includes(news.url)) {
				opening.reason = "news"
				opening.news = news
			}
		}
		if (opening.reason === "own") {
			const themes: string[] = []
			for (const r of [...state.receipts].reverse()) {
				if (
					r.reason !== "own" ||
					r.status === "skipped" ||
					at - r.at >= 7 * day ||
					!r.words?.length
				)
					continue
				const theme = r.words.slice(0, 3).join(" ")
				if (theme && !themes.includes(theme)) themes.push(theme)
				if (themes.length >= 8) break
			}
			if (themes.length) opening.recentThemes = themes
		}
		const output = await o.decide(opening)
		if (output.kind === "silence" || !current()) return
		const fingerprint = hash(
			output.kind === "text" ? output.text.toLowerCase().replace(/[\s\p{P}]+/gu, "") : output.emoji,
		)
		if (
			state.receipts.some(
				(r) => r.status !== "skipped" && r.fingerprint === fingerprint && at - r.at < 7 * day,
			)
		)
			return
		const ownWords =
			opening.reason === "own" && output.kind === "text" ? contentWords(output.text) : undefined
		if (
			ownWords?.length &&
			state.receipts.some(
				(r) =>
					r.reason === "own" &&
					r.status !== "skipped" &&
					at - r.at < 7 * day &&
					r.words?.length &&
					hasTopicOverlap(ownWords, r.words),
			)
		)
			return
		const receipt: Receipt = {
			chat,
			reason: opening.reason,
			at,
			key,
			status: "pending",
			url: opening.news?.url,
			fingerprint,
			...(ownWords?.length ? { words: ownWords } : {}),
		}
		state.receipts.push(receipt)
		if (opening.reason === "introduction") add(state.introduced, chat)
		state.seen[key] = at
		// Commit before crossing the Telegram boundary. Pending is never replayed, even after a crash.
		await save()
		try {
			receipt.status = current() ? await o.deliver(target, output, current) : "skipped"
		} catch {
			receipt.status = "unknown"
		}
		if (receipt.status === "skipped" || receipt.status === "failed") {
			delete state.seen[key]
			if (opening.reason === "introduction")
				state.introduced = state.introduced.filter((id) => id !== chat)
		}
		await save()
		if (receipt.status === "sent") {
			consecutiveFailures = 0
			haltUntil = 0
			o.onSent?.(target, output)
		}
		if (receipt.status === "unknown" || receipt.status === "failed") {
			tripBackoff(receipt.status)
		}
	}
	function tick() {
		if (!running)
			running = work()
				.catch(() => {
					tripBackoff("planner")
				})
				.finally(() => {
					running = undefined
				})
		return running
	}
	return {
		tick,
		activity,
		pause,
		async flush() {
			await running
			await save()
		},
		isHalted: () => isHaltedNow(),
		isRoomPaused: (chatId: string) => state.paused.includes(chatId),
	}
}
export type Autonomy = Awaited<ReturnType<typeof openAutonomy>>
