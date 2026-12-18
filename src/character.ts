/** A small, typed set of subjects: no speaker's words, names or instructions in the persona. */
const themes = {
	"сюжетные игры": /сюжетн\p{L}* игр|сюжет в игр/iu,
	кооператив: /кооператив|кооп(?:е|а|ом)?(?:\s|$)/iu,
	"ежедневные задания": /ежедневк|ежедневн\p{L}* задан/iu,
	"инди-игры": /инди[ -]?игр/iu,
	"второстепенные герои": /второстепенн\p{L}* (?:геро|персонаж)/iu,
	аниме: /аним[еэ]/iu,
	"кошачьи мемы": /мем\p{L}* (?:про |с )?кот|кошачь\p{L}* мем/iu,
	саундтреки: /саундтрек|опенинг/iu,
	рок: /(?:^|\s)рок(?:а|ом|е)?(?:$|[\s,.!?])/iu,
	"электронная музыка": /электронн\p{L}* музык/iu,
	рисование: /рисова|рисую|скетч/iu,
	головоломки: /головолом/iu,
	фантастика: /фантастик/iu,
	детективы: /детектив/iu,
	хорроры: /хоррор|ужастик/iu,
} as const
type Subject = keyof typeof themes
type Opinion = { subject: Subject; like: boolean; at: number }
export type Character = {
	curiosity: number
	boredom: number
	fatigue: number
	engagement: number
	afterglow: number
	lastAt: number
	startedAt: number
	opinions: Opinion[]
}
const min = 60_000
const clamp = (value: number) => Math.round(Math.max(0, Math.min(100, value)) * 1000) / 1000
const timed = (n: unknown): number =>
	typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : 0
