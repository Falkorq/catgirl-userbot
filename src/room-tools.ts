import { MODERATION_MAX_DELETE_IDS, normalizeModerationActionName } from "./moderation.js"

type Args = Record<string, unknown>

// No automatic admission based on MCP readOnlyHint. Several read-only tools
// expose account-wide information or follow links into a different chat.
const reads: Record<string, readonly string[]> = {
	"read-messages": ["limit", "offsetId", "minDate", "maxDate"],
	"search-messages": ["query", "limit", "minDate", "maxDate"],
	"get-replies": ["messageId", "limit"],
	"get-message-link": ["messageId", "thread"],
	"get-chat-info": [],
	"get-chat-members": ["limit"],
	"get-my-role": [],
	"get-admin-log": ["limit", "q"],
	"get-reactions": ["messageId"],
	"get-poll-results": ["messageId"],
	"list-topics": ["limit"],
	"read-topic-messages": ["topicId", "limit", "offsetId"],
	"download-file": ["messageId"],
	"check-profile-marker": ["userId"],
}
const moderation: Record<string, readonly string[]> = {
	warn: ["userId", "reason"],
	"clear-warn": ["userId", "reason"],
	"delete-message": ["messageIds", "reason"],
	"ban-user": ["userId", "duration", "reason"],
	"timed-ban-user": ["userId", "duration", "reason"],
	"kick-user": ["userId", "reason"],
	"unban-user": ["userId", "reason"],
	"mute-user": ["userId", "duration", "reason"],
	"unmute-user": ["userId", "reason"],
}

export const roomToolHelp = [
	"Для истории группы и модерации используй числовой chatId текущей группы. Публикации и изменения постов выполняются отдельными действиями, если они доступны в этом ходе.",
	"Для проверки отметки 18+ используй action=check-profile-marker с chatId и userId участника (ID или @ник). Личные поля профиля недоступны.",
	`Для чтения и проверки доступны ${Object.keys(reads).join(", ")}.`,
	`По действующим правам группы доступны ${Object.keys(moderation).join(", ")}.`,
	"Для санкций кроме warn и clear-warn требуется confirm=true. Для параметров используй action=help и name с именем действия.",
].join("\n")

const aliases: Record<string, string> = {
	chat: "chatId",
	to: "chatId",
	target: "chatId",
	channelId: "chatId",
	peer: "chatId",
	chat_id: "chatId",
	user_id: "userId",
	user: "userId",
	targetUserId: "userId",
	target_user_id: "userId",
	message_id: "messageId",
	msgId: "messageId",
	id: "messageId",
	count: "limit",
	threadId: "topicId",
	topic_id: "topicId",
	search: "query",
}
const meta = new Set(["action", "params", "name", "confirm"])
function record(v: unknown): v is Args {
	return (
		!!v &&
		typeof v === "object" &&
		!Array.isArray(v) &&
		(Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null)
	)
}
function keyOf(action: unknown) {
	if (typeof action !== "string") return
	const name = normalizeModerationActionName(action)
	if (Object.hasOwn(reads, name) || Object.hasOwn(moderation, name)) return name
}
function positive(v: unknown): boolean {
	return (
		(typeof v === "number" || (typeof v === "string" && /^[1-9]\d*$/u.test(v))) &&
		Number.isSafeInteger(Number(v)) &&
		Number(v) > 0
	)
}
function exactRoom(value: unknown, chatId: string) {
	if (typeof value === "number") return Number.isSafeInteger(value) && String(value) === chatId
	if (typeof value !== "string") return false
	// MCP removes only one target prefix. Never accept a user: prefix, a
	// short/long group alias, @name, multiple qualifiers or a display name.
	return (
		value
			.trim()
			.replace(/^(?:telegram-userbot|telegram|group|chat|channel|g):/iu, "")
			.trim() === chatId
	)
}
function canonical(key: string, action: string) {
	if (key === "q" && action === "search-messages") return "query"
	if (!Object.hasOwn(aliases, key)) return key
	// The custom download and moderation handlers accept different aliases
	// than the MCP catalog. Do not pretend an ignored parameter was applied.
	if (
		key === "chat_id" &&
		(!Object.hasOwn(moderation, action) ||
			["delete-message", "kick-user", "unban-user"].includes(action))
	)
		return
	if (action === "download-file" && (key === "peer" || key === "msgId")) return
	if (action === "check-profile-marker") return
	if (aliases[key] === "userId" && (action === "kick-user" || action === "unban-user")) return
	return aliases[key]
}

