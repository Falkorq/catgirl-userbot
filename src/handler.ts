import { readFile } from "node:fs/promises"

import type { TelegramClient } from "telegram"
import { Api } from "telegram"
import type { PluginConfig } from "./config.js"
import { throwIfAborted } from "./lifecycle.js"
import { extractInboundMedia } from "./media.js"
import { formatTelegramText } from "./telegram-format.js"

export interface SendTextOptions {
	/** Already laid out for Telegram. Even [] disables GramJS's default Markdown parser. */
	formattingEntities?: Api.TypeMessageEntity[]
	replyToMessageId?: number
	peer?: Api.TypeInputPeer | string
	threadId?: number
	silent?: boolean
	applyDelay?: boolean
	signal?: AbortSignal
}

export interface SendMediaOptions extends SendTextOptions {
	caption?: string
	fileName?: string
	forceDocument?: boolean
	audioAsVoice?: boolean
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms))
}

async function applyTypingDelay(
	client: TelegramClient,
	config: PluginConfig,
	targetPeer: Api.TypeInputPeer | string,
	isMedia: boolean,
): Promise<void> {
	if (config.replyDelaySec <= 0) return
	try {
		await client.invoke(
			new Api.messages.SetTyping({
				peer: targetPeer,
				action: isMedia
					? new Api.SendMessageUploadDocumentAction({ progress: 0 })
					: new Api.SendMessageTypingAction(),
			}),
		)
	} catch {}
	await sleep(config.replyDelaySec * 1000)
}

function isMarkdownParseError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error)
	return (
		message.includes("ENTITY_BOUNDS_INVALID") ||
		message.includes("ENTITY_MENTION_USER_INVALID") ||
		message.toLowerCase().includes("parse entities")
	)
}

/**
 * Telegram chats rarely use blank lines between paragraphs. Collapse them
 * outside fenced code blocks so a reply reads as one chat message instead of a
 * formatted document, while leaving code samples intact.
 */
export function normalizeChatText(text: string): string {
	const segments = text.split(/(```[\s\S]*?```)/g)
	return segments
		.map((segment, index) =>
			index % 2 === 1
				? segment
				: segment
						.replace(/^[ \t]+/gm, "")
						.replace(/[ \t]+$/gm, "")
						.replace(/\n{2,}/g, "\n"),
		)
		.join("")
		.trim()
}

/**
 * Split conversational lines into bubbles. Keep lists with their introduction
 * and conclusion, and leave the Telegram length limit to splitTextForTelegram.
 * Fenced code blocks stay intact. Merge the tail after `maxParts` bubbles.
 */
export function splitChatTextParts(text: string, maxParts = 4): string[] {
	const normalized = normalizeChatText(text)
	if (!normalized) return []
	const parts: string[] = []
	let listItems = 0
	let codeBuffer: string | null = null
	const flushCode = (): void => {
		if (codeBuffer?.trim()) parts.push(codeBuffer.trim())
		codeBuffer = null
	}
	for (const line of normalized.split("\n")) {
		const trimmed = line.trim()
		if (codeBuffer !== null) {
			codeBuffer += `\n${line}`
			if (trimmed.startsWith("```")) flushCode()
			continue
		}
		if (trimmed.startsWith("```")) {
			codeBuffer = line
			if (trimmed.length > 3 && trimmed.endsWith("```")) flushCode()
			continue
		}
		if (/^(?:\d+[.)]|[-•])\s+\S/u.test(trimmed)) {
			listItems += 1
			if (listItems >= 2) return [normalized]
		}
		if (trimmed) parts.push(trimmed)
	}
	if (codeBuffer !== null) parts.push(codeBuffer.trim())
	if (parts.length <= maxParts) return parts
	return [...parts.slice(0, maxParts - 1), parts.slice(maxParts - 1).join("\n")]
}

