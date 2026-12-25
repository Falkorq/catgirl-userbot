import { realpath, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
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
function memorySearchBlockedReason(cfg: OpenClawConfig) {
	const entries = (cfg.agents as { entries?: Record<string, unknown> } | undefined)?.entries
	const userbot = entries?.userbot as { memory?: { search?: { provider?: unknown } } } | undefined
	const provider = userbot?.memory?.search?.provider ?? cfg.memory?.search?.provider
	if (typeof provider !== "string" || provider.trim().toLowerCase() !== "none") return
	return "Семантический общий поиск недоступен (provider: none). Общая память может искаться только по ключевым словам или файлам; пустая выдача не доказывает, что память пуста. Не называй такой поиск семантическим и не утверждай, что он работает."
}
function isMemorySearchTool(event: { toolName: string; params: Args }) {
	const raw =
		event.toolName === "dispatch_action" && typeof event.params.id === "string"
			? event.params.id
			: event.toolName
	return (
		raw
			.replace(/^openclaw:core:/u, "")
			.replace(/^openclaw:(?:plugin:)?telegram-userbot:telegram_userbot$/u, "telegram_userbot") ===
		"memory_search"
	)
}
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
	const memoryBlocked = isMemorySearchTool(event) ? memorySearchBlockedReason(cfg) : undefined
	if (memoryBlocked) return { block: true as const, blockReason: memoryBlocked }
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
	if (
		tool === "skills_read" &&
		typeof args.name === "string" &&
		skills.includes(args.name.trim()) &&
		Object.keys(args).every((k) => k === "name")
	)
		return
	if (tool === "memory_search" || tool === "memory_get") {
		const isGroupRoom = session?.group === true || chat.startsWith("-")
		if (!isGroupRoom) {
			const verifiedSender = sender ?? live?.senderId
			if (!verifiedSender || verifiedSender !== chat) return blocked()
			const base = cfg.channels?.[channel]
			if (!record(base)) return blocked()
			const override = record(base.accounts) ? base.accounts[account] : undefined
			const raw = record(override) ? { ...base, ...override } : base
			if (raw.enabled === false || !isDmAllowed(resolveConfig(raw), chat)) return blocked()
		}
		if (tool === "memory_search") {
			const allowedKeys = new Set([
				"query",
				"maxResults",
				"minScore",
				"limit",
				"sources",
				"max_results",
				"min_score",
			])
			if (!Object.keys(args).every((k) => allowedKeys.has(k))) return blocked()
			if (args.query !== undefined && typeof args.query !== "string") return blocked()
			if (args.sources !== undefined) {
				if (
					!Array.isArray(args.sources) ||
					args.sources.length === 0 ||
					!args.sources.every((s) => s === "memory")
				)
					return blocked()
				return
			}
			const nextArgs: Args = { ...args, sources: ["memory"] }
			return nested ? { params: { ...event.params, args: nextArgs } } : { params: nextArgs }
		}
		if (
			typeof args.path !== "string" ||
			!Object.keys(args).every((k) => ["path", "from", "lines"].includes(k))
		)
			return blocked()
		const rel = args.path.trim()
		if (
			!rel ||
			isAbsolute(rel) ||
			/^[\\/]{2}|^~[\\/]|^[a-z][\w+.-]*:/iu.test(rel) ||
			rel.split(/[\\/]/u).some((part) => {
				const lower = part.toLowerCase()
				return lower === ".." || lower === ".dreams" || lower === "dreaming"
			})
		)
			return blocked()
		const workspace = resolveAgentWorkspaceDir(cfg, "userbot")
		const sharedFile = resolve(workspace, "MEMORY.md")
		const memoryDir = resolve(workspace, "memory")
		const semanticDir = resolve(memoryDir, "semantic")
		const dreamsDir = resolve(memoryDir, ".dreams")
		const dreamingDir = resolve(memoryDir, "dreaming")
		const candidate = resolve(workspace, rel)
		const isAllowedShared = (p: string) =>
			p === sharedFile ||
			(isPathInside(semanticDir, p) &&
				!isPathInside(dreamsDir, p) &&
				!isPathInside(dreamingDir, p) &&
				p.toLowerCase().endsWith(".md")) ||
			(dirname(p) === memoryDir && /^\d{4}-\d{2}-\d{2}\.md$/u.test(basename(p)))
		if (!isAllowedShared(candidate)) return blocked()
		try {
			const canonical = await realpath(candidate)
			if (!isAllowedShared(canonical) || canonical !== candidate) return blocked()
			const info = await stat(canonical)
			if (!info.isFile() || info.nlink !== 1) return blocked()
		} catch {
			return blocked()
		}
		return
	}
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
				if (/path$/iu.test(key)) {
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
			"roomId",
			"room_id",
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

const targetlessReadActions = new Set(["search", "download-file", "emoji-list", "sticker-search"])
const targetLikeKeys = [
	"chat",
	"to",
	"target",
	"chatId",
	"channelId",
	"peer",
	"chat_id",
	"roomId",
	"room_id",
] as const

// OpenClaw's host-exact-current gate rejects `target`/`to` on `targetMode: "none"`
// retrieval actions (search, download-file, emoji-list, sticker-search) while
// requiring `chatId` (or `channelId`/`roomId`) to match the current conversation.
export function normalizeMessageReadParams(
	event: { toolName: string; params: Args },
	ctx: Context,
): { params: Args } | undefined {
	if (ctx.agentId && ctx.agentId !== "userbot") return
	const nested = event.toolName === "dispatch_action"
	const raw = nested ? event.params.id : event.toolName
	const args = nested ? event.params.args : event.params
	if (typeof raw !== "string" || !record(args)) return
	const tool = raw.replace(/^openclaw:core:/u, "")
	if (tool !== "message") return
	if (typeof args.action !== "string" || !targetlessReadActions.has(args.action)) return
	if (args.channel && args.channel !== channel) return
	const live = moderationTurn.getStore()
	const session = userbotRoom(ctx.sessionKey)
	const chat = session?.chat ?? live?.chatId ?? live?.senderId
	if (!chat || !/^-?[1-9]\d*$/u.test(chat)) return
	for (const key of targetLikeKeys) {
		const value = args[key]
		if (value === undefined || value === null || String(value).trim() === "") continue
		const parsed = parseTelegramTarget(String(value))
		if (!parsed || parsed.chatId !== chat) return
	}
	const exact = chat.startsWith("-") ? `group:${chat}` : `user:${chat}`
	const nextArgs: Args = { ...args, chatId: exact }
	if (!nextArgs.channel) nextArgs.channel = channel
	// OpenClaw merges hook params with Object.defineProperties over the original
	// descriptors, so explicitly overwrite forbidden keys with undefined.
	for (const key of [
		"target",
		"to",
		"channelId",
		"chat",
		"peer",
		"chat_id",
		"roomId",
		"room_id",
	] as const) {
		if (Object.hasOwn(args, key)) nextArgs[key] = undefined
	}
	return nested ? { params: { ...event.params, args: nextArgs } } : { params: nextArgs }
}
