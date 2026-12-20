import { Api } from "telegram"

// GramJS defaults to a Markdown parser even for undefined parseMode. Its md2
// implementation also consumes pairs of hyphens, including those inside URLs.
// Only turn complete, unambiguous spans into native UTF-16 Telegram entities.
const inline =
	/(?<![\p{L}\d_*~|])(\*\*|__|~~|\|\||\*|_|~)(?![\s_*~|])([^\n]*?\S)\1(?![\p{L}\d_*~|]|\.\w{1,8}\b)/uy
const address = /(?:https?:\/\/|tg:\/\/|www\.|(?:t|telegram)\.me\/)\S+/iuy
const label = /\[([^\]\n]{1,512})\]\((https?:\/\/(?:[^\s<>()]|\([^\s<>()]*\))+)\)/iuy
const code =
	/\x60\x60\x60([\w.+#-]{0,40})[ \t]*\r?\n([\s\S]+?)\x60\x60\x60|\x60(?!\x60)([^\x60\n]+)\x60/uy
function at(pattern: RegExp, input: string, i: number) {
	pattern.lastIndex = i
	return pattern.exec(input)
}
export function formatTelegramText(input: string) {
	const entities: Api.TypeMessageEntity[] = []
	let text = ""
	for (let i = 0; i < input.length; ) {
		const offset = text.length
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
		if ("*_~|".includes(input[i])) {
			const match = at(inline, input, i)
			if (
				match &&
				!match[2].includes(match[1]) &&
				!/https?:\/\/|www\.|t\.me\/|\x60/u.test(match[2])
			) {
				const marker = match[1],
					value = match[2]
				const entity =
					marker === "||"
						? Api.MessageEntitySpoiler
						: marker.startsWith("~")
							? Api.MessageEntityStrike
							: marker.startsWith("_")
								? Api.MessageEntityItalic
								: Api.MessageEntityBold
				text += value
				entities.push(new entity({ offset, length: value.length }))
				i += match[0].length
				continue
			}
		}
		text += input[i++]
	}
	if (entities.length > 100 || !text.trim()) return { text: input, entities: [] }
	return { text, entities }
}
