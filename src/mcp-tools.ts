import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { pathToFileURL } from "node:url"

import { Type } from "typebox"
import { type LinkedReply, recordLinkedReply } from "./link-receipt.js"

export interface McpSchemaField {
	description?: string
	safeParse: (value: unknown) => {
		success: boolean
		data?: unknown
		error?: {
			issues?: Array<{ message?: string; path?: Array<string | number> }>
		}
	}
	_def?: {
		type?: string
		description?: string
		innerType?: McpSchemaField
		element?: McpSchemaField
		entries?: Record<string, string>
		options?: string[]
		in?: McpSchemaField
		out?: McpSchemaField
	}
}

export interface McpToolContent {
	type: string
	text?: string
	data?: string
	mimeType?: string
}

export interface McpToolResult {
	content?: McpToolContent[]
	isError?: boolean
}

export interface CapturedMcpTool {
	name: string
	description: string
	inputSchema: Record<string, McpSchemaField>
	annotations?: {
		readOnlyHint?: boolean
		destructiveHint?: boolean
		openWorldHint?: boolean
	}
	handler: (args: Record<string, unknown>) => Promise<McpToolResult>
}

export type McpToolCatalog = Map<string, CapturedMcpTool>

interface ToolsModule {
	registerTools: (
		server: {
			registerTool: (
				name: string,
				config: {
					description?: string
					inputSchema?: Record<string, McpSchemaField>
					annotations?: CapturedMcpTool["annotations"]
				},
				handler: (args: Record<string, unknown>) => Promise<McpToolResult>,
			) => void
		},
		telegram: unknown,
	) => void
}

const BLOCKED_TOOLS = new Set([
	"telegram-login",
	"telegram-logout",
	"telegram-terminate-session",
	"telegram-clear-session",
	"telegram-get-sessions",
])

const HIGH_RISK_WRITE_TOOLS = new Set([
	"telegram-leave-group",
	"telegram-set-admin",
	"telegram-remove-admin",
	"telegram-delete-profile-photo",
	"telegram-delete-folder",
	"telegram-delete-business-chat-link",
	"telegram-close-poll",
	"telegram-block-user",
	"telegram-report-spam",
	"telegram-set-auto-delete",
	"telegram-set-privacy",
	"telegram-set-global-privacy-settings",
	"telegram-ban-user",
	"telegram-kick-user",
])

// Non-read-only tools that are ordinary chat sends/edits or read-state updates.
// Every other write tool requires explicit confirmation, so new catalog tools
// are gated by default.
export const MCP_SAFE_WRITE_TOOLS: ReadonlySet<string> = new Set([
	"telegram-send-message",
	"telegram-send-file",
	"telegram-send-album",
	"telegram-send-reaction",
	"telegram-send-sticker",
	"telegram-send-voice",
	"telegram-send-video-note",
	"telegram-send-dice",
	"telegram-send-location",
	"telegram-send-contact",
	"telegram-send-venue",
	"telegram-send-typing",
	"telegram-edit-message",
	"telegram-mark-as-read",
	"telegram-mark-dialog-unread",
	"telegram-get-unread-mentions",
	"telegram-get-unread-reactions",
	"telegram-read-stories",
])

const PAID_TOOL_PATTERN = /paid-reaction|stars|gift|topup|top-up|subscription|premium/i

export function mcpToolRequiresConfirmation(
	tool: Pick<CapturedMcpTool, "name" | "annotations">,
): boolean {
	if (tool.annotations?.readOnlyHint === true) return false
	if (tool.annotations?.destructiveHint === true || HIGH_RISK_WRITE_TOOLS.has(tool.name))
		return true
	if (PAID_TOOL_PATTERN.test(tool.name)) return true
	return !MCP_SAFE_WRITE_TOOLS.has(tool.name)
}

let toolsModulePromise: Promise<ToolsModule> | null = null
const catalogCache = new WeakMap<object, Promise<McpToolCatalog>>()

