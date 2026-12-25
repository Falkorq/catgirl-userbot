import { readFile } from "node:fs/promises"

import type { TelegramClient } from "telegram"
import { Api } from "telegram"
import type { PluginConfig } from "./config.js"
import { throwIfAborted } from "./lifecycle.js"
import {
	extractInboundMedia,
	shiftFormattedEntities,
	sliceFormattedEntities,
	splitFormattedTextForTelegram,
	TELEGRAM_TEXT_LIMIT,
} from "./media.js"
import { formatTelegramText } from "./telegram-format.js"

export interface SendTextOptions {
	/** Already laid out for Telegram. Even [] disables GramJS's default Markdown parser. */
	formattingEntities?: Api.TypeMessageEntity[]
	/**
	 * Internal: entities were produced by this plugin's formatter, so an entity
	 * parse error may safely retry with plainFallbackText.
	 */
	pluginFormatted?: boolean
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

function isPipeTableRow(line: string): boolean {
	const trimmed = line.trim()
	if (!trimmed.includes("|")) return false
	return trimmed.split("|").some((cell) => cell.trim().length > 0)
}

function isRawQuoteLine(line: string): boolean {
	return /^[ \t]*>(?:[ \t]+|$)/.test(line)
}

interface RawChatUnit {
	text: string
	firstLine: number
	lastLine: number
	code?: boolean
}

function rawMultilineBoundaries(lines: string[], units: RawChatUnit[]): Set<number> {
	const blocked = new Set<number>()
	let index = 0
	while (index < units.length) {
		if (units[index]!.code) {
			index++
			continue
		}
		let end = index
		while (
			end + 1 < units.length &&
			!units[end + 1]!.code &&
			units[end]!.lastLine + 1 === units[end + 1]!.firstLine
		)
			end++
		const firstLine = units[index]!.firstLine
		const lastLine = units[end]!.lastLine
		if (lastLine > firstLine) {
			const raw = lines.slice(firstLine, lastLine + 1).join("\n")
			const formatted = formatTelegramText(raw)
			const expectedNewlines = lastLine - firstLine
			const newlineCount = formatted.text.split("\n").length - 1
			if (newlineCount !== expectedNewlines) {
				for (let boundary = firstLine; boundary < lastLine; boundary++) blocked.add(boundary)
			} else {
				let ordinal = 0
				for (let position = 0; position < formatted.text.length; position++) {
					if (formatted.text[position] !== "\n") continue
					const inside = formatted.entities.some(
						(entity) => entity.offset <= position && position < entity.offset + entity.length,
					)
					if (inside) blocked.add(firstLine + ordinal)
					ordinal++
				}
			}
		}
		index = end + 1
	}
	return blocked
}

/**
 * Split conversational lines into bubbles. Keep lists with their introduction
 * and conclusion, and leave the Telegram length limit to splitTextForTelegram.
 * Fenced code blocks, pipe tables, quote blocks and multi-line inline spans stay
 * intact. Merge the tail after `maxParts` bubbles.
 */
export function splitChatTextParts(text: string, maxParts = 4): string[] {
	const normalized = normalizeChatText(text)
	if (!normalized) return []
	const lines = normalized.split("\n")
	const units: RawChatUnit[] = []
	let listItems = 0
	let index = 0
	while (index < lines.length) {
		const line = lines[index]!
		const trimmed = line.trim()
		if (!trimmed) {
			index++
			continue
		}
		if (trimmed.startsWith("```")) {
			let end = index
			if (!(trimmed.length > 3 && trimmed.endsWith("```"))) {
				end = index + 1
				while (end < lines.length && !lines[end]!.trim().startsWith("```")) end++
				if (end >= lines.length) end = lines.length - 1
			}
			units.push({
				text: lines
					.slice(index, end + 1)
					.join("\n")
					.trim(),
				firstLine: index,
				lastLine: end,
				code: true,
			})
			index = end + 1
			continue
		}
		if (isPipeTableRow(trimmed)) {
			let end = index
			while (end + 1 < lines.length && isPipeTableRow(lines[end + 1]!)) end++
			units.push({
				text: lines
					.slice(index, end + 1)
					.map((row) => row.trim())
					.join("\n"),
				firstLine: index,
				lastLine: end,
			})
			index = end + 1
			continue
		}
		if (isRawQuoteLine(line)) {
			let end = index
			while (end + 1 < lines.length && isRawQuoteLine(lines[end + 1]!)) end++
			units.push({
				text: lines
					.slice(index, end + 1)
					.map((row) => row.trim())
					.join("\n"),
				firstLine: index,
				lastLine: end,
			})
			index = end + 1
			continue
		}
		if (/^(?:\d+[.)]|[-•*+])\s+\S/u.test(trimmed)) {
			listItems += 1
			if (listItems >= 2) return [normalized]
		}
		units.push({ text: trimmed, firstLine: index, lastLine: index })
		index++
	}
	if (units.length === 0) return []
	const blocked = rawMultilineBoundaries(lines, units)
	const merged: RawChatUnit[] = []
	for (const unit of units) {
		const previous = merged.at(-1)
		if (
			previous &&
			!previous.code &&
			!unit.code &&
			previous.lastLine + 1 === unit.firstLine &&
			blocked.has(previous.lastLine)
		) {
			previous.text += `\n${unit.text}`
			previous.lastLine = unit.lastLine
		} else {
			merged.push({ ...unit })
		}
	}
	const parts = merged.map((unit) => unit.text)
	if (parts.length <= maxParts) return parts
	return [...parts.slice(0, maxParts - 1), parts.slice(maxParts - 1).join("\n")]
}