/** Checks the raw plugin envelope, before parseTelegramUserbotArgs flattens
 * params over top-level extras. The caller must still verify the requester,
 * the live route, room policy, protected targets and Telegram permissions. */
export function isRoomActionAllowed(raw: Args, chatId: string): boolean {
	if (!/^-[1-9]\d*$/u.test(chatId) || !Number.isSafeInteger(Number(chatId)) || !record(raw))
		return false
	if (raw.confirm !== undefined && typeof raw.confirm !== "boolean") return false
	let nested: unknown = raw.params
	if (typeof nested === "string") {
		try {
			nested = JSON.parse(nested)
		} catch {
			return false
		}
	}
	if (nested !== undefined && !record(nested)) return false
	const entries = Object.entries(raw).filter(
		([key, value]) => !meta.has(key) && value !== undefined,
	)
	if (nested) entries.push(...Object.entries(nested))
	const help = typeof raw.action === "string" && raw.action.trim() === "help"
	if (help) {
		return (
			(raw.name === undefined ||
				(typeof raw.name === "string" && (!raw.name.trim() || !!keyOf(raw.name)))) &&
			entries.every(([key, value]) => key === "chatId" && exactRoom(value, chatId))
		)
	}
	if (raw.name !== undefined && (typeof raw.name !== "string" || raw.name.trim())) return false
	const action = keyOf(raw.action)
	if (!action) return false
	const write = Object.hasOwn(moderation, action)
	const fields = write ? moderation[action] : reads[action]
	if (write && action !== "warn" && action !== "clear-warn" && raw.confirm !== true) return false
	const args: Args = Object.create(null)
	for (const [key, value] of entries) {
		const field = canonical(key, action)
		if (!field || Object.hasOwn(args, field) || (field !== "chatId" && !fields.includes(field)))
			return false
		args[field] = value
	}
	if (!exactRoom(args.chatId, chatId)) return false
	if (fields.includes("userId") && !positive(args.userId)) {
		const canResolve =
			action === "check-profile-marker" || (action === "ban-user" && args.duration === undefined)
		if (
			!canResolve ||
			typeof args.userId !== "string" ||
			!/^@[a-z][a-z0-9_]{1,63}$/iu.test(args.userId)
		)
			return false
	}
	if (fields.includes("messageId") && !positive(args.messageId)) return false
	if (fields.includes("topicId") && !positive(args.topicId)) return false
	if (action === "delete-message") {
		const ids = Array.isArray(args.messageIds) ? args.messageIds : [args.messageIds]
		if (
			!ids.length ||
			ids.length > MODERATION_MAX_DELETE_IDS ||
			!Array.from(ids).every((v) => typeof v === "number" && positive(v))
		)
			return false
	}
	if (action === "search-messages" && (typeof args.query !== "string" || !args.query.trim()))
		return false
	if (
		(action === "mute-user" || action === "timed-ban-user" || args.duration !== undefined) &&
		(typeof args.duration !== "string" || !args.duration.trim())
	)
		return false
	if (args.limit !== undefined && (!positive(args.limit) || Number(args.limit) > 100)) return false
	for (const key of ["offsetId", "minDate", "maxDate"]) {
		const n = args[key]
		if (n !== undefined && n !== 0 && n !== "0" && !positive(n)) return false
	}
	if (args.thread !== undefined && typeof args.thread !== "boolean") return false
	return [args.reason, args.q].every((v) => v === undefined || typeof v === "string")
}