function loadToolsModule(): Promise<ToolsModule> {
	if (toolsModulePromise) return toolsModulePromise
	toolsModulePromise = (async () => {
		const require = createRequire(import.meta.url)
		const entry = require.resolve("@overpod/mcp-telegram")
		const toolsEntry = join(dirname(entry), "tools", "index.js")
		const module = (await import(pathToFileURL(toolsEntry).href)) as Partial<ToolsModule>
		if (typeof module.registerTools !== "function") {
			throw new Error(
				"[telegram-userbot] @overpod/mcp-telegram does not expose the expected tools entry",
			)
		}
		return module as ToolsModule
	})().catch((error) => {
		toolsModulePromise = null
		throw error
	})
	return toolsModulePromise
}

export function loadMcpToolCatalog(telegram: object): Promise<McpToolCatalog> {
	const cached = catalogCache.get(telegram)
	if (cached) return cached
	const promise = (async () => {
		const module = await loadToolsModule()
		const tools: McpToolCatalog = new Map()
		module.registerTools(
			{
				registerTool(name, config, handler) {
					tools.set(name, {
						name,
						description: config.description ?? name,
						inputSchema: config.inputSchema ?? {},
						annotations: config.annotations,
						handler,
					})
				},
			},
			telegram,
		)
		return tools
	})().catch((error) => {
		catalogCache.delete(telegram)
		throw error
	})
	catalogCache.set(telegram, promise)
	return promise
}

export function normalizeMcpActionName(action: string): string {
	const trimmed = action.trim()
	if (!trimmed) return ""
	if (trimmed === "help") return "help"
	return trimmed.startsWith("telegram-") ? trimmed : `telegram-${trimmed}`
}

function unwrapSchema(schema: McpSchemaField): McpSchemaField {
	let current = schema
	for (let depth = 0; depth < 8; depth += 1) {
		const type = current._def?.type
		if (type === "optional" || type === "default" || type === "nullable" || type === "readonly") {
			if (!current._def?.innerType) break
			current = current._def.innerType
			continue
		}
		break
	}
	return current
}

function describeFieldType(schema: McpSchemaField): string {
	const current = unwrapSchema(schema)
	const type = current._def?.type
	if (type === "string") return "string"
	if (type === "number" || type === "bigint") return type
	if (type === "boolean") return "boolean"
	if (type === "enum") {
		const entries = current._def?.entries
		const options = current._def?.options
		const values = entries ? Object.keys(entries) : (options ?? [])
		return values.length > 0 ? `enum(${values.join("|")})` : "enum"
	}
	if (type === "array") {
		return current._def?.element ? `array<${describeFieldType(current._def.element)}>` : "array"
	}
	if (type === "object" || type === "record" || type === "map" || type === "tuple") {
		return "object"
	}
	if (type === "pipe") {
		return current._def?.in ? describeFieldType(current._def.in) : "value"
	}
	if (type === "union" || type === "intersection") return "value"
	return type ?? "value"
}

function describeField(schema: McpSchemaField): string {
	const probe = schema.safeParse(undefined)
	const optional = probe.success
	const defaultValue =
		probe.success && probe.data !== undefined ? `, default=${JSON.stringify(probe.data)}` : ""
	const description = schema.description ?? schema._def?.description ?? ""
	return `${describeFieldType(schema)}${optional ? ", optional" : ", required"}${defaultValue}${description ? `: ${description}` : ""}`
}

export function describeMcpTool(tool: CapturedMcpTool): string {
	const params = Object.entries(tool.inputSchema).map(
		([name, schema]) => `- ${name} (${describeField(schema)})`,
	)
	return [
		tool.name,
		tool.description,
		"",
		"Parameters:",
		params.length > 0 ? params.join("\n") : "- none",
		"",
		"Pass parameters under the `params` object.",
	].join("\n")
}

export function listMcpTools(catalog: McpToolCatalog): string {
	const names = Array.from(catalog.keys()).sort()
	const lines = names.map((name) => {
		const tool = catalog.get(name)
		const firstLine = (tool?.description ?? "").split("\n")[0]?.slice(0, 110) ?? ""
		return `- ${name}: ${firstLine}`
	})
	return [
		`Telegram actions (${names.length}).`,
		"Use action=help name=<action> for parameters, then call this tool with that action and params.",
		"",
		...lines,
	].join("\n")
}

