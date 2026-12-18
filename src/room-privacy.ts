import { realpath, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { resolveAgentWorkspaceDir } from "openclaw/plugin-sdk/agent-runtime"
import type { OpenClawConfig } from "openclaw/plugin-sdk/core"
import { getMediaDir } from "openclaw/plugin-sdk/media-runtime"
import { isPathInside } from "openclaw/plugin-sdk/security-runtime"
import { isCommandAuthorized, isDmAllowed, normalizeIdentifier, resolveConfig } from "./config.js"
import { moderationTurn } from "./moderation-turn.js"
import { parseTelegramTarget } from "./targets.js"

type Args = Record<string, unknown>
type Context = {
	agentId?: string
	sessionKey?: string
	requester?: { channel?: string; accountId?: string; senderId?: string }
}
const channel = "telegram-userbot"
const record = (v: unknown): v is Args => !!v && typeof v === "object" && !Array.isArray(v)
const blocked = () => ({
	block: true as const,
	blockReason:
		"Доступны только данные этой беседы. Общий дневник, файлы и переписки из других чатов закрыты.",
})
const skills = ["yuki-review", "yuki-media", "yuki-releases", "yuki-research"]
const sources = new Set([
	"media",
	"mediaurl",
	"mediaurls",
	"path",
	"paths",
	"filepath",
	"file",
	"fileurl",
	"url",
	"image",
	"images",
	"pdf",
	"pdfs",
	"attachment",
	"attachments",
	"files",
	"localpath",
	"thumbnail",
	"filepaths",
	"source",
	"inputfile",
	"document",
	"audio",
	"video",
	"imagepath",
	"imageurl",
])
const messages = new Set([
	"send",
	"sticker",
	"sticker-search",
	"react",
	"reactions",
	"emoji-list",
	"read",
	"search",
	"channel-info",
	"download-file",
	"edit",
	"delete",
	"set-presence",
])
const safeTools = new Set([
	"tool_describe",
	"tool_search",
	"web_search",
	"web_fetch",
	"sessions_spawn",
	"sessions_yield",
	"tts",
])
const roomSession =
	/^agent:userbot:telegram-userbot:(?:([a-z0-9_-]+):)?(group|direct|user):(-?[1-9]\d*)(?::thread:\d+)?$/u
export function userbotRoom(key?: string) {
	const m = roomSession.exec(key ?? "")
	if (!m || (m[2] === "group") !== m[3].startsWith("-")) return
	return { account: m[1], group: m[2] === "group", chat: m[3] }
}

// Scope comes only from the host and the live Telegram turn. Missing identity
// never grants diary access, including when a trusted sender is in a group.
export async function guardRoomPrivacy(
	event: { toolName: string; params: Args },
	ctx: Context,
	cfg: OpenClawConfig,
) {
	const live = moderationTurn.getStore()
	const key = ctx.sessionKey
	if (ctx.agentId && ctx.agentId !== "userbot") return
	if (
		key &&
		!key.startsWith("agent:userbot:telegram-userbot:") &&
		!(live && key === "agent:userbot:main")
	)
		return
	if (!key && !live && !(ctx.agentId === "userbot" && ctx.requester?.channel === channel)) return
	const session = userbotRoom(key)
	if (
		(key && !session && key !== "agent:userbot:main") ||
		(ctx.requester?.channel && ctx.requester.channel !== channel)
	)
		return blocked()
	const account = session?.account ?? live?.accountId ?? ctx.requester?.accountId ?? "default"
	const chat = session?.chat ?? live?.chatId ?? live?.senderId
	const sender = ctx.requester?.senderId && normalizeIdentifier(ctx.requester.senderId)
	if (
		!chat ||
		!/^-?[1-9]\d*$/u.test(chat) ||
		!/^[a-z0-9_-]+$/iu.test(account) ||
		(live && (live.chatId ?? live.senderId) !== chat) ||
		(live?.accountId && live.accountId !== account) ||
		(ctx.requester?.accountId && ctx.requester.accountId !== account) ||
		(live && sender && live.senderId !== sender) ||
		live?.chatOnly
	)
		return blocked()
	if (session && !session.group && (sender ?? live?.senderId) === chat) {
		const base = cfg.channels?.[channel]
		if (record(base)) {
			const override = record(base.accounts) ? base.accounts[account] : undefined
			const raw = record(override) ? { ...base, ...override } : base
			const c = resolveConfig(raw)
			if (
				raw.enabled !== false &&
				c.prioritySenders?.owner === chat &&
				isDmAllowed(c, chat) &&
				isCommandAuthorized(cfg, chat, channel)
			)
				return
		}
	}
	const nested = event.toolName === "dispatch_action"
	const raw = nested ? event.params.id : event.toolName
	const args = nested ? event.params.args : event.params
	if (typeof raw !== "string" || !record(args)) return blocked()
	const tool = raw
		.replace(/^openclaw:core:/u, "")
		.replace(/^openclaw:(?:plugin:)?telegram-userbot:telegram_userbot$/u, "telegram_userbot")
	if (safeTools.has(tool)) return
	if (tool === "session_status" && (!args.sessionKey || args.sessionKey === key)) return
	if (!["read", "pdf", "image", "view_image", "message", "telegram_userbot"].includes(tool))
		return blocked()
	// Account actions have a separate route and permission check in execute().
	// Their uploads must still obey the same local attachment boundaries.
	const uploads: string[] = []
	if (tool === "telegram_userbot") {
		const collect = (v: unknown, depth = 0): boolean => {
			if (depth > 6) return false
			if (Array.isArray(v)) return v.every((x) => collect(x, depth + 1))
			if (!record(v)) return true
			for (const [key, value] of Object.entries(v)) {
				if (
					/^(?:(?:local|file|media|image|audio|video|thumb|thumbnail|photo|cover)[_-]?)?path$/iu.test(
						key,
					)
				) {
					if (typeof value !== "string") return false
					uploads.push(value)
				} else if (key === "params" && typeof value === "string") {
					if (!collect(JSON.parse(value), depth + 1)) return false
				} else if (!collect(value, depth + 1)) return false
			}
			return true
		}
		try {
			if (!collect(args)) return blocked()
		} catch {
			return blocked()
		}
		if (!uploads.length) return
	}
	if (tool === "message") {
		if (
			args.action === "set-presence" &&
			[args.state, args.presence].some(
				(value) =>
					value !== undefined &&
					!/^(?:typing|photo|document|voice|cancel)$/iu.test(String(value).trim()),
			)
		)
			return blocked()
		if (
			!messages.has(String(args.action)) ||
			(args.channel && args.channel !== channel) ||
			(args.accountId && args.accountId !== account)
		)
			return blocked()
		for (const k of [
			"to",
			"target",
			"chat",
			"chatId",
			"channelId",
			"peer",
			"chat_id",
			"channel_id",
			"destination",
		]) {
			if (args[k] === undefined) continue
			const dest = parseTelegramTarget(String(args[k]))
			if (dest?.chatId !== chat || (dest.chatType === "group") !== chat.startsWith("-"))
				return blocked()
		}
		if (
			[
				"targets",
				"account",
				"fromChatId",
				"from_chat_id",
				"forwardFrom",
				"forward",
				"channelIds",
				"recipients",
				"replyToPeer",
				"asDocumentPath",
			].some((k) => args[k] !== undefined)
		)
			return blocked()
	}
	const workspace = resolveAgentWorkspaceDir(cfg, "userbot")
	const roots = [
		join(workspace, ".yuki", "downloads", chat),
		join(getMediaDir(), channel, account, chat),
	]
	const skillFiles = skills.map((name) => join(workspace, "skills", name, "SKILL.md"))
	let checked = 0
	const validate = async (value: unknown, depth = 0): Promise<boolean> => {
		if (depth > 5) return false
		if (Array.isArray(value)) {
			if (value.length > 32) return false
			for (const item of value) if (!(await validate(item, depth + 1))) return false
			return true
		}
		if (record(value)) {
			const before = checked
			for (const [k, item] of Object.entries(value)) {
				if (!sources.has(k.toLowerCase().replace(/[_-]/gu, ""))) continue
				if (!(await validate(item, depth + 1))) return false
			}
			return depth === 0 || before < checked
		}
		if (typeof value !== "string" || !value.trim() || ++checked > 32) return false
		const src = value.trim().replace(/^MEDIA\s*:\s*/iu, "")
		if (/^https?:\/\//iu.test(src)) return tool !== "read"
		if (/^[\\/]{2}/u.test(src)) return false
		let file = src
		if (/^file:/iu.test(file)) {
			const url = new URL(file)
			if (url.host) return false
			file = fileURLToPath(url)
		}
		if (!isAbsolute(file) && /^[a-z][\w+.-]*:/iu.test(file)) return false
		const path = /^~[\\/]/u.test(file)
			? resolve(homedir(), file.slice(2))
			: resolve(workspace, file)
		const allowed = (p: string) =>
			(tool === "read" && skillFiles.includes(p)) || roots.some((root) => isPathInside(root, p))
		if (!allowed(path)) return false
		const canonical = await realpath(path)
		if (!allowed(canonical) || canonical !== path) return false
		const info = await stat(canonical)
		return info.isFile() && info.nlink === 1
	}
	try {
		if (
			!(await validate(tool === "telegram_userbot" ? uploads : args)) ||
			(tool !== "message" && checked === 0)
		)
			return blocked()
	} catch {
		return blocked()
	}
}
