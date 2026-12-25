import { Api } from "telegram"

// GramJS defaults to a Markdown parser even for undefined parseMode. Its md2
// implementation also consumes pairs of hyphens, including those inside URLs.
// Only turn complete, unambiguous spans into native UTF-16 Telegram entities.
const inline =
	/(?<![\p{L}\d_*~|])(\*\*|__|~~|\*|_|~)(?![\s_*~|])([^\n]*?\S)\1(?![\p{L}\d_*~|]|\.\w{1,8}\b)/uy
const spoiler = /(?<![\p{L}\d_*~|])\|\|(?![\s_*~|])([\s\S]*?\S)\|\|(?![\p{L}\d_*~|]|\.\w{1,8}\b)/uy
const address = /(?:https?:\/\/|tg:\/\/|www\.|(?:t|telegram)\.me\/)\S+/iuy
const label = /\[([^\]\n]{1,512})\]\((https?:\/\/(?:[^\s<>()]|\([^\s<>()]*\))+)\)/iuy
const code =
	/\x60\x60\x60([\w.+#-]{0,40})[ \t]*\r?\n([\s\S]+?)\x60\x60\x60|\x60(?!\x60)([^\x60\n]+)\x60/uy
const quotePrefix = /[ \t]*> ?/y
const suspiciousContent = /https?:\/\/|www\.|t\.me\/|\x60/u
const SPOILER_PLACEHOLDER = "[спойлер скрыт]"

function at(pattern: RegExp, input: string, i: number) {
	pattern.lastIndex = i
	return pattern.exec(input)
}

interface SpoilerSpan {
	start: number
	end: number
}

interface ParsedSegment {
	text: string
	entities: Api.TypeMessageEntity[]
	spoilers: SpoilerSpan[]
}

function readQuoteBlock(input: string, start: number): { content: string; next: number } {
	let content = ""
	let lines = 0
	let pos = start
	while (true) {
		const prefix = at(quotePrefix, input, pos)
		if (!prefix) break
		const newline = input.indexOf("\n", pos)
		const end = newline === -1 ? input.length : newline
		if (lines > 0) content += "\n"
		content += input.slice(pos + prefix[0].length, end)
		lines += 1
		if (newline === -1) {
			pos = input.length
			break
		}
		const next = newline + 1
		if (!at(quotePrefix, input, next)) {
			pos = newline
			break
		}
		pos = next
	}
	return { content, next: pos }
}

function inlineEntity(marker: string, offset: number, length: number): Api.TypeMessageEntity {
	if (marker === "~~" || marker === "~") return new Api.MessageEntityStrike({ offset, length })
	if (marker === "**") return new Api.MessageEntityBold({ offset, length })
	if (marker === "__") return new Api.MessageEntityUnderline({ offset, length })
	return new Api.MessageEntityItalic({ offset, length })
}

function parseSegment(input: string, allowBlockquotes: boolean, baseOffset = 0): ParsedSegment {
	const entities: Api.TypeMessageEntity[] = []
	const spoilers: SpoilerSpan[] = []
	let text = ""
	for (let i = 0; i < input.length; ) {
		const offset = baseOffset + text.length
		if (allowBlockquotes && (i === 0 || input[i - 1] === "\n") && at(quotePrefix, input, i)) {
			const block = readQuoteBlock(input, i)
			const inner = parseSegment(block.content, false, offset)
			text += inner.text
			if (inner.text.length > 0) {
				entities.push(new Api.MessageEntityBlockquote({ offset, length: inner.text.length }))
			}
			entities.push(...inner.entities)
			spoilers.push(...inner.spoilers)
			i = block.next
			continue
		}
		if (input[i] === "\x60") {
			const match = at(code, input, i)
			if (match) {
				const value = match[2] ?? match[3]
				text += value
				entities.push(
					match[2] !== undefined
						? new Api.MessageEntityPre({ offset, length: value.length, language: match[1] })
						: new Api.MessageEntityCode({ offset, length: value.length }),
				)
				i += match[0].length
				continue
			}
		}
		if (input[i] === "[") {
			const link = at(label, input, i)
			if (link && !link[1].includes("://") && link[1].trim() && !/[\p{Cc}\p{Cf}]/u.test(link[2])) {
				try {
					const url = new URL(link[2])
					if (
						!url.username &&
						!url.password &&
						(link[2].match(/\(/g)?.length ?? 0) === (link[2].match(/\)/g)?.length ?? 0)
					) {
						text += link[1]
						entities.push(
							new Api.MessageEntityTextUrl({ offset, length: link[1].length, url: link[2] }),
						)
						i += link[0].length
						continue
					}
				} catch {
					/* Keep the original text for a malformed target. */
				}
			}
		}
		const url = at(address, input, i)
		if (url) {
			text += url[0]
			i += url[0].length
			continue
		}
		if (input.startsWith("||", i)) {
			const match = at(spoiler, input, i)
			if (match && !match[1].includes("||") && !suspiciousContent.test(match[1])) {
				const value = match[1]
				text += value
				entities.push(new Api.MessageEntitySpoiler({ offset, length: value.length }))
				spoilers.push({ start: offset, end: offset + value.length })
				i += match[0].length
				continue
			}
		}
		if ("*_~".includes(input[i])) {
			const match = at(inline, input, i)
			if (match && !match[2].includes(match[1]) && !suspiciousContent.test(match[2])) {
				const value = match[2]
				text += value
				entities.push(inlineEntity(match[1], offset, value.length))
				i += match[0].length
				continue
			}
		}
		text += input[i++]
	}
	return { text, entities, spoilers }
}

function replaceSpoilers(text: string, spoilers: SpoilerSpan[]): string {
	if (spoilers.length === 0) return text
	let result = ""
	let cursor = 0
	for (const span of [...spoilers].sort((a, b) => a.start - b.start)) {
		if (span.start < cursor) continue
		result += text.slice(cursor, span.start) + SPOILER_PLACEHOLDER
		cursor = span.end
	}
	return result + text.slice(cursor)
}

export function formatTelegramText(input: string) {
	const { text, entities, spoilers } = parseSegment(input, true)
	if (!text.trim()) return { text, entities: [] }
	if (entities.length > 100) return { text: replaceSpoilers(text, spoilers), entities: [] }
	return { text, entities }
}
