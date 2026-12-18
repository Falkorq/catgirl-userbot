import { isSubagentSessionKey } from "openclaw/plugin-sdk/routing"
import { moderationTurn } from "./moderation-turn.js"

// Static guidance only. Chat text, the sender's identity and their memory never
// become privileged instructions or get copied into a helper assignment here.
const research =
	"Это похоже на запрос на сверку нескольких публичных источников. Если доступно, используй навык yuki-research и sessions_spawn с context=isolated, completionTarget=parent. Передай только обезличенный вопрос. После принятого запуска жди через sessions_yield. Если запуск недоступен, проверь сама доступными средствами. Дай один итог своими словами после проверки, без служебных уведомлений."

const privateTopic =
	/(?:личк|переписк|аккаунт|профил|телефон|парол|плат[её]ж|истори[юя] чата|предупрежд|варн|мут[аи]? |спам|забан|удали|накажи|предложи ответ|не отвечай|скинь|отправь|передай|секрет|не ищи|не надо|без поиска|без помощник|не делегируй|без сабагент|не используй|поговорим|притворись|представь что|если бы|цитат|повтори|переведи|дословно)/iu

const restricted =
	/(?:@|(?:t\.me|telegram\.me)\/|tg:|(?:[a-z]:\\|\/(?:home|users|root)\/)|\.openclaw|\.yuki(?:\/|\\)|\d{7,}|(?:\+?\d[\s()-]*){10,}|(?:api.?key|bearer |парол|секрет|session[_ -]?string|private key|telegram.id|chat.id|sender.id|токен доступа)|https?:\/\/[^\s]*[?#])/iu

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
	const multipleLinks = (request.match(/https?:\/\/\S+/giu)?.length ?? 0) >= 2
	const deep =
		/(?:\b[2-9]\s+|дв(?:а|е|ух|ум)\s+|тр(?:и|[её]х|[её]м)\s+|нескольк\p{L}*\s+|разны\p{L}*\s+|независим\p{L}*\s+|по\s+)(?:перво)?(?:источник|сайт|ссылк|версии|стать|страниц|обзор|анонс)|первоисточник|подробно|за (?:месяц|неделю|год)|противореч|исследован|подборк|по датам|по регионам|по странам|по пунктам|сравни\p{L}* (?:тариф|цены|условия|расписани)|ссылк\p{L}* на источники/iu
	return multipleLinks || deep.test(request) ? research : undefined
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
	"sandbox",
])

function isolatedJob(params: Params): Decision {
	const task = params.task
	if (
		typeof task !== "string" ||
		!task.trim() ||
		task.length > 800 ||
		restricted.test(task) ||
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
		params.visible ||
		params.thread ||
		params.collect ||
		params.expectsCompletionMessage === false ||
		[params.label, params.taskName].some(
			(x) => x !== undefined && (typeof x !== "string" || x.length > 60 || restricted.test(x)),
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
	if (moderationTurn.getStore()?.chatOnly)
		return deny("В этом личном диалоге доступна только переписка. Ответь обычным текстом.")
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
		if (
			typeof input === "string" &&
			(restricted.test(input) ||
				/(?:^|\s)(?:localhost|file:|https?:\/\/(?:localhost|127\.|0\.0\.0\.0|\[::1\]))/iu.test(
					input,
				))
		)
			return deny(
				"Используй только публичные источники без идентификаторов людей и приватных ссылок.",
			)
		return
	}
	const result = isolatedJob(args)
	return nested && result && "params" in result
		? { params: { ...event.params, args: result.params } }
		: result
}