const FIELD_ALIASES: Record<string, readonly string[]> = {
	chatId: ["chat", "to", "target", "channelId", "peer", "chat_id"],
	userId: ["user_id", "user", "targetUserId", "target_user_id"],
	messageId: ["message_id", "msgId", "id"],
	text: ["message", "body"],
	shortName: ["stickerSet", "set", "pack"],
	query: ["q", "search"],
	emoji: ["reaction"],
	limit: ["count"],
	replyTo: ["reply_to"],
	topicId: ["threadId", "topic_id"],
}

function normalizeFieldAliases(
	tool: CapturedMcpTool,
	input: Record<string, unknown>,
): Record<string, unknown> {
	const normalized = { ...input }
	for (const [canonical, aliases] of Object.entries(FIELD_ALIASES)) {
		if (!(canonical in tool.inputSchema) || normalized[canonical] !== undefined) continue
		for (const alias of aliases) {
			if (normalized[alias] !== undefined) {
				normalized[canonical] = normalized[alias]
				break
			}
		}
	}
	return normalized
}

function coerceFieldValue(schema: McpSchemaField, value: unknown): unknown {
	const current = unwrapSchema(schema)
	const type = current._def?.type
	if (type === "string" && typeof value === "number") return String(value)
	if (type === "number" && typeof value === "string" && value.trim()) {
		const parsed = Number(value)
		if (Number.isFinite(parsed)) return parsed
	}
	if (type === "boolean" && (value === "true" || value === "false")) {
		return value === "true"
	}
	if (type === "array" && value !== undefined) {
		const items = Array.isArray(value) ? value : [value]
		const element = current._def?.element
		return element ? items.map((item) => coerceFieldValue(element, item)) : items
	}
	return value
}

const CHAT_TARGET_PREFIX = /^(?:telegram-userbot|telegram|group|g|channel|chat|user|u|dm):/i

function isChatTargetKey(key: string): boolean {
	const lower = key.toLowerCase()
	return (
		lower === "chat" ||
		lower === "peer" ||
		lower === "target" ||
		lower === "to" ||
		lower === "channelid" ||
		lower === "chat_id" ||
		lower.endsWith("_chat_id") ||
		lower.endsWith("chatid") ||
		lower.endsWith("chat")
	)
}

function normalizeChatTarget(value: unknown): unknown {
	if (typeof value !== "string") return value
	const trimmed = value.trim()
	const stripped = trimmed.replace(CHAT_TARGET_PREFIX, "").trim()
	return stripped || trimmed
}

function normalizeChatTargets(input: Record<string, unknown>): Record<string, unknown> {
	const normalized = { ...input }
	for (const [key, value] of Object.entries(normalized)) {
		if (isChatTargetKey(key)) normalized[key] = normalizeChatTarget(value)
	}
	return normalized
}

export function parseMcpToolParams(
	tool: CapturedMcpTool,
	input: Record<string, unknown>,
): Record<string, unknown> {
	const parsed: Record<string, unknown> = {}
	const issues: string[] = []
	const normalized = normalizeChatTargets(normalizeFieldAliases(tool, input))
	for (const [key, schema] of Object.entries(tool.inputSchema)) {
		const result = schema.safeParse(coerceFieldValue(schema, normalized[key]))
		if (result.success) {
			if (result.data !== undefined) parsed[key] = result.data
			continue
		}
		const message =
			result.error?.issues
				?.map((issue) => issue.message)
				.filter(Boolean)
				.join("; ") || "invalid value"
		issues.push(`${key}: ${message}`)
	}
	if (issues.length > 0) {
		throw new Error(
			`[telegram-userbot] Invalid parameters for ${tool.name}:\n${issues.join("\n")}\n\n${describeMcpTool(tool)}`,
		)
	}
	return parsed
}

