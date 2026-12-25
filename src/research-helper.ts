import { isSubagentSessionKey } from "openclaw/plugin-sdk/routing"
import { moderationTurn } from "./moderation-turn.js"

// Static guidance only. Chat text, the sender's identity and their memory never
// become privileged instructions or get copied into a helper assignment here.
const research =
	"Это похоже на запрос на сверку нескольких публичных источников. Если доступно, используй навык yuki-research и sessions_spawn с context=isolated, completionTarget=parent. Передай только обезличенный вопрос. После принятого запуска жди через sessions_yield. Если запуск недоступен, проверь сама доступными средствами. Дай один итог своими словами после проверки, без служебных уведомлений."

const simpleResearch =
	"Для простого публичного поиска или проверки ссылки можешь использовать web_search/web_fetch сама или запустить одного изолированного помощника через sessions_spawn (context=isolated, completionTarget=parent, cleanup=delete) с обезличенным вопросом и дождаться ответа через sessions_yield. Верни один ответ своими словами, без служебных уведомлений."

const privateTopic =
	/(?:личк|переписк|аккаунт|профил|(?:мой |его |е[её] |номер )?телефон|парол|плат[её]ж|истори[юя] чата|предупрежд|варн|мут[аи]? |спам|забан|удали(?:ть)? (?:сообщени|пост|файл|чат|варн)|накажи|предложи ответ|не отвечай|скинь (?:файл|личк|переписк|парол|токен|контакт)|отправь|передай|(?:мой |наш |чужой )?секрет|не ищи|не надо|без поиска|без помощник|не делегируй|без сабагент|не используй|поговорим|притворись|представь что|если бы|цитат|повтори|переведи|дословно)/iu