export interface FormattedChatPart {
	text: string
	entities: Api.TypeMessageEntity[]
}

export function formatChatText(text: string): FormattedChatPart {
	const normalized = normalizeChatText(text)
	const formatted = formatTelegramText(normalized)
	return { text: formatted.text, entities: formatted.entities }
}

function formattedLineRecords(text: string): Array<{ start: number; end: number }> {
	const lines: Array<{ start: number; end: number }> = []
	let position = 0
	while (true) {
		const newline = text.indexOf("\n", position)
		const end = newline === -1 ? text.length : newline
		lines.push({ start: position, end })
		if (newline === -1) break
		position = newline + 1
	}
	return lines
}

function joinFormattedParts(
	first: FormattedChatPart,
	second: FormattedChatPart,
): FormattedChatPart {
	const offset = first.text.length + 1
	return {
		text: `${first.text}\n${second.text}`,
		entities: [...first.entities, ...shiftFormattedEntities(second.entities, offset)],
	}
}

function combineFormattedParts(parts: readonly FormattedChatPart[]): FormattedChatPart {
	let combined = parts[0]!
	for (let index = 1; index < parts.length; index++) {
		combined = joinFormattedParts(combined, parts[index]!)
	}
	return combined
}

export function splitFormattedChatBubbles(
	formatted: FormattedChatPart,
	maxParts = 4,
): FormattedChatPart[] {
	const { text, entities } = formatted
	if (!text.trim()) return []
	const lines = formattedLineRecords(text)
	const lineTexts = lines.map((line) => text.slice(line.start, line.end).trim())
	const coveredBy = (
		predicate: (entity: Api.TypeMessageEntity) => boolean,
		lineIndex: number,
	): boolean => {
		const line = lines[lineIndex]!
		if (line.end <= line.start) return false
		return entities.some(
			(entity) =>
				predicate(entity) && entity.offset < line.end && line.start < entity.offset + entity.length,
		)
	}
	const codeLine = (lineIndex: number) =>
		coveredBy((entity) => entity instanceof Api.MessageEntityPre, lineIndex)
	const hiddenLine = (lineIndex: number) =>
		coveredBy((entity) => entity instanceof Api.MessageEntitySpoiler, lineIndex)
	const newlineBlocked = new Set<number>()
	for (const entity of entities) {
		for (
			let position = text.indexOf("\n");
			position !== -1;
			position = text.indexOf("\n", position + 1)
		) {
			if (entity.offset <= position && position < entity.offset + entity.length) {
				newlineBlocked.add(position)
			}
		}
	}
	const listItems = lineTexts.filter(
		(_, lineIndex) =>
			!codeLine(lineIndex) &&
			!hiddenLine(lineIndex) &&
			/^(?:\d+[.)]|[-•*+])\s+\S/u.test(lineTexts[lineIndex]!),
	).length
	if (listItems >= 2) {
		const trimmed = text.trim()
		if (!trimmed) return []
		const left = text.length - text.trimStart().length
		return [
			{ text: trimmed, entities: sliceFormattedEntities(entities, left, left + trimmed.length) },
		]
	}
	const tableLine = (lineIndex: number) =>
		!codeLine(lineIndex) && !hiddenLine(lineIndex) && isPipeTableRow(lineTexts[lineIndex]!)
	const groups: Array<{ first: number; last: number }> = []
	let index = 0
	while (index < lines.length) {
		let end = index
		while (end + 1 < lines.length) {
			const boundary = lines[end]!.end
			const blocked =
				newlineBlocked.has(boundary) ||
				(tableLine(end) && tableLine(end + 1)) ||
				(codeLine(end) && codeLine(end + 1))
			if (!blocked) break
			end++
		}
		groups.push({ first: index, last: end })
		index = end + 1
	}
	const parts: FormattedChatPart[] = []
	for (const group of groups) {
		const start = lines[group.first]!.start
		const end = lines[group.last]!.end
		const raw = text.slice(start, end)
		const trimmed = raw.trim()
		if (!trimmed) continue
		const left = raw.length - raw.trimStart().length
		const contentStart = start + left
		const contentEnd = contentStart + trimmed.length
		parts.push({
			text: trimmed,
			entities: sliceFormattedEntities(entities, contentStart, contentEnd),
		})
	}
	if (parts.length <= maxParts) return parts
	return [...parts.slice(0, maxParts - 1), combineFormattedParts(parts.slice(maxParts - 1))]
}