function mapResult(
	tool: CapturedMcpTool,
	result: McpToolResult,
): {
	content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>
	details: Record<string, unknown>
} {
	const text = (result.content ?? [])
		.filter((item) => item.type === "text")
		.map((item) => item.text ?? "")
		.join("\n")
		.trim()
	if (result.isError) {
		throw new Error(text || `[telegram-userbot] ${tool.name} failed`)
	}
	const content: Array<
		{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
	> = []
	for (const item of result.content ?? []) {
		if (item.type === "image" && item.data && item.mimeType) {
			content.push({ type: "image", data: item.data, mimeType: item.mimeType })
		} else {
			content.push({ type: "text", text: item.text ?? `[${item.type}]` })
		}
	}
	const mappedContent = content.length > 0 ? content : [{ type: "text" as const, text: "Done." }]
	return {
		content: mappedContent,
		details: {
			tool: tool.name,
			action: tool.name.replace(/^telegram-/, ""),
			paid: PAID_TOOL_PATTERN.test(tool.name),
		},
	}
}

export async function callMcpTool(params: {
	catalog: McpToolCatalog
	action: string
	args?: Record<string, unknown>
	confirm?: boolean
	linkedReply?: LinkedReply
	onGroupReply?: (args: Record<string, unknown>, text: string) => void
}): Promise<{
	content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>
	details: Record<string, unknown>
}> {
	const name = normalizeMcpActionName(params.action)
	const tool = params.catalog.get(name)
	if (!tool) {
		throw new Error(
			`[telegram-userbot] Unknown Telegram action "${params.action}". Use action=help to list actions.`,
		)
	}
	if (BLOCKED_TOOLS.has(tool.name)) {
		throw new Error(
			`[telegram-userbot] ${tool.name} is disabled in this integration; use the OpenClaw CLI for session management`,
		)
	}
	const readOnly = tool.annotations?.readOnlyHint === true
	const paid = !readOnly && PAID_TOOL_PATTERN.test(tool.name)
	if (mcpToolRequiresConfirmation(tool) && params.confirm !== true) {
		const reason = paid
			? "This action can spend Telegram Stars or change paid subscriptions"
			: "This action changes Telegram account or chat state"
		throw new Error(
			`[telegram-userbot] ${reason}. Ask the owner explicitly, then repeat with confirm=true.`,
		)
	}
	const args = params.args ?? {}
	const input =
		params.confirm === true &&
		Object.hasOwn(tool.inputSchema, "confirm") &&
		args.confirm === undefined
			? { ...args, confirm: true }
			: args
	const parsed = parseMcpToolParams(tool, input)
	const result = await tool.handler(parsed)
	const mapped = mapResult(tool, result)
	if (tool.name === "telegram-send-message") {
		const first = mapped.content[0]
		if (first?.type !== "text") return mapped
		// The observer sees the original receipt and only routing fields. It must
		// never turn a successful external send into a retriable tool failure.
		if (params.onGroupReply) {
			const { chatId, replyTo, topicId } = parsed
			try {
				params.onGroupReply({ chatId, replyTo, topicId }, first.text)
			} catch {}
		}
		if (params.linkedReply && recordLinkedReply(params.linkedReply, parsed, first.text)) {
			first.text +=
				"\nОтвет на сообщение по текущей ссылке подтверждён. Название чата не возвращалось. Скажи коротко, без названия."
		}
	}
	return mapped
}

export const TELEGRAM_USERBOT_TOOL_PARAMETERS = Type.Object({
	action: Type.String({
		description:
			"Action name without the telegram- prefix, for example send-message or read-messages. Use help to list all actions.",
	}),
	params: Type.Optional(
		Type.Record(Type.String(), Type.Unknown(), {
			description: "Action parameters. Use action=help name=<action> to see the required fields.",
		}),
	),
	name: Type.Optional(
		Type.String({
			description: "Action name to describe when action=help.",
		}),
	),
	confirm: Type.Optional(
		Type.Boolean({
			description:
				"Set true only after the user explicitly approved a destructive, paid or account/chat-changing action.",
		}),
	),
})
