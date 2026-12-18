import { dirname, join } from "node:path"

const insufficient =
	"За сутки в этом чате мало полных замеров для среднего расхода на ответ. Скажи об этом коротко. Размер текущего контекста не показывает среднее."

function question(text: string) {
	if (text.length > 240 || /[\r\n>«»"`]|https?:\/\//iu.test(text)) return ""
	return text
		.toLowerCase()
		.replace(/ё/gu, "е")
		.replace(/[,?!:.]+/gu, " ")
		.replace(/\s+/gu, " ")
		.trim()
}

function asksAboutUsage(text: string) {
	const s = question(text)
	const perReply =
		/(?:^| )(?:за|на|в) (?:(?:один|одно|одном|одну|каждый|каждое|каждом|твой|твое|твоем|твою|свой|свое|своем) ){0,2}(?:ответ[еа]?|сообщени[еи]|реплик[уе])(?: |$)/u.test(
			s,
		)
	const averageSpend =
		/(?:^| )(?:в среднем|средний|средняя)(?: |$)/u.test(s) &&
		/(?:^| )(?:уходит|тратишь|расход|расходуешь|используешь|потребляешь|съедаешь)(?: |$)/u.test(s)
	return (
		/^(?:(?:юки|ну|а|и|ты|скажи|подскажи|пожалуйста|у тебя|в среднем) )*(?:сколько|скок[ао]?|какой|каков)(?: |$)/u.test(
			s,
		) &&
		/(?:^| )токен(?:а|ов|ы)?(?: |$)/u.test(s) &&
		/(?:^| )(?:юки|ты|тебя|тебе|тво[ейиюя]|твоего|твоем|тратишь|расходуешь|используешь)(?: |$)/u.test(
			s,
		) &&
		(perReply || averageSpend) &&
		!/(?:^| )(?:мо[ийею]|моем|его|ее|чуж\p{L}*|друг\p{L}*|стоит|цена|рублей|доллар\p{L}*|день|недел\p{L}*|сутки|месяц|час|год|тратит)(?: |$)/u.test(
			s,
		)
	)
}

type UsageQuery = {
	workspaceDir: string
	chatId: string
	sessionKey: string
	text: string
}

function exactRoute({ chatId, sessionKey }: UsageQuery) {
	const kind = chatId.startsWith("-") ? "group" : "direct"
	return (
		/^-?[1-9]\d*$/u.test(chatId) &&
		Number.isSafeInteger(Number(chatId)) &&
		sessionKey === `agent:userbot:telegram-userbot:${kind}:${chatId}`
	)
}

type Sample = {
	prompt: number
	cache?: number
	output: number
	reasoning?: number
}
type Usage = {
	input?: number
	output?: number
	cacheRead?: number
	cacheWrite?: number
	totalTokens?: number
	reasoningTokens?: number
	usageReport?: { state?: string }
	cacheTelemetry?: { state?: string }
	contextUsage?: { state?: string; promptTokens?: number }
}
type Message = {
	role?: string
	stopReason?: string
	usage?: Usage
	content?: string | { type?: string; text?: string }[]
	__openclaw?: {
		requesterOrigin?: {
			sessionKey?: string
			accountId?: string
			messageProvider?: string
			chatType?: string
			groupId?: string
			senderId?: string
		}
		transport?: { channel?: string }
		senderIdentity?: { pluginId?: string; accountId?: string }
	}
}

function inbound(m: Message | undefined, { sessionKey, chatId }: UsageQuery) {
	const meta = m?.__openclaw
	const o = meta?.requesterOrigin
	const id = meta?.senderIdentity
	const group = chatId.startsWith("-")
	return (
		m?.role === "user" &&
		o?.sessionKey === sessionKey &&
		meta?.transport?.channel === "telegram-userbot" &&
		(o.accountId === undefined || o.accountId === "default") &&
		(o.messageProvider === undefined || o.messageProvider === "telegram-userbot") &&
		(o.chatType === undefined || o.chatType === (group ? "group" : "direct")) &&
		(group
			? o.groupId === undefined || o.groupId === chatId
			: o.senderId === undefined || o.senderId === chatId) &&
		(id?.pluginId === undefined || id.pluginId === "telegram-userbot") &&
		(id?.accountId === undefined || id.accountId === "default")
	)
}

function count(n: unknown): n is number {
	return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 && n < 1_000_000_000
}

function measure(u?: Usage): Sample | undefined {
	if (!u || u.usageReport?.state === "unavailable" || !count(u.output)) return
	let prompt = u.contextUsage?.state === "available" ? u.contextUsage.promptTokens : undefined
	if (!count(prompt) && count(u.totalTokens)) prompt = u.totalTokens - u.output
	if (!count(prompt) && count(u.input) && count(u.cacheRead) && count(u.cacheWrite))
		prompt = u.input + u.cacheRead + u.cacheWrite
	if (!count(prompt) || prompt + u.output === 0) return
	const cache = u.cacheTelemetry?.state !== "unavailable" ? u.cacheRead : undefined
	return {
		prompt,
		output: u.output,
		cache: count(cache) && cache <= prompt ? cache : undefined,
		reasoning:
			count(u.reasoningTokens) && u.reasoningTokens <= u.output ? u.reasoningTokens : undefined,
	}
}

function visible(m: Message) {
	const text = (
		typeof m.content === "string"
			? m.content
			: Array.isArray(m.content)
				? m.content
						.filter((c) => c?.type === "text")
						.map((c) => c.text)
						.join("")
				: ""
	).trim()
	return (
		!!text &&
		!/^[\s`"'*_]*(?:NO_REPLY|<silence>|\[silence\]|\(silence\)|silence)[\s`"'*_]*$/iu.test(text)
	)
}

function sum(a: number | undefined, b: number | undefined) {
	return a === undefined || b === undefined ? undefined : a + b
}

const hour = 3_600_000
const day = 24 * hour

// Read only the current branch. Keep both compressed and expanded records bounded,
// and stop as soon as the caller has enough data. A false result means truncation.
async function scan(
	params: UsageQuery,
	start: number,
	end: number,
	limit: number,
	visit: (role: string, message: Message | undefined, at: number) => boolean | undefined,
) {
	const { DatabaseSync } = await import("node:sqlite")
	const { zstdDecompressSync } = await import("node:zlib")
	const db = new DatabaseSync(
		join(dirname(params.workspaceDir), "agents", "userbot", "agent", "openclaw-agent.sqlite"),
		{ readOnly: true, timeout: 50 },
	)
	try {
		const q = db.prepare(`
			SELECT e.created_at,e.message_role,
				CASE WHEN length(CAST(e.event_json AS BLOB)) <= 262144 THEN e.event_json END AS raw,
				CASE WHEN length(e.event_zstd) <= 262144 THEN e.event_zstd END AS packed
			FROM session_transcript_active_events a
			JOIN transcript_events e ON e.session_id=a.session_id AND e.seq=a.event_seq
			WHERE a.session_id=(
				SELECT w.session_id FROM session_nodes n
				JOIN session_windows w ON w.session_id=n.current_session_id AND w.session_key=n.session_key
				WHERE n.session_key=? AND n.archived_at IS NULL
					AND w.channel='telegram-userbot' AND w.account_id='default'
					AND w.parent_session_key IS NULL AND w.spawned_by IS NULL
			) AND e.created_at >= ? AND e.created_at < ? AND e.message_role IN ('user','assistant')
			ORDER BY a.active_position DESC LIMIT ?`)
		const deadline = performance.now() + 150
		let remaining = 16 * 1024 * 1024
		let rows = 0
		for (const row of q.iterate(params.sessionKey, start, end, limit + 1)) {
			if (++rows > limit || performance.now() > deadline) return false
			let m: Message | undefined
			try {
				const raw =
					typeof row.raw === "string"
						? row.raw
						: row.packed instanceof Uint8Array
							? zstdDecompressSync(row.packed, { maxOutputLength: 262144 }).toString("utf8")
							: ""
				remaining -= Buffer.byteLength(raw)
				if (remaining < 0) return false
				m = JSON.parse(raw)?.message
			} catch {
				// Preserve a corrupt user boundary so two different turns never merge.
			}
			if (visit(String(row.message_role), m, Number(row.created_at))) break
		}
		return true
	} finally {
		db.close()
	}
}

// A per-answer sample needs exactly one terminal reply, all preceding tool calls
// and its own inbound boundary inside the lookback.
async function recent(params: UsageQuery) {
	const now = Date.now()
	const answers: Sample[] = []
	let turn: Sample | undefined
	let invalid = false
	await scan(params, now - day, now + 1, 256, (role, m) => {
		if (role === "user") {
			if (!invalid && turn && inbound(m, params)) answers.push(turn)
			turn = undefined
			invalid = false
			return answers.length === 20
		}
		if (invalid) return
		const sample = measure(m?.usage)
		if (m?.role !== "assistant" || !sample) invalid = true
		else if (!turn && m.stopReason === "stop" && visible(m)) turn = sample
		else if (turn && m.stopReason === "toolUse") {
			turn.prompt += sample.prompt
			turn.output += sample.output
			turn.cache = sum(turn.cache, sample.cache)
			turn.reasoning = sum(turn.reasoning, sample.reasoning)
		} else invalid = true
	})
	return answers
}

export async function chatUsageHint(params: UsageQuery): Promise<string | undefined> {
	if (!asksAboutUsage(params.text) || !exactRoute(params)) return
	try {
		const samples = await recent(params)
		if (samples.length < 2) return insufficient
		const mean = (key: keyof Sample) => {
			let total = 0
			for (const row of samples) {
				const value = row[key]
				if (value === undefined) return "нет данных"
				total += value
			}
			return Math.round(total / samples.length)
		}
		return `За 24 ч в этом чате завершённых ответов с замерами в выборке ${samples.length}. В среднем на ответ с учётом вызовов инструментов вход ${mean("prompt")} токенов (из кэша ${mean("cache")}), выход ${mean("output")} (из них на рассуждения ${mean("reasoning")}). Не прибавляй кэш и рассуждения повторно. Ответь коротко, без вызова статуса.`
	} catch {
		return insufficient
	}
}

function usagePeriod(text: string) {
	const s = question(text)
	const period =
		/(?:^| )(?:(?:за )?(?:вчера и сегодня|сегодня и вчера|сегодня|вчера)|за (?:(?:эти|последние) )?(?:два|2) дня|(?:за )?(?:последние )?(?:(?:24|48) ?(?:ч|часа|часов)|сутки|двое суток))(?= |$)/u
	const match = s.match(period)
	if (!match) return
	const rest = s.replace(period, "").trim()
	if (
		!/(?:^| )токен(?:а|ов|ы)?(?: |$)/u.test(rest) ||
		!/^(?:(?:юки|ну|а|и|ты|у тебя|скажи|подскажи|пожалуйста) )*(?:сколько|скок[ао]?|какой расход|каков расход)(?: (?:токен(?:а|ов|ы)?|ты|у тебя|всего|уже|тут|здесь|в этом чате|в нашем чате|ушло|вышло|потрачено|израсходовано|потратила|истратила|израсходовала|использовала|съела|сожрала|пожалуйста))+$/u.test(
			rest,
		)
	)
		return
	const now = Date.now()
	const end = now + 1
	const range = match[0]
	if (/24|48|сутки|суток/u.test(range)) {
		const hours = /24|сутки/u.test(range) ? 24 : 48
		const label = hours === 24 ? "за последние 24 часа" : "за последние 48 часов"
		return { start: now - hours * hour, end, label }
	}
	// Moscow calendar days begin at 21:00 UTC on the previous date.
	const midnight = Math.floor((now + 3 * hour) / day) * day - 3 * hour
	if (range.endsWith(" дня") || range.includes(" и "))
		return { start: midnight - day, end, label: "за вчера и сегодня по Москве" }
	if (range.includes("вчера"))
		return { start: midnight - day, end: midnight, label: "за вчера по Москве" }
	return { start: midnight, end, label: "за сегодня по Москве" }
}

function totalUsage(u?: Usage) {
	if (!u || u.usageReport?.state === "unavailable") return
	if (u.totalTokens !== undefined)
		return count(u.totalTokens) &&
			u.totalTokens > 0 &&
			(u.output === undefined || (count(u.output) && u.output <= u.totalTokens))
			? u.totalTokens
			: undefined
	const sample = measure(u)
	return sample && sample.prompt + sample.output
}

function formatTotal(total: number) {
	const last = total % 10
	const unit =
		total % 100 >= 11 && total % 100 <= 14
			? "токенов"
			: last === 1
				? "токен"
				: last >= 2 && last <= 4
					? "токена"
					: "токенов"
	return `${total.toLocaleString("ru-RU").replace(/\s/gu, " ")} ${unit}`
}

export async function chatUsageReply(params: UsageQuery): Promise<string | undefined> {
	const period = usagePeriod(params.text)
	if (!period || !exactRoute(params)) return
	const scope = `${period.label} в этом чате`
	const missing = `${scope} у меня нет точных данных о расходе токенов`
	let total = 0
	let pending = 0
	let partial = false
	try {
		// Allow a preceding inbound turn across midnight. Only the model calls
		// inside the requested period count, including tool use and silent turns.
		const complete = await scan(params, period.start - hour, period.end, 4096, (role, m, at) => {
			if (role === "user") {
				if (inbound(m, params)) total += pending
				else if (pending) partial = true
				pending = 0
			} else if (at >= period.start) {
				const tokens = m?.role === "assistant" ? totalUsage(m.usage) : undefined
				if (tokens) pending += tokens
				else partial = true
			}
			return false
		})
		if (!total) return missing
		if (!complete || partial || pending)
			return `${scope} вижу как минимум ${formatTotal(total)}, часть данных недоступна`
		return `${scope} насчитала ${formatTotal(total)}`
	} catch {
		return missing
	}
}
