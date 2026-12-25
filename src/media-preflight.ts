import { realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { isAbsolute, parse, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { resolveAgentWorkspaceDir } from "openclaw/plugin-sdk/agent-runtime"
import type { OpenClawConfig } from "openclaw/plugin-sdk/core"
import { getAgentScopedMediaLocalRootsForSources } from "openclaw/plugin-sdk/media-local-roots"
import { isPathInside, openLocalFileSafely } from "openclaw/plugin-sdk/security-runtime"
import { isDmAllowed, isGroupChatAllowed, resolveConfig } from "./config.js"
import { parseTelegramTarget } from "./targets.js"

type Args = Record<string, unknown>
type Context = {
	agentId?: string
	sessionKey?: string
	requester?: { channel?: string; accountId?: string }
	abortSignal?: AbortSignal
}
const channel = "telegram-userbot"
const attachmentKeys = [
	"media",
	"mediaUrl",
	"media_url",
	"path",
	"filePath",
	"file_path",
	"fileUrl",
	"file_url",
	"url",
]
const record = (v: unknown): v is Args => !!v && typeof v === "object" && !Array.isArray(v)

function sources(args: Args): string[] {
	const list = Array.isArray(args.mediaUrls) ? args.mediaUrls : args.media_urls
	const items = Array.isArray(args.attachments) ? args.attachments : []
	const files: string[] = []
	for (const item of items) {
		if (!record(item)) continue
		const source = attachmentKeys
			.map((key) => item[key])
			.find((v) => typeof v === "string" && v.trim())
		if (typeof source === "string") files.push(source.trim())
	}
	if (Array.isArray(list)) {
		for (const source of list)
			if (typeof source === "string" && source.trim()) files.push(source.trim())
	}
	return files
}

function localPath(source: string, workspace: string) {
	let path = source.replace(/^MEDIA\s*:(?!\/\/)\s*/iu, "")
	if (/^file:/iu.test(path)) {
		const url = new URL(path)
		if (url.host) throw Error("network path")
		path = fileURLToPath(url)
	}
	if (/^[a-z][\w+.-]*:/iu.test(path) && !isAbsolute(path)) return
	if (/^[\\/]{2}/u.test(path)) throw Error("network path")
	return /^~[\\/]/u.test(path) ? resolve(homedir(), path.slice(2)) : resolve(workspace, path)
}

const IMAGE_EXT_PATTERN = /\.(?:jpe?g|png|webp|gif|bmp|avif|tiff?|heic|heif)$/iu
const NON_IMAGE_EXT_PATTERN =
	/\.(?:mp4|mov|mkv|webm|avi|m4v|3gp|mp3|ogg|oga|opus|wav|flac|m4a|aac|pdf|zip|rar|7z|tar|gz|docx?|xlsx?|pptx?|txt|json|csv|tgs|bin)$/iu

// OpenClaw can split one message tool batch into separate adapter calls.
// Check every local file before the first call. Never fetch a URL, forward
// a file handle or weaken the actual sender's independent media checks.
export async function guardMediaPreflight(
	event: { toolName: string; params: Args },
	ctx: Context,
	cfg: OpenClawConfig,
): Promise<{ block: true; blockReason: string } | undefined> {
	const nested = event.toolName === "dispatch_action"
	const name = nested ? event.params.id : event.toolName
	const args = nested ? event.params.args : event.params
	if (
		(name === "view_image" || name === "image" || name === "openclaw:core:view_image") &&
		record(args)
	) {
		const candidate = [args.path, args.image, args.filePath, args.url].find(
			(v): v is string => typeof v === "string" && v.trim().length > 0,
		)
		if (candidate) {
			const cleanPath = candidate.trim().split(/[?#]/, 1)[0] ?? candidate.trim()
			if (!IMAGE_EXT_PATTERN.test(cleanPath) && NON_IMAGE_EXT_PATTERN.test(cleanPath)) {
				return {
					block: true,
					blockReason:
						"Инструмент view_image принимает только изображения (jpg, png, webp, gif). Видео, аудио, документы и .tgs напрямую смотреть нельзя.",
				}
			}
		}
		return
	}
	if (name !== "message" && name !== "openclaw:core:message") return
	if (!record(args) || args.action !== "send" || args.dryRun === true) return
	if (
		(ctx.agentId && ctx.agentId !== "userbot") ||
		(ctx.requester?.channel && ctx.requester.channel !== channel)
	)
		return
	const match =
		/^agent:userbot:telegram-userbot:(?:([^:]+):)?(group|direct|user):(-?[1-9]\d*)(?::thread:\d+)?$/u.exec(
			ctx.sessionKey ?? "",
		)
	if (!match || (args.channel && args.channel !== channel)) return
	const [, account, kind, id] = match
	const accountId = account ?? ctx.requester?.accountId ?? "default"
	if (
		(account && ctx.requester?.accountId && account !== ctx.requester.accountId) ||
		(args.accountId && args.accountId !== accountId)
	)
		return
	for (const to of [args.target, args.to, args.chatId]) {
		if (to === undefined) continue
		const target = parseTelegramTarget(String(to))
		if (target?.chatId !== id || (target.chatType === "group") !== (kind === "group")) return
	}
	const batch = sources(args)
	if (batch.length < 2) return
	const base = cfg.channels?.[channel]
	if (!record(base)) return
	const override = record(base.accounts) ? base.accounts[accountId] : undefined
	const raw = record(override) ? { ...base, ...override } : base
	if (raw.enabled === false) return
	const config = resolveConfig(raw)
	if (kind === "group" ? !isGroupChatAllowed(config, id) : !isDmAllowed(config, id)) return
	let index = 1
	try {
		const workspace = resolveAgentWorkspaceDir(cfg, "userbot")
		for (const [i, source] of batch.entries()) {
			index = i + 1
			ctx.abortSignal?.throwIfAborted()
			const filePath = localPath(source, workspace)
			if (!filePath) continue
			const roots = getAgentScopedMediaLocalRootsForSources({
				cfg,
				agentId: "userbot",
				// Match SDK expansion for explicit file paths only. Resolving
				// "../" against the workspace must not grant its parent as a root.
				mediaSources: [source],
			})
			const allowed = (path: string) =>
				roots.some((root) => root !== parse(root).root && isPathInside(root, path))
			if (!allowed(await realpath(filePath))) throw Error("outside roots")
			const file = await openLocalFileSafely({ filePath })
			try {
				if (
					!allowed(file.realPath) ||
					!file.stat.isFile() ||
					file.stat.size < 1 ||
					file.stat.size > config.maxOutboundMediaBytes
				)
					throw Error("invalid file")
			} finally {
				await file[Symbol.asyncDispose]()
			}
		}
	} catch {
		return {
			block: true,
			blockReason: `Вложение №${index} недоступно или превышает лимит. Из этой попытки ничего не отправлено. Проверь файлы в рабочей папке и отправь подборку один раз.`,
		}
	}
}