export function normalizeCharacter(value: unknown): Character {
	const raw = (value && typeof value === "object" ? value : {}) as Partial<Character>
	const score = (x: unknown, fallback: number) =>
		typeof x === "number" && Number.isFinite(x) ? clamp(x) : fallback
	return {
		curiosity: score(raw.curiosity, 52),
		boredom: score(raw.boredom, 20),
		fatigue: score(raw.fatigue, 12),
		engagement: score(raw.engagement, 45),
		afterglow: score(raw.afterglow, 50),
		lastAt: timed(raw.lastAt),
		startedAt: timed(raw.startedAt),
		opinions: Array.isArray(raw.opinions)
			? raw.opinions
					.filter(
						(e) =>
							e &&
							typeof e.subject === "string" &&
							Object.hasOwn(themes, e.subject) &&
							typeof e.like === "boolean" &&
							timed(e.at) > 0,
					)
					.slice(-24)
					.map(({ subject, like, at }) => ({ subject, like, at }))
			: [],
	}
}
export function localHour(date: Date): number {
	return new Date(date.getTime() + 3 * 60 * min).getUTCHours()
}
export function recoverCharacter(c: Character, elapsed: number) {
	if (elapsed <= 0) return
	const ease = (value: number, neutral: number, minutes: number) =>
		clamp(neutral + (value - neutral) * Math.exp(-elapsed / (minutes * min)))
	c.curiosity = ease(c.curiosity, 52, 60)
	c.boredom = ease(c.boredom, 20, 20)
	c.fatigue = ease(c.fatigue, 12, 35)
	c.engagement = ease(c.engagement, 45, 20)
	c.afterglow = ease(c.afterglow, 50, 80)
}
export function feel(
	c: Character,
	text: string,
	now: Date,
	question: boolean,
	topicMatched: boolean,
) {
	const time = now.getTime()
	if (!c.lastAt || time - c.lastAt > 12 * min || time < c.lastAt) c.startedAt = time
	c.lastAt = time
	const long = time - c.startedAt > 20 * min
	const hour = localHour(now)
	const late = hour < 8 || hour >= 23
	const negative =
		/(?:^|[\s,])(?:отстань|отвали|надоела|не смешно|заткнись)(?=$|[\s,.!?])/iu.test(text) ||
		/(?:^|[,!.]\s*)(?:(?:юки|ну|да|всё|все|спасибо|ахах)\s+)*хватит(?: уже)?(?=$|[,.!…]|\s+(?:спамить|писать|напоминать|доставать|приставать|шутить|об этом)(?!\p{L}))/iu.test(
			text.trim(),
		)
	const laugh = !negative && /ахах|хахах|😂|😹|🤣|спасиб|классн|круто/iu.test(text)
	const short = /^(?:ок|ага|хм+|ясно|угу|понятно|ладно|да|нет)[. ]*$/iu.test(text.trim())
	c.fatigue = clamp(c.fatigue + (long ? 3 : 1) + (late ? 2 : 0))
	c.afterglow = clamp(c.afterglow + (negative ? -10 : laugh ? 7 : 0))
	c.boredom = clamp(c.boredom + (short ? 7 : question || laugh ? -6 : -1))
	c.engagement = clamp(c.engagement + (negative ? -10 : short ? -4 : topicMatched || laugh ? 6 : 2))
	c.curiosity = clamp(c.curiosity + (question ? 6 : short ? -3 : !topicMatched ? 2 : 0))
}
export function noteOwnOpinion(c: Character, delivered: string, now: Date) {
	// Learn from Yuki's delivered first-person statements, never from a user asserting her taste.
	if (/https?:|@|[«»"<>]|(?:^|\n)>|[\x60]/u.test(delivered) || delivered.length > 350) return
	for (const sentence of delivered.split(/[.!;\n]/u)) {
		if (sentence.includes("?")) continue
		// Only learn a clear first-person claim. Negation in another clause
		// does not apply to this one, and disliking an action says little about its object.
		const clause = sentence.trim().split(/,|\s+(?:но|а|хотя|зато)\s+/iu, 1)[0]
		const verb = clause.match(
			/^(?:ну |а |вообще |теперь |вс[её] таки )*(?:я (?:теперь |больше |вс[её]-таки )?(?:не )?(?:люблю|обожаю|терпеть не могу|предпочитаю)|мне (?:теперь |уже |больше )?(?:не )?нрав(?:ится|ятся))\s+/iu,
		)
		if (!verb) continue
		const object = clause.slice(verb[0].length)
		if (/(?:^|\s)(?:не|когда|если|что|как|чтобы|за то|пока|кто)(?!\p{L})/iu.test(object)) continue
		const found = Object.entries(themes).filter(([, re]) => re.test(object))
		if (found.length !== 1) continue
		const subject = found[0][0] as Subject
		const like = !/(?:^|\s)не (?:люблю|нрав|обожаю|предпочитаю)|терпеть не могу/iu.test(verb[0])
		if (c.opinions.findLast((x) => x.subject === subject)?.like !== like) {
			c.opinions.push({ subject, like, at: now.getTime() })
			c.opinions = c.opinions.slice(-24)
		}
	}
}
export function characterHint(c: Character | undefined, text = "") {
	if (!c) return ""
	const feeling =
		c.afterglow < 33
			? "спокойнее, дай человеку пространство"
			: c.fatigue > 65
				? "устала от долгой беседы, можно сделать паузу"
				: c.boredom > 45
					? "тема приелась, можно сменить её или помолчать"
					: c.engagement > 70
						? "увлечена разговором"
						: c.afterglow > 62
							? "осталось хорошее настроение от разговора"
							: c.curiosity > 65
								? "можешь уточнить то, что самой интересно"
								: ""
	const unique = [...new Set(c.opinions.map((x) => x.subject).reverse())]
	const chosen = unique
		.filter(
			(s) => !text || themes[s].test(text) || /тебе нравится|ты любишь|твои вкусы/iu.test(text),
		)
		.slice(0, 2)
	const taste = chosen.map((s) => {
		const history = c.opinions.filter((o) => o.subject === s)
		return (
			(history.length > 1 ? "передумала, теперь " : "") +
			(history.at(-1)?.like ? "нравится " : "не нравится ") +
			s
		)
	})
	return [feeling, ...taste].filter(Boolean).join(", ")
}