const restricted =
	/(?:@|(?:t\.me|telegram\.me)\/|tg:|(?:[a-z]:\\|\/(?:home|users|root)\/)|\.openclaw|\.yuki(?:\/|\\)|-100\d{6,}|(?:user|chat|sender|peer|account)[_ -]?id\s*[:=]?\s*-?\d{5,}|(?:\+\d[\d\s()-]{8,}\d|(?<!\d)(?:8|7)[\s(-]*\d{3}[\s)-]*\d{3}[\s-]*\d{2}[\s-]*\d{2}(?!\d))|(?:api.?key|bearer |парол|секрет|session[_ -]?string|private key|telegram.id|chat.id|sender.id|токен доступа)|https?:\/\/[^\s]*[?&#](?:token|auth|key|apikey|api_key|secret|password|passwd|session|sid|sig|signature|access_token|jwt|cookie|code|invite|hash)=)/iu

const workspaceFiles = /(?:MEMORY|SOUL|AGENTS|USER)\.md|openclaw\.json/iu

function isPublicHttpUrl(raw: string): boolean {
	let parsed: URL
	try {
		parsed = new URL(raw.trim())
	} catch {
		return false
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false
	if (parsed.username || parsed.password) return false
	const host = parsed.hostname
		.toLowerCase()
		.replace(/^\[|\]$/gu, "")
		.replace(/\.+$/u, "")
	if (!host) return false
	if (
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host.endsWith(".local") ||
		host.endsWith(".internal")
	)
		return false
	if (/^(?:0x[\da-f]+|\d+)$/iu.test(host)) return false
	if (host.includes(":")) {
		if (
			host === "::" ||
			host === "::1" ||
			host.startsWith("::ffff:") ||
			host.startsWith("0:") ||
			/^f[cd]/iu.test(host) ||
			/^fe[89ab]/iu.test(host) ||
			/^ff/iu.test(host)
		)
			return false
		return true
	}
	const parts = host.split(".")
	if (parts.length === 4 && parts.every((p) => /^[\da-fx]+$/iu.test(p))) {
		if (parts.some((p) => /^0\d|^0x/iu.test(p))) return false
		const [a, b] = parts.map(Number)
		if (
			[a, b, Number(parts[2]), Number(parts[3])].some(
				(n) => !Number.isInteger(n) || n < 0 || n > 255,
			)
		)
			return false
		if (
			a === 0 ||
			a === 10 ||
			a === 127 ||
			a >= 224 ||
			(a === 169 && b === 254) ||
			(a === 100 && b >= 64 && b <= 127) ||
			(a === 172 && b >= 16 && b <= 31) ||
			(a === 192 && b === 168)
		)
			return false
	}
	return true
}

function collectStrings(value: unknown, out: string[] = [], depth = 0): string[] {
	if (depth > 5) return out
	if (typeof value === "string") {
		out.push(value)
		return out
	}
	if (Array.isArray(value)) {
		for (const item of value) collectStrings(item, out, depth + 1)
		return out
	}
	if (value && typeof value === "object") {
		for (const item of Object.values(value)) collectStrings(item, out, depth + 1)
	}
	return out
}

export function researchHint(text: string): string | undefined {
	if (text.length > 900 || privateTopic.test(text) || restricted.test(text) || /[<>`]/u.test(text))
		return
	// A quoted title can be researched. A quoted instruction must never be
	// what makes a message look like a request or a multiple-source check.
	const request = text
		.trim()
		.replace(/^(?:юки[,! ]+)?(?:пожалуйста[, ]+)?/iu, "")
		.replace(/«[^»\n]*»|"[^"\n]*"|“[^”\n]*”/gu, "…")
	if (/[«»"“”]/u.test(request)) return
	const asks =
		/^(?:(?:а |ну )?(?:можешь |можно |давай |надо )?)?(?:сравни(?:ть|шь)?|сопоставь|сверь|свери(?:ть|шь)|проверь|провери(?:ть|шь)|изучи|найди|найти|поискать|поищи|разберись|собери|узнай|подбери|посмотри|посмотреть|исследуй|выясни)(?=[\s,!?]|$)/iu
	if (!asks.test(request)) return
	if (/^(?:сравни|сопоставь)\s+(?:нас|меня|тебя|его|е[её]|их)(?=[\s,!?]|$)/iu.test(request)) return
	if (
		/^(?:изучи|разберись|проверь)\s+(?:фразу|слова|строку|предложение|надпись)\s+…/iu.test(request)
	)
		return
	const multipleLinks = (request.match(/https?:\/\/\S+/giu)?.length ?? 0) >= 2
	const deep =
		/(?:\b[2-9]\s+|дв(?:а|е|ух|ум)\s+|тр(?:и|[её]х|[её]м)\s+|нескольк\p{L}*\s+|разны\p{L}*\s+|независим\p{L}*\s+|по\s+)(?:перво)?(?:источник|сайт|ссылк|версии|стать|страниц|обзор|анонс)|первоисточник|подробно|за (?:месяц|неделю|год)|противореч|исследован|подборк|по датам|по регионам|по странам|по пунктам|сравни\p{L}* (?:тариф|цены|условия|расписани)|ссылк\p{L}* на источники/iu
	return multipleLinks || deep.test(request) ? research : simpleResearch
}

type Params = Record<string, unknown>
type Decision = { block: true; blockReason: string } | { params: Params } | undefined
const deny = (blockReason: string): Decision => ({ block: true, blockReason })
const helperTools = new Set(["web_search", "web_fetch"])
const helperIds = /^(?:openclaw:core:)?web_(?:search|fetch)$/u
const allowedSpawnKeys = new Set([
	"task",
	"label",
	"taskName",
	"mode",
	"agentId",
	"runtime",
	"context",
	"completionTarget",
	"runTimeoutSeconds",
	"expectsCompletionMessage",
	"visible",
	"cleanup",
	"blind",
	"thread",
	"collect",
])

function isolatedJob(params: Params): Decision {
	const task = params.task
	if (
		typeof task !== "string" ||
		!task.trim() ||
		task.length > 800 ||
		restricted.test(task) ||
		workspaceFiles.test(task) ||
		/(?:личк|переписк|закрыт\p{L}* чат|профил|личны[ех] данн|модерац|доступ к файл|забан|сообщени[ея] от|передай пет|истори[юя] чата)/iu.test(
			task,
		)
	)
		return deny(
			"Передай только короткий публичный вопрос без переписки, ников, ID, приватных ссылок и файлов.",
		)
	if (
		Object.keys(params).some((k) => !allowedSpawnKeys.has(k)) ||
		(params.agentId !== undefined && params.agentId !== "userbot") ||
		(params.runtime !== undefined && params.runtime !== "subagent") ||
		(params.mode !== undefined && params.mode !== "run") ||
		(params.context !== undefined && params.context !== "isolated") ||
		(params.completionTarget !== undefined && params.completionTarget !== "parent") ||
		(params.cleanup !== undefined && params.cleanup !== "delete") ||
		params.blind === false ||
		params.visible ||
		params.thread ||
		params.collect ||
		params.expectsCompletionMessage === false ||
		[params.label, params.taskName].some(
			(x) =>
				x !== undefined &&
				(typeof x !== "string" || x.length > 60 || restricted.test(x) || workspaceFiles.test(x)),
		)
	)
		return deny(
			"Для Юки разрешена только разовая изолированная проверка публичных сведений с возвратом родителю. Если недоступна, ответь сама.",
		)
	const timeout = params.runTimeoutSeconds
	return {
		params: {
			...params,
			task: task.trim(),
			runtime: "subagent",
			agentId: "userbot",
			mode: "run",
			context: "isolated",
			completionTarget: "parent",
			cleanup: "delete",
			blind: true,
			runTimeoutSeconds:
				typeof timeout === "number" && Number.isSafeInteger(timeout) && timeout > 0
					? Math.min(120, timeout)
					: 90,
		},
	}
}

/** Scope to this agent's Telegram sessions and its own native children. Do not
 * grant tools. OpenClaw still checks the sender, channel and per-agent policies. */
export function guardResearchTool(
	event: { toolName: string; params: Params },
	ctx: { agentId?: string; sessionKey?: string },
): Decision {
	const live = moderationTurn.getStore()
	if (live?.chatOnly)
		return deny("В этом диалоге доступна только переписка. Ответь обычным текстом.")
	const key = ctx.sessionKey?.toLowerCase()
	if (
		!key &&
		ctx.agentId === "userbot" &&
		(event.toolName === "sessions_spawn" ||
			(event.toolName === "dispatch_action" &&
				/^(?:openclaw:core:)?sessions_spawn$/u.test(String(event.params.id))))
	)
		return deny("Не удалось подтвердить контекст запуска помощника. Проверь сама.")
	if (!key?.startsWith("agent:userbot:") || (ctx.agentId && ctx.agentId !== "userbot")) return
	const child = isSubagentSessionKey(key)
	if (!child && !key.startsWith("agent:userbot:telegram-userbot:")) return
	const nested = event.toolName === "dispatch_action"
	const raw = nested ? event.params.id : event.toolName
	const tool = typeof raw === "string" ? raw.replace(/^openclaw:core:/u, "") : ""
	const params = nested ? event.params.args : event.params
	if (!child && tool !== "sessions_spawn") return
	if (!params || typeof params !== "object" || Array.isArray(params))
		return deny("Уточни параметры задачи.")
	const args = params as Params
	if (child) {
		if (tool === "tool_describe" && typeof args.id === "string" && helperIds.test(args.id)) return
		if (tool === "tool_search") {
			const queries = [
				args.query,
				...(Array.isArray(args.queries) ? args.queries.map((entry) => entry?.query) : []),
			].filter((q) => q !== null && q !== undefined && q !== "")
			if (
				queries.length &&
				queries.every(
					(q) =>
						typeof q === "string" &&
						/^(?:openclaw:core:)?(?:web[ _-]?(?:search|fetch)|(?:search|fetch)(?: the)? web|web)$/iu.test(
							q.trim(),
						),
				)
			)
				return
			return deny("Ищи инструменты по именам web_search и web_fetch.")
		}
		if (!helperTools.has(tool))
			return deny(
				"Помощник Юки может только искать и читать публичные источники и вернуть вывод родителю.",
			)
		const input = tool === "web_fetch" ? args.url : args.query
		if (typeof input !== "string" || !input.trim())
			return deny("Укажи непустой публичный запрос или URL.")
		if (tool === "web_fetch" && !isPublicHttpUrl(input))
			return deny("Используй только публичные HTTP(S)-ссылки без локальных адресов и данных входа.")
		const allStrings = collectStrings(args)
		if (allStrings.some((s) => restricted.test(s) || workspaceFiles.test(s)))
			return deny(
				"Используй только публичные источники без идентификаторов людей, файлов и приватных ссылок.",
			)
		return
	}
	if (live?.noResearch) return deny("В этом ходе запуск помощника недоступен. Ответь сама.")
	if (live && live.maxSpawns !== undefined && (live.spawnCount ?? 0) >= live.maxSpawns)
		return deny("Лимит помощников на этот ход исчерпан. Ответь по уже собранным данным.")
	const result = isolatedJob(args)
	if (result && "params" in result && live) live.spawnCount = (live.spawnCount ?? 0) + 1
	return nested && result && "params" in result
		? { params: { ...event.params, args: result.params } }
		: result
}