export function formatChatBubbles(text: string, maxParts = 4): FormattedChatPart[] {
	const formatted = formatChatText(text)
	if (!formatted.text.trim()) return []
	return splitFormattedChatBubbles(formatted, maxParts)
}

export function formatChatParts(
	text: string,
	options: { splitParts?: boolean; maxParts?: number; limit?: number } = {},
): FormattedChatPart[] {
	const limit = options.limit ?? TELEGRAM_TEXT_LIMIT
	let parts: FormattedChatPart[]
	if (options.splitParts === false) {
		const formatted = formatChatText(text)
		parts = formatted.text.trim() ? [formatted] : []
	} else {
		parts = formatChatBubbles(text, options.maxParts ?? 4)
	}
	return parts.flatMap((part) => splitFormattedTextForTelegram(part.text, part.entities, limit))
}

export function mergeFormattedParts(
	parts: readonly FormattedChatPart[],
	planned: readonly string[],
): FormattedChatPart[] {
	if (
		planned.length === parts.length &&
		planned.every((text, index) => text === parts[index]!.text)
	) {
		return [...parts]
	}
	const merged: FormattedChatPart[] = []
	let cursor = 0
	for (const target of planned) {
		if (cursor >= parts.length) return [...parts]
		let combined = parts[cursor]!
		let next = cursor + 1
		while (combined.text !== target && next < parts.length) {
			combined = joinFormattedParts(combined, parts[next]!)
			next++
		}
		if (combined.text !== target) return [...parts]
		merged.push(combined)
		cursor = next
	}
	if (cursor !== parts.length) return [...parts]
	return merged
}

const FALLBACK_SPOILER_PLACEHOLDER = "[спойлер скрыт]"

/**
 * Plain-text retry for Telegram entity parse errors: never send raw Markdown
 * or spoiler content, keep link destinations visible instead.
 */
export function plainFallbackText(
	text: string,
	entities: readonly Api.TypeMessageEntity[],
): string {
	const spoilers = entities
		.filter(
			(entity): entity is Api.MessageEntitySpoiler => entity instanceof Api.MessageEntitySpoiler,
		)
		.map((entity) => ({ start: entity.offset, end: entity.offset + entity.length }))
		.sort((a, b) => a.start - b.start)
	const links = entities
		.filter(
			(entity): entity is Api.MessageEntityTextUrl => entity instanceof Api.MessageEntityTextUrl,
		)
		.filter((entity) =>
			spoilers.every(
				(span) => entity.offset + entity.length <= span.start || entity.offset >= span.end,
			),
		)
		.map((entity) => ({ position: entity.offset + entity.length, url: entity.url }))
		.sort((a, b) => a.position - b.position)
	const events: Array<{ start: number; end: number; insert: string }> = []
	let cursor = 0
	for (const span of spoilers) {
		if (span.start < cursor) continue
		events.push({ start: span.start, end: span.end, insert: FALLBACK_SPOILER_PLACEHOLDER })
		cursor = span.end
	}
	const covered = (position: number) =>
		spoilers.some((span) => span.start <= position && position < span.end)
	for (const link of links) {
		if (covered(link.position - 1)) continue
		events.push({ start: link.position, end: link.position, insert: ` (${link.url})` })
	}
	events.sort((a, b) => a.start - b.start || a.end - b.end)
	let result = ""
	cursor = 0
	for (const event of events) {
		if (event.start < cursor) continue
		result += text.slice(cursor, event.start) + event.insert
		cursor = event.end
	}
	return result + text.slice(cursor)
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
		const canRetryPlain = !options.formattingEntities || options.pluginFormatted === true
		if (!canRetryPlain || !formatted?.entities.length || !isMarkdownParseError(error)) throw error
		return (await client.sendMessage(targetPeer, {
			message: plainFallbackText(formatted.text, formatted.entities),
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
		const canRetryPlain = !options.formattingEntities || options.pluginFormatted === true
		if (!canRetryPlain || !formatted?.entities.length || !isMarkdownParseError(error)) throw error
		return (await client.sendFile(targetPeer, {
			file: upload,
			caption: plainFallbackText(formatted.text ?? options.caption ?? "", formatted.entities),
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
