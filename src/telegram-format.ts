import { Api } from "telegram"

// GramJS defaults to a Markdown parser even for undefined parseMode. Its md2
// implementation also consumes pairs of hyphens, including those inside URLs.
// Only turn complete, unambiguous spans into native UTF-16 Telegram entities.

const LINK_PATTERN = /\[([^\]\n]{1,512})\]\((https?:\/\/(?:[^\s<>()]|\([^\s<>()]*\))+)\)/iuy
const ADDRESS_PATTERN = /(?:https?:\/\/|tg:\/\/|www\.|(?:t|telegram)\.me\/)\S+/iuy
const FENCED_CODE_PATTERN = /\x60\x60\x60([\w.+#-]{0,40})[ \t]*\r?\n([\s\S]+?)\x60\x60\x60/uy
const INLINE_CODE_PATTERN = /\x60(?!\x60)([^\x60\n]+)\x60/uy
const HEADING_PATTERN = /[ \t]*(#{1,6})[ \t]+(?=\S)/uy
const BULLET_PATTERN = /[ \t]*[*+][ \t]+(?=\S)/uy
const DUNDER_PATTERN = /^__([\p{L}\p{N}_]+?)__/u
const EXTENSION_PATTERN = /^\.\w{1,8}(?!\w)/u
const SPOILER_PLACEHOLDER = "[спойлер скрыт]"
const MAX_NESTING = 24

// Common Python/JS dunder identifiers that look like `__underline__` but are
// code names, not Markdown emphasis.
const CODE_DUNDERS = new Set([
	"all",
	"and",
	"annotations",
	"aenter",
	"aexit",
	"aiter",
	"anext",
	"author",
	"await",
	"add",
	"abs",
	"bool",
	"builtins",
	"bytes",
	"cached",
	"call",
	"ceil",
	"class",
	"class_getitem",
	"complex",
	"copyright",
	"date",
	"del",
	"delattr",
	"delete",
	"description",
	"dict",
	"dir",
	"divmod",
	"doc",
	"email",
	"enter",
	"eq",
	"exit",
	"file",
	"float",
	"floor",
	"floordiv",
	"format",
	"future",
	"ge",
	"get",
	"getattr",
	"getattribute",
	"getitem",
	"gt",
	"hash",
	"iadd",
	"iand",
	"ifloordiv",
	"ilshift",
	"imatmul",
	"imod",
	"imul",
	"import",
	"index",
	"init",
	"init_subclass",
	"int",
	"invert",
	"ior",
	"ipow",
	"irshift",
	"isub",
	"itruediv",
	"iter",
	"ixor",
	"le",
	"len",
	"length_hint",
	"license",
	"loader",
	"lshift",
	"lt",
	"main",
	"maintainer",
	"matmul",
	"missing",
	"mod",
	"module",
	"mul",
	"name",
	"ne",
	"neg",
	"new",
	"next",
	"or",
	"package",
	"path",
	"pos",
	"pow",
	"pycache",
	"qualname",
	"radd",
	"rand",
	"rdivmod",
	"repr",
	"reversed",
	"rfloordiv",
	"rlshift",
	"rmatmul",
	"rmod",
	"rmul",
	"round",
	"ror",
	"rpow",
	"rrshift",
	"rshift",
	"rsub",
	"rtruediv",
	"rxor",
	"set",
	"set_name",
	"setattr",
	"setitem",
	"slots",
	"spec",
	"status",
	"str",
	"sub",
	"tests",
	"mocks",
	"snapshots",
	"title",
	"trunc",
	"truediv",
	"version",
	"xor",
])

interface SpoilerSpan {
	start: number
	end: number
}

interface InlineResult {
	text: string
	entities: Api.TypeMessageEntity[]
	spoilers: SpoilerSpan[]
}

interface RangeResult extends InlineResult {
	next: number
	closed: boolean
}

interface StopMarker {
	marker: string
	kind: "emphasis"
	/** True when an enclosing span may consume marker characters after this close. */
	nested: boolean
}

interface InlineContext {
	allowBlockquotes: boolean
	allowLineBlocks: boolean
	allowSpoilers: boolean
	/** True when parsing the contents of an enclosing inline span. */
	insideSpan: boolean
	inSpoiler: boolean
	/** Shared work budget so pathological marker runs cannot backtrack forever. */
	work: { remaining: number }
}

const TOP_LEVEL: Omit<InlineContext, "work"> = {
	allowBlockquotes: true,
	allowLineBlocks: true,
	allowSpoilers: true,
	insideSpan: false,
	inSpoiler: false,
}

function at(pattern: RegExp, input: string, index: number): RegExpExecArray | null {
	pattern.lastIndex = index
	return pattern.exec(input)
}

function shiftEntity(entity: Api.TypeMessageEntity, offset: number): Api.TypeMessageEntity {
	entity.offset += offset
	return entity
}

function appendResult(out: RangeResult, child: InlineResult, offset: number): void {
	out.text += child.text
	for (const entity of child.entities) out.entities.push(shiftEntity(entity, offset))
	for (const span of child.spoilers) {
		out.spoilers.push({ start: span.start + offset, end: span.end + offset })
	}
}

function pushSpoiler(out: RangeResult, child: InlineResult, offset: number): void {
	if (child.text.length > 0) {
		out.entities.push(new Api.MessageEntitySpoiler({ offset, length: child.text.length }))
	}
	out.spoilers.push({ start: offset, end: offset + child.text.length })
	appendResult(out, child, offset)
}

function parseFragment(input: string, context: InlineContext, depth: number): InlineResult {
	const parsed = parseRange(input, 0, undefined, context, depth)
	return { text: parsed.text, entities: parsed.entities, spoilers: parsed.spoilers }
}

function quoteLineStart(input: string, position: number): number | null {
	if (position > 0 && input[position - 1] !== "\n") return null
	let cursor = position
	while (input[cursor] === " " || input[cursor] === "\t") cursor++
	if (input[cursor] !== ">") return null
	cursor++
	if (cursor < input.length && input[cursor] !== "\n") {
		if (input[cursor] !== " " && input[cursor] !== "\t") return null
		cursor++
	}
	return cursor
}

function readQuoteBlock(
	input: string,
	start: number,
): { content: string; next: number; rawEnd: number } {
	const lines: string[] = []
	let pos = start
	let rawEnd = start
	while (true) {
		const contentStart = quoteLineStart(input, pos)
		if (contentStart === null) break
		const newline = input.indexOf("\n", pos)
		const lineEnd = newline === -1 ? input.length : newline
		lines.push(input.slice(contentStart, lineEnd))
		rawEnd = lineEnd
		if (newline === -1) {
			pos = input.length
			break
		}
		const next = newline + 1
		if (quoteLineStart(input, next) === null) {
			pos = newline
			break
		}
		pos = next
	}
	return { content: lines.join("\n"), next: pos, rawEnd }
}

function canOpen(
	input: string,
	index: number,
	marker: string,
	length: number,
	rangeStart: number,
): boolean {
	const previous = index === rangeStart ? undefined : input[index - 1]
	if (previous !== undefined) {
		if (/[\p{L}\p{N}_*~|]/u.test(previous)) return false
		if (/[*_~]/u.test(marker[0]!) && previous === "/") return false
	}
	const next = input[index + length]
	if (next === undefined || /\s/u.test(next)) return false
	if (marker === "**" || marker === "__") {
		if (/[*~|_]/u.test(next)) return false
		if (next === "/") return false
	} else {
		if (/[*~|_]/u.test(next)) return false
		if (/[*_~]/u.test(marker[0]!) && next === "/") return false
	}
	return true
}

function canClose(input: string, index: number, stop: StopMarker, produced: string): boolean {
	const last = produced.at(-1)
	if (last === undefined || /\s/u.test(last)) return false
	if (last === stop.marker[0]) return false
	const afterIndex = index + stop.marker.length
	const after = input[afterIndex]
	if (after !== undefined) {
		if (/[\p{L}\p{N}_]/u.test(after)) return false
		if (EXTENSION_PATTERN.test(input.slice(afterIndex))) return false
		if (/[*~|_]/u.test(after) && !stop.nested) return false
	}
	if (/[*_~]/u.test(stop.marker[0]!)) {
		if (input[index - 1] === "/" || after === "/") return false
	}
	return true
}

function isDunderIdentifier(input: string, index: number): boolean {
	const match = DUNDER_PATTERN.exec(input.slice(index, index + 160))
	if (!match) return false
	if (!CODE_DUNDERS.has(match[1]!.toLowerCase())) return false
	const after = input[index + match[0].length]
	return after === undefined || !/[\p{L}\p{N}_]/u.test(after)
}

function hasUnmatchedSpoilerCloser(input: string, from: number): boolean {
	let pending = false
	let position = from
	while (position < input.length) {
		const index = input.indexOf("||", position)
		if (index === -1) break
		const previous = input[index - 1]
		const next = input[index + 2]
		const canOpenToken =
			(previous === undefined || !/[\p{L}\p{N}_*~|]/u.test(previous)) &&
			next !== undefined &&
			!/\s/u.test(next)
		const closerLike = previous !== undefined && !/\s/u.test(previous)
		if (pending) {
			pending = false
		} else if (!canOpenToken && closerLike) {
			return true
		} else if (canOpenToken) {
			pending = true
		}
		position = index + 2
	}
	return false
}

function spoilerCloseBoundaryOk(input: string, index: number, nested: boolean): boolean {
	const afterIndex = index + 2
	const after = input[afterIndex]
	if (after !== undefined) {
		if (/[\p{L}\p{N}_|]/u.test(after)) return false
		if (EXTENSION_PATTERN.test(input.slice(afterIndex))) return false
		if (/[*~_]/u.test(after) && !nested) return false
	}
	return true
}

function findSpoilerClose(input: string, openIndex: number, nested: boolean): number | null {
	let candidate = input.indexOf("||", openIndex + 2)
	while (candidate !== -1) {
		const raw = input.slice(openIndex + 2, candidate)
		if (
			raw.trim().length > 0 &&
			spoilerCloseBoundaryOk(input, candidate, nested) &&
			!hasUnmatchedSpoilerCloser(input, candidate + 2)
		) {
			return candidate
		}
		candidate = input.indexOf("||", candidate + 2)
	}
	return null
}

function readAddress(input: string, index: number, stop: StopMarker | undefined): string {
	const match = at(ADDRESS_PATTERN, input, index)
	if (!match) return ""
	const value = match[0]
	if (!stop) return value
	for (let cut = 1; cut <= value.length - stop.marker.length; cut++) {
		if (!value.startsWith(stop.marker, cut)) continue
		const closingIndex = index + cut
		const producedLast = value[cut - 1] ?? ""
		const afterIndex = closingIndex + stop.marker.length
		const after = input[afterIndex]
		if (!producedLast || /\s/u.test(producedLast) || producedLast === stop.marker[0]) continue
		if (after !== undefined) {
			if (/[\p{L}\p{N}_]/u.test(after)) continue
			if (EXTENSION_PATTERN.test(input.slice(afterIndex))) continue
			if (/[*~|_]/u.test(after) && !stop.nested) continue
		}
		return value.slice(0, cut)
	}
	return value
}

function addSpan(out: RangeResult, offset: number, child: InlineResult, marker: string): void {
	if (marker === "***") {
		out.entities.push(new Api.MessageEntityBold({ offset, length: child.text.length }))
		out.entities.push(new Api.MessageEntityItalic({ offset, length: child.text.length }))
	} else if (marker === "___") {
		out.entities.push(new Api.MessageEntityUnderline({ offset, length: child.text.length }))
		out.entities.push(new Api.MessageEntityItalic({ offset, length: child.text.length }))
	} else if (marker === "**") {
		out.entities.push(new Api.MessageEntityBold({ offset, length: child.text.length }))
	} else if (marker === "__") {
		out.entities.push(new Api.MessageEntityUnderline({ offset, length: child.text.length }))
	} else if (marker === "~~" || marker === "~") {
		out.entities.push(new Api.MessageEntityStrike({ offset, length: child.text.length }))
	} else {
		out.entities.push(new Api.MessageEntityItalic({ offset, length: child.text.length }))
	}
	appendResult(out, child, offset)
}

function parseRange(
	input: string,
	start: number,
	stop: StopMarker | undefined,
	context: InlineContext,
	depth: number,
): RangeResult {
	const out: RangeResult = {
		text: "",
		entities: [],
		spoilers: [],
		next: input.length,
		closed: false,
	}
	if (depth > MAX_NESTING) {
		out.text = input.slice(start)
		out.next = input.length
		return out
	}
	let i = start
	while (i < input.length) {
		if (context.work.remaining <= 0) {
			out.text += input.slice(i)
			i = input.length
			break
		}
		context.work.remaining--
		if (stop && input.startsWith(stop.marker, i) && canClose(input, i, stop, out.text)) {
			out.next = i + stop.marker.length
			out.closed = true
			return out
		}

		if (context.allowBlockquotes && (i === 0 || input[i - 1] === "\n")) {
			const contentStart = quoteLineStart(input, i)
			if (contentStart !== null) {
				const block = readQuoteBlock(input, i)
				if (block.content.trim()) {
					const inner = parseFragment(
						block.content,
						{
							allowBlockquotes: false,
							allowLineBlocks: true,
							allowSpoilers: true,
							insideSpan: false,
							inSpoiler: false,
							work: context.work,
						},
						depth + 1,
					)
					if (inner.text.trim()) {
						const offset = out.text.length
						out.entities.push(
							new Api.MessageEntityBlockquote({ offset, length: inner.text.length }),
						)
						appendResult(out, inner, offset)
						i = block.next
						continue
					}
				}
				out.text += input.slice(i, block.rawEnd)
				i = block.rawEnd
				continue
			}
		}

		const lineStart = i === 0 || input[i - 1] === "\n"
		if (lineStart && context.allowLineBlocks) {
			const heading = at(HEADING_PATTERN, input, i)
			if (heading) {
				const newline = input.indexOf("\n", i)
				const lineEnd = newline === -1 ? input.length : newline
				let contentEnd = lineEnd
				while (contentEnd > i && /[ \t]/.test(input[contentEnd - 1] ?? "")) contentEnd--
				const contentStart = i + heading[0].length
				if (contentEnd > contentStart) {
					const inner = parseFragment(
						input.slice(contentStart, contentEnd),
						{
							allowBlockquotes: false,
							allowLineBlocks: false,
							allowSpoilers: true,
							insideSpan: false,
							inSpoiler: false,
							work: context.work,
						},
						depth + 1,
					)
					if (inner.text.length > 0) {
						const offset = out.text.length
						const alreadyBold = inner.entities.some(
							(entity) =>
								entity instanceof Api.MessageEntityBold &&
								entity.offset === 0 &&
								entity.length === inner.text.length,
						)
						if (!alreadyBold) {
							out.entities.push(new Api.MessageEntityBold({ offset, length: inner.text.length }))
						}
						appendResult(out, inner, offset)
						i = lineEnd
						continue
					}
				}
				out.text += input.slice(i, lineEnd)
				i = lineEnd
				continue
			}
			const bullet = at(BULLET_PATTERN, input, i)
			if (bullet) {
				const prefix = /^[ \t]*/.exec(bullet[0])?.[0] ?? ""
				out.text += `${prefix}• `
				i += bullet[0].length
				continue
			}
		}

		const ch = input[i]

		if (ch === "\x60") {
			const fenced = at(FENCED_CODE_PATTERN, input, i)
			if (fenced) {
				const value = fenced[2]!
				const offset = out.text.length
				out.text += value
				out.entities.push(
					new Api.MessageEntityPre({
						offset,
						length: value.length,
						language: fenced[1] ?? "",
					}),
				)
				i += fenced[0].length
				continue
			}
			const inline = at(INLINE_CODE_PATTERN, input, i)
			if (inline) {
				const value = inline[1]!
				const offset = out.text.length
				out.text += value
				out.entities.push(new Api.MessageEntityCode({ offset, length: value.length }))
				i += inline[0].length
				continue
			}
		}

		if (ch === "[") {
			const link = at(LINK_PATTERN, input, i)
			if (
				link &&
				!link[1]!.includes("://") &&
				link[1]!.trim() &&
				!/[\p{Cc}\p{Cf}]/u.test(link[2]!)
			) {
				try {
					const url = new URL(link[2]!)
					if (
						!url.username &&
						!url.password &&
						(link[2]!.match(/\(/g)?.length ?? 0) === (link[2]!.match(/\)/g)?.length ?? 0)
					) {
						const label = link[1]!
						const offset = out.text.length
						out.text += label
						out.entities.push(
							new Api.MessageEntityTextUrl({ offset, length: label.length, url: link[2]! }),
						)
						i += link[0].length
						continue
					}
				} catch {
					/* Keep the original text for a malformed target. */
				}
			}
		}

		if (ch === "h" || ch === "H" || ch === "t" || ch === "T" || ch === "w" || ch === "W") {
			const address = readAddress(input, i, stop)
			if (address) {
				out.text += address
				i += address.length
				continue
			}
		}

		if (context.allowSpoilers && input.startsWith("||", i)) {
			const previous = i === start ? undefined : input[i - 1]
			const boundaryOk = previous === undefined || !/[\p{L}\p{N}_*~|]/u.test(previous)
			if (boundaryOk) {
				const close = findSpoilerClose(input, i, context.insideSpan)
				if (close !== null) {
					const rawContent = input.slice(i + 2, close).trim()
					const content = rawContent.replace(/(?:[ \t]*\|\|[ \t]*)+/gu, " ")
					const inner = parseFragment(
						content,
						{
							allowBlockquotes: false,
							allowLineBlocks: false,
							allowSpoilers: false,
							insideSpan: false,
							inSpoiler: true,
							work: context.work,
						},
						depth + 1,
					)
					if (inner.text.trim()) {
						const offset = out.text.length
						pushSpoiler(out, inner, offset)
						i = close + 2
						continue
					}
				}
			}
		}

		if (!context.allowSpoilers && context.inSpoiler && input.startsWith("||", i)) {
			i += 2
			continue
		}

		if (ch === "*" || ch === "_" || ch === "~") {
			let run = 0
			while (input[i + run] === ch) run++
			let marker: string | null = null
			let openLength = 0
			if (ch === "~") {
				if (run === 2) {
					marker = "~~"
					openLength = 2
				} else if (run === 1) {
					marker = "~"
					openLength = 1
				}
			} else if (run === 3) {
				marker = ch.repeat(3)
				openLength = 3
			} else if (run === 2) {
				marker = ch.repeat(2)
				openLength = 2
			} else if (run === 1) {
				marker = ch
				openLength = 1
			}
			if (
				marker &&
				(!stop || marker !== stop.marker) &&
				!(marker === "__" && isDunderIdentifier(input, i)) &&
				canOpen(input, i, marker, openLength, start) &&
				depth < MAX_NESTING
			) {
				const child = parseRange(
					input,
					i + openLength,
					{ marker, kind: "emphasis", nested: context.insideSpan },
					{
						allowBlockquotes: false,
						allowLineBlocks: false,
						allowSpoilers: context.allowSpoilers && !context.inSpoiler,
						insideSpan: true,
						inSpoiler: context.inSpoiler,
						work: context.work,
					},
					depth + 1,
				)
				if (child.closed && child.text.length > 0) {
					addSpan(out, out.text.length, child, marker)
					i = child.next
					continue
				}
			}
		}

		out.text += ch
		i++
	}
	out.next = i
	out.closed = !stop
	return out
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
	const context: InlineContext = {
		...TOP_LEVEL,
		work: { remaining: Math.max(4096, input.length * 32) },
	}
	const parsed = parseRange(input, 0, undefined, context, 0)
	const { text, spoilers } = parsed
	const entities = parsed.entities
	if (!text.trim()) return { text, entities: [] as Api.TypeMessageEntity[] }
	if (entities.length > 100) return { text: replaceSpoilers(text, spoilers), entities: [] }
	entities.sort((a, b) => a.offset - b.offset || b.length - a.length)
	return { text, entities }
}