export async function sendTextReply(
	client: TelegramClient,
	config: PluginConfig,
	chatId: string,
	text: string,
	options: SendTextOptions = {},
): Promise<Api.Message> {
	const normalizedText = options.formattingEntities ? text : normalizeChatText(text)
	throwIfAborted(options.signal)
	const targetPeer = options.peer ?? chatId
	if (options.applyDelay !== false) {
		await applyTypingDelay(client, config, targetPeer, false)
	}

	const formatted = options.formattingEntities
		? { text: normalizedText, entities: options.formattingEntities }
		: formatTelegramText(normalizedText)
	const replyTo = options.replyToMessageId ?? options.threadId
	throwIfAborted(options.signal)
	try {
		return (await client.sendMessage(targetPeer, {
			message: formatted.text,
			formattingEntities: formatted.entities,
			parseMode: options.formattingEntities ? undefined : false,
			// GramJS only builds InputReplyToMessage when replyTo is present; a topic
			// message therefore needs the topic root as the reply anchor.
			replyTo,
			topMsgId: options.threadId,
			silent: options.silent,
		})) as Api.Message
	} catch (error) {
		throwIfAborted(options.signal)
		if (options.formattingEntities || !formatted?.entities.length || !isMarkdownParseError(error))
			throw error
		return (await client.sendMessage(targetPeer, {
			message: formatted.entities.some((e) => e instanceof Api.MessageEntityTextUrl)
				? normalizedText
				: formatted.text,
			parseMode: false,
			replyTo,
			topMsgId: options.threadId,
			silent: options.silent,
		})) as Api.Message
	}
}

type NamedBuffer = Buffer & { name?: string }

export async function sendMediaReply(
	client: TelegramClient,
	config: PluginConfig,
	chatId: string,
	file: string | Buffer,
	options: SendMediaOptions = {},
): Promise<Api.Message> {
	throwIfAborted(options.signal)
	const targetPeer = options.peer ?? chatId
	if (options.applyDelay !== false) {
		await applyTypingDelay(client, config, targetPeer, true)
	}

	let upload: string | NamedBuffer = file
	if (Buffer.isBuffer(file) && options.fileName) {
		upload = Object.assign(file, { name: options.fileName }) as NamedBuffer
	}

	const formatted = options.formattingEntities
		? { text: options.caption, entities: options.formattingEntities }
		: options.caption
			? formatTelegramText(options.caption)
			: undefined
	const replyTo = options.replyToMessageId ?? options.threadId
	throwIfAborted(options.signal)
	try {
		return (await client.sendFile(targetPeer, {
			file: upload,
			caption: formatted?.text,
			formattingEntities: formatted?.entities,
			parseMode: false,
			replyTo,
			topMsgId: options.threadId,
			silent: options.silent,
			forceDocument: options.forceDocument,
			voiceNote: options.audioAsVoice,
		})) as Api.Message
	} catch (error) {
		throwIfAborted(options.signal)
		if (options.formattingEntities || !formatted?.entities.length || !isMarkdownParseError(error))
			throw error
		return (await client.sendFile(targetPeer, {
			file: upload,
			caption: formatted.entities.some((e) => e instanceof Api.MessageEntityTextUrl)
				? options.caption
				: formatted.text,
			parseMode: false,
			replyTo,
			topMsgId: options.threadId,
			silent: options.silent,
			forceDocument: options.forceDocument,
			voiceNote: options.audioAsVoice,
		})) as Api.Message
	}
}

/**
 * Downloads a message attachment into memory. Callers must check the native
 * attachment size before invoking this for large files.
 */
export async function downloadMediaBuffer(
	client: TelegramClient,
	message: Api.Message,
	maxBytes: number,
): Promise<Buffer | undefined> {
	try {
		if (!message.media) return undefined
		const attachment = extractInboundMedia(message)
		if (attachment?.fileSize !== undefined && attachment.fileSize > maxBytes) return undefined
		const result = await client.downloadMedia(message)
		if (!result) return undefined
		const buffer = typeof result === "string" ? await readFile(result) : result
		if (buffer.byteLength > maxBytes) return undefined
		return buffer
	} catch {
		return undefined
	}
}
