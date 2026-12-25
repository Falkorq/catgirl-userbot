export interface MentionIdentity {
	id: string
	username?: string
	names: string[]
}

export function normalizeMentionText(text: string): string {
	return text.replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f]/g, "").toLowerCase()
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

export function buildLocalMentionRegexes(patterns: readonly string[]): RegExp[] {
	const seen = new Set<string>()
	const regexes: RegExp[] = []
	for (const raw of patterns) {
		const pattern = normalizeMentionText(String(raw)).trim()
		if (!pattern || pattern.replace(/^@/, "").length < 2 || seen.has(pattern)) continue
		seen.add(pattern)
		try {
			regexes.push(
				new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(pattern)}(?![\\p{L}\\p{N}_])`, "iu"),
			)
		} catch {}
	}
	return regexes
}

export function collectMentionPatterns(params: {
	configuredPatterns: readonly string[]
	groupPatterns?: readonly string[]
	identity?: MentionIdentity
}): string[] {
	const patterns = [
		"юки",
		"юкиии",
		"yuki",
		...params.configuredPatterns,
		...(params.groupPatterns ?? []),
	]
	for (const name of params.identity?.names ?? []) patterns.push(name)
	if (params.identity?.username) patterns.push(`@${params.identity.username}`)
	return patterns
}

export function matchesLocalMention(text: string, patterns: readonly string[]): boolean {
	const normalized = normalizeMentionText(text)
	if (!normalized) return false
	return buildLocalMentionRegexes(patterns).some((regex) => regex.test(normalized))
}

type AddressPart = {
	message?: string
	mentioned?: boolean
	fwdFrom?: unknown
	entities?: readonly { className: string; offset: number; length: number; userId?: unknown }[]
}

// Offsets in Telegram entities and JS strings both count UTF-16 code units.
// Only the address detector gets this view. Quoted text stays in the conversation.
function visibleAddress(part: AddressPart): string {
	if (part.fwdFrom) return ""
	let value = part.message ?? ""
	for (const entity of part.entities ?? []) {
		if (!/^MessageEntity(?:Blockquote|Code|Pre|TextUrl|Url|Email)$/u.test(entity.className))
			continue
		const { offset, length } = entity
		if (offset < 0 || length <= 0 || offset + length > value.length) continue
		value = value.slice(0, offset) + " ".repeat(length) + value.slice(offset + length)
	}
	return value.replace(
		/^[ \t]*>[^\n]*|\x60{3}[\s\S]*?(?:\x60{3}|(?![\s\S]))|\x60[^\x60\n]*\x60|«[^»]*»|“[^”]*”|„[^“]*“|"[^"\n]*"|(?<![\p{L}\p{N}_])'[^'\n]*'(?![\p{L}\p{N}_])|(?:https?:\/\/|tg:\/\/|t\.me\/|www\.)\S+|[\w.+-]+@[\w.-]+\.\w+/gimu,
		(span) => " ".repeat(span.length),
	)
}

/** A real Telegram mention can use a display name different from the account's. */
export function isNativeAddressed(
	part: AddressPart,
	self?: Pick<MentionIdentity, "id" | "username">,
): boolean {
	if (!part.mentioned || part.fwdFrom) return false
	if (!part.message) return true
	const visible = visibleAddress(part)
	const mentions = part.entities?.filter(
		(e) => e.className === "MessageEntityMentionName" || e.className === "MessageEntityMention",
	)
	if (!mentions?.length) return visible === part.message && !!visible.trim()
	return mentions.some((e) => {
		const label = visible.slice(e.offset, e.offset + e.length).trim()
		if (!label) return false
		if (e.className === "MessageEntityMentionName") return !self || String(e.userId) === self.id
		return !self?.username || normalizeMentionText(label) === `@${self.username.toLowerCase()}`
	})
}

// Do not turn a third-person reference into a summons. Keep ambiguous cases,
// explicit handles, custom patterns and questions directed to Yuki herself.
const indirectBefore =
	/(?:^|[^\p{L}])(?:у|для|к|с|со|о|об|от|без|про|как|как (?:те|тебе|вам)|вместо|кроме|возле|насчёт|насчет|наша|где|спроси(?:те)?|позови(?:те)?|передай(?:те)?|скажи(?:те)?|напиши(?:те)?|расскажи(?:те)?\s+(?:про|о|об)|вид(?:ел[аи]?|ели|ишь|ит|им|ите|ят)|вижу|сказал[аи]?|скажу|говор(?:ил[аи]?|ю|ит)|спросил[аи]?|спрошу|спрашивал[аи]?|позвал[аи]?|звал[аи]?|зову|передал[аи]?|передам|люблю|любит|обожаю|обожает|ненавижу|ненавидит|зна(?:ю|ешь|ет|ем|ете|ют)|слышал[аи]?|слышу|слышит|дума(?:ю|ешь|ет|ют))\s+$/iu
const indirectAfter =
	/^\s+(?:(?:вообще|тут|там|тоже|уже|же|сейчас|ещ[её]|это|всегда|не)\s+){0,4}(?:может|умеет|понимает|знает|видит|читает|говорит|пишет|отвечает|молчит|думает|работает|хочет|пойм[её]т|сможет|ответит|написала|говорила|сказала|считает|похожа|такая|бот)(?!\p{L})/iu
const directAfter =
	/^[\s,!?]+(?:ты|вы|тебе|тебя|у тебя|подскажи|скажи|глянь|посмотри|проверь|расскажи|помоги|можешь|думаешь)(?!\p{L})/iu
// A bare name before a short question ("Юки может помочь?", "Юки на
// сервере?") is an address, not third-person gossip. Qualifiers such as
// "а Юки вообще может..." or "а юки ещё не..." keep the third-person reading.
const questionAddressHead = /^(?:а|ну|так)[ ,]+$/iu
const questionAddressTail = /[?？][\s.!…]*$/u
const thirdPersonQualifier = /(?<!\p{L})(?:ещ[её]|уже|вообще|пока|так и|раньше|больше)(?!\p{L})/iu
const directAddressQuestion = (head: string, tail: string) =>
	(head === "" || questionAddressHead.test(head)) &&
	questionAddressTail.test(tail) &&
	!thirdPersonQualifier.test(tail)

/** Use this for both local and SDK matching so a second matcher cannot undo it. */
export function groupAddressText(parts: readonly AddressPart[]): string {
	return parts
		.map((part) =>
			normalizeMentionText(visibleAddress(part)).replace(
				/(?<![\p{L}\p{N}_@])(?:юкиии|юки|yuki)(?![\p{L}\p{N}_])/giu,
				(name: string, at: number, text: string) => {
					const tail = text.slice(at + name.length)
					if (directAfter.test(tail)) return name
					const before = text.slice(0, at)
					const head = before.replace(/^[ \t]+/u, "")
					if (
						/(?:^|\s)(?:пост|ответ|слов[ао]|аватарка|стикер|комментарий|фраза|цитата|сообщение)\s+$/iu.test(
							before,
						) &&
						/^(?:\s*|\s+(?:про|в|уже|мне|тоже|был|снова)(?!\p{L}).*|[.!?]+)$/iu.test(tail.trimEnd())
					)
						return " "
					if (
						/^(?:а |так |ну )?$/u.test(head) &&
						/^\s+(?:(?:ещ[её]|уже|пока|так и)\s+)?(?:не\s+)?(?:на сервере|на впс|в онлайне|в чате|тут вообще)(?=[?!. ]|$)/iu.test(
							tail,
						) &&
						(head !== "" || thirdPersonQualifier.test(tail))
					)
						return " "
					// "вопрос к Юки" is addressed to her, unlike "подошёл к Юки".
					if (/(?:^|[^\p{L}])вопрос(?:ы|ов|ик)?\s+к\s+$/iu.test(before)) return name
					if (directAddressQuestion(head, tail)) {
						if (indirectAfter.test(tail) || indirectBefore.test(before)) return name
					}
					return indirectBefore.test(before) || indirectAfter.test(tail) ? " " : name
				},
			),
		)
		.join("\n")
		.trim()
}
