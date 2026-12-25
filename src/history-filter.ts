import { normalizeIdentifier } from "./config.js"
import type { Reflection } from "./reflection.js"
import type { ReplyEvidence } from "./reply-evidence.js"
import { userbotRoom } from "./room-privacy.js"

const record = (v: unknown): v is Record<string, unknown> =>
	!!v && typeof v === "object" && !Array.isArray(v)

const reasoningBlocks = new Set([
	"reasoning",
	"reasoning_content",
	"reasoning_text",
	"thinking",
	"redacted_thinking",
	"analysis",
])

// Visible assistant text for plain strings, text-block arrays and mixed arrays
// that also carry stored reasoning/thinking parts. Unknown non-text blocks
// (tool payloads, images) leave the message untouched.
function assistantText(message: Record<string, unknown>): string {
	const parts = message.content
	if (typeof parts === "string") return parts
	if (!Array.isArray(parts)) return ""
	const texts: string[] = []
	for (const part of parts) {
		if (!record(part)) return ""
		if (part.type === "text" && typeof part.text === "string") {
			texts.push(part.text)
			continue
		}
		if (typeof part.type === "string" && reasoningBlocks.has(part.type)) continue
		if (
			part.type === undefined &&
			(typeof part.thinking === "string" ||
				typeof part.reasoning === "string" ||
				typeof part.reasoning_content === "string")
		)
			continue
		return ""
	}
	return texts.join("\n")
}

// Only known contradictions with the current character and configuration.
// A lack of access in one room or an unknown object is not such a contradiction.
export function obsoleteClaim(text: string) {
	if (text.length > 500 || /[«»"“”>]|(?:если бы|раньше|ошиблась|говорила|цитата)/iu.test(text))
		return false
	if (
		!/(?:на (?:картинке|фото|скрине)|в (?:файле|документе|этом сообщении|кадре)|(?:сюда|мне) приш[её]л|из (?:этого|вложений)|вместо|про этот ролик)/iu.test(
			text,
		) &&
		/(?:у меня (?:тут |здесь )?только текст(?=[.!?,…]| *$)|(?:я )?вообще не (?:вижу|могу (?:по)?смотреть) видео|я не умею смотреть (?:видео|ролики)|видео я (?:тут |здесь )?не посмотрю[, ]+у меня только текст)/iu.test(
			text,
		)
	)
		return true
	return /(?:у меня (?:совсем |вообще )?нет (?:никакой )?памяти|(?:моя )?память (?:совсем |вообще )?пустая|не знаю.{0,50}(?:моего создателя|кто (?:меня создал|придумал (?:именно )?юки))|создатель не записан|расписания и проактивные отправки мне закрыты|могу только отвечать.{0,20}когда ты сам[а]? напишешь|(?:лапку|подарков|гифтов|подарки) мне никто не (?:по)?дарил|мне никто не (?:по)?дарил (?:лапку|подарков|гифтов|подарки))/iu.test(
		text,
	)
}

// This optional OpenClaw hook only projects past plain assistant bubbles in
// the same verified Telegram session. Leave the transcript, instructions,
// user input, tools, receipts and the in-progress turn exactly as they were.
export function filterHistory(
	event: { runtime: string; requestKind: string; payload: unknown },
	ctx: {
		agentId?: string
		sessionKey?: string
		accountId?: string
		channel?: string
		senderId?: string
	},
	lookup: (account: string) => Pick<Reflection, "rejectedText"> | undefined,
	lookupDelivery?: (account: string) => ReplyEvidence | undefined,
) {
	if (
		event.runtime !== "embedded" ||
		event.requestKind !== "turn" ||
		ctx.agentId !== "userbot" ||
		(ctx.channel && ctx.channel !== "telegram-userbot")
	)
		return
	const room = userbotRoom(ctx.sessionKey)
	if (!room || (room.account && ctx.accountId && room.account !== ctx.accountId)) return
	const account = room.account ?? ctx.accountId ?? "default"
	const reflection = lookup(account)
	const receipts = lookupDelivery?.(account)
	if (!reflection && !receipts) return
	const senderId = normalizeIdentifier(ctx.senderId || (room.group ? "" : room.chat))
	if (!room.group && senderId !== room.chat) return
	const thread = ctx.sessionKey?.match(/:thread:(\d+)$/u)
	const scope = { chatId: room.chat, senderId, threadId: thread ? Number(thread[1]) : undefined }
	const payload = event.payload
	if (!record(payload) || !Array.isArray(payload.messages)) return
	const last = payload.messages.findLastIndex((m) => record(m) && m.role === "user")
	if (last <= 0) return
	let changed = false
	const placed = new Set<string>()
	const count = payload.messages.length
	const messages = [...payload.messages].reverse().map((m: unknown, pos: number) => {
		const index = count - 1 - pos
		if (
			index >= last ||
			!record(m) ||
			m.role !== "assistant" ||
			m.tool_calls ||
			m.function_call ||
			m.toolCalls ||
			m.refusal ||
			m.audio
		)
			return m
		const text = assistantText(m)
		const missing = text && receipts?.rejected(scope, text)
		if (missing && !placed.has(text)) {
			placed.add(text)
			changed = true
			return {
				role: "assistant",
				content:
					missing === "partial"
						? "[В Telegram доставлена лишь часть ответа. Учитывай видимую переписку.]"
						: missing === "unconfirmed"
							? "[Доставка этого ответа не подтверждена.]"
							: "[Черновик отменён до отправки. Собеседник его не видел.]",
			}
		}
		if (
			!text ||
			text.length > 4096 ||
			!(obsoleteClaim(text) || reflection?.rejectedText(scope, text))
		)
			return m
		changed = true
		return {
			role: "assistant",
			content: "[Прежний ответ Юки был ошибочным. Учитывай поправку собеседника.]",
		}
	})
	if (changed) return { payload: { ...payload, messages: messages.reverse() } }
}
