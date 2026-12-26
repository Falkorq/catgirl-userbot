// Deterministic classifier for spam-bot profiles (NSFW promo and VPN ads).
// The channel/bio checks inspect the linked channel title and profile bio. The
// composite profile check additionally combines the verified display name, live
// channel-discussion comment and account trust facts, requiring all three weak
// signals together so ordinary users stay clear.

const INVISIBLE = /[\u00ad\u200b-\u200f\u2060\ufeff]/gu

function normalize(text: string | null | undefined): string {
	return (text ?? "")
		.normalize("NFKC")
		.replace(INVISIBLE, "")
		.toLowerCase()
		.replaceAll("ё", "е")
		.replace(/\s+/gu, " ")
		.trim()
}

// Explicit adult promo vocabulary. Stems are anchored at a word start and may
// carry Cyrillic endings ("похотливая", "шлюхобот", "разденет").
const NSFW_UNDRESS = String.raw`(?<![\p{L}])разде(?:нет|ну|нешь|нете|нут|нь|ньте|ть|ться|ва(?:ет|ю|ют|й|йте|ть|ться)?)(?![\p{L}])`
// Generic adult topic stems ("хентай арт", "porn art", "дрочильня") are ordinary
// channel words on their own; a channel title is flagged only with a bot suffix
// or a real promo token, and a bio never matches them directly.
const NSFW_GENERIC_STEM = String.raw`(?<![\p{L}])(?:порн|хентай|сиськ|сисек|дроч|porn|hentai)\p{L}*`
const NSFW_GENERIC_STEM_RE = new RegExp(NSFW_GENERIC_STEM, "u")
const NSFW_GENERIC_BOT = String.raw`${NSFW_GENERIC_STEM}\s*[- ]?(?:бот|bot)\p{L}*`
const NSFW_STEMS = new RegExp(
	[
		String.raw`(?<![\p{L}])(?:шлю[хш]|похотлив|мастурб|вебкам|проститут|эскортниц|onlyfans)\p{L}*`,
		NSFW_UNDRESS,
		String.raw`(?<![\p{L}])раздет\p{L}*\s+(?:девушк|девчонк|баб|телок|телк|мужик|парн|фото|видео)\p{L}*`,
		String.raw`(?<![\p{L}])only\s*fans(?![\p{L}])`,
		String.raw`(?<![\p{L}])(?:голых|голые|голая|голую|голой)\s+(?:девушк|девчонк|баб|телок|телк|мамк|фото|видео|слив)\p{L}*`,
		String.raw`(?<![\p{L}])(?:секс|интим|эрот)[- ]?бот\p{L}*`,
		String.raw`(?:18\s*\+|nsfw)[- ]?бот\p{L}*`,
		String.raw`(?<![\p{L}])бот\p{L}*\s*(?:18\s*\+|nsfw)`,
	].join("|"),
	"u",
)

// Bio-only checks are deliberately narrower than channel-title checks: an
// anime fan with "люблю хентай" in a bio is not a spam bot. Unambiguous adult
// promo is matched directly; generic adult words need a real promo/CTA token
// (18+ alone, nsfw, an @handle, "канал"/"чат"/"сайт" or "пишите" are not).
const NSFW_BIO_STRONG = new RegExp(
	[
		String.raw`(?<![\p{L}])(?:шлю[хш]|похотлив|вебкам|проститут|эскортниц|onlyfans)\p{L}*`,
		String.raw`(?<![\p{L}])only\s*fans(?![\p{L}])`,
		NSFW_UNDRESS,
		String.raw`(?<![\p{L}])(?:секс|интим|эрот)[- ]?бот\p{L}*`,
		String.raw`(?<![\p{L}])(?:порн|мастурб|хентай|сиськ|сисек|дроч|porn|hentai|undress)\p{L}*\s*[- ]?бот\p{L}*`,
		String.raw`(?:18\s*\+|nsfw)[- ]?бот\p{L}*`,
		String.raw`(?<![\p{L}])бот\p{L}*\s*(?:18\s*\+|nsfw)`,
	].join("|"),
	"u",
)
const NSFW_BIO_OTHER = new RegExp(
	[
		String.raw`(?<![\p{L}])(?:порн|мастурб|хентай|сиськ|сисек|дроч|porn|hentai|undress)\p{L}*`,
		String.raw`(?<![\p{L}])nudes?(?![\p{L}])`,
		String.raw`(?<![\p{L}])(?:голых|голые|голая|голую|голой)\s+(?:девушк|девчонк|баб|телок|телк|мамк|фото|видео|слив)\p{L}*`,
	].join("|"),
	"u",
)
const NSFW_BIO_PROMO =
	/(?<![\p{L}])(?:бесплатн\p{L}*|попробуй(?:те)?|промокод\p{L}*|переходи(?:те)?|заходи(?:те)?|жми(?:те)?|подпиш\p{L}*|ссылк\p{L}*|t\.me|только\s+для\s+взрослых)(?![\p{L}])|🔞/u

// Softer adult words only count in a channel title with promo context, so a
// normal art or sex-education channel is not flagged by a single stem.
const NSFW_TITLE_EXTRA = new RegExp(
	[
		NSFW_GENERIC_BOT,
		String.raw`(?<![\p{L}])(?:секс|интим|эрот)\p{L}*\s*[- ]?\s*(?:бот|чат|знакомств|видео|фото|услуг|досуг|массаж|игрушк|онлайн|стрим|клуб|шоп)\p{L}*`,
		String.raw`(?<![\p{L}])слив(?![\p{L}])\s+(?:голых|голые|приват|порн|эрот|интим|18\s*\+|девуш|телок|фото|видео)\p{L}*`,
		String.raw`(?<![\p{L}])(?:undress|nudes?)(?![\p{L}])\s*(?:ai|ии|bot|бот|18\s*\+|nsfw)|(?<![\p{L}])(?:ai|ии|bot|бот|18\s*\+|nsfw)[\s-]*(?:undress|nudes?)(?![\p{L}])`,
		String.raw`(?<![\p{L}])sex[- ]?(?:bot|chat|cam|video|dating|porn)\p{L}*`,
	].join("|"),
	"u",
)

const VPN = /(?<![\p{L}\p{N}])(?:vpn|впн)(?![\p{L}\p{N}])/u

// A VPN mention needs a real offer or call to action. Contact handles
// ("пишите @admin"), bare links ("t.me/x") and "ссылка" are normal for VPN
// reviewers, and a month/week duration alone is not an offer.
const VPN_PROMO = new RegExp(
	[
		String.raw`(?<![\p{L}])(?:бесплатн\p{L}*|попробуй(?:те)?|промокод\p{L}*|подписк\p{L}*|подписаться|подпишись|подписывайся|подписывайтесь|тариф\p{L}*|халяв\p{L}*|даром|жми(?:те)?|переходи(?:те)?|заходи(?:те)?|подключайся|подключайтесь)(?![\p{L}])`,
		String.raw`\d+\s*(?:дн\p{L}*|день|сут\p{L}*)`,
	].join("|"),
	"u",
)

/** True when a profile bio alone is unambiguous NSFW or VPN spam promo. */
export function spamBotBio(bio?: string | null): boolean {
	const text = normalize(bio)
	if (!text) return false
	if (NSFW_BIO_STRONG.test(text)) return true
	if (NSFW_BIO_OTHER.test(text) && NSFW_BIO_PROMO.test(text)) return true
	return VPN.test(text) && VPN_PROMO.test(text)
}

/**
 * True when a linked channel title (optionally with the profile bio) matches a
 * spam-bot pattern. A VPN mention needs promo wording in the title or bio:
 * "VPN обсуждение" stays clear while "Byte VPN | попробуй" is flagged.
 */
export function spamBotChannel(title: string, bio?: string | null): boolean {
	const name = normalize(title)
	const about = normalize(bio)
	if (name && (NSFW_STEMS.test(name) || NSFW_TITLE_EXTRA.test(name))) return true
	if (name && NSFW_GENERIC_STEM_RE.test(name) && NSFW_BIO_PROMO.test(name)) return true
	if (name && VPN.test(name) && (VPN_PROMO.test(name) || (!!about && VPN_PROMO.test(about))))
		return true
	return !!about && spamBotBio(about)
}

// Composite profile/comment signals. A strong channel/bio match still wins on
// its own. Otherwise a STRONG AI-like comment (Signal A === 2) + bot-style
// name + profile risk must line up to reach the threshold; weak generic praise
// alone never triggers a composite ban.
export const SPAM_BOT_COMPOSITE_THRESHOLD = 6

// Signal A: AI-like generic comments under channel posts.
// Strong (2): templated anticipation/wait/year phrases. Weak (1): short generic
// praise/anticipation with no concrete personal detail. Questions and ordinary
// chat replies score 0.
const STRONG_COMMENT_PATTERNS = [
	/(?<![\p{L}])(?:ждать|жду|ждем|жди|ждите|подождать|подожди|подождите|подождем|дождаться|дождись|дождитесь|ожидаем|ожидаю|ожидани)\p{L}*[^.!?]{0,60}(?<!\d)20\d{2}(?!\d)/u,
	/(?<!\d)20\d{2}(?!\d)[^.!?]{0,40}(?<![\p{L}])(?:жди|ждите|ждем|жду|ждать|подождать|подожди|подождите|подождем|дождаться|дождись|дождитесь|ожидаем)\p{L}*/u,
	/(?<![\p{L}])(?:как\s+же|так|очень|слишком|целую\s+вечность)\s+долго\s+(?:ждать|ждем|жду|жди|ждите|подождать|дожидаться|дождаться|тянется|придется)/u,
	/(?<![\p{L}])ожидани\p{L}*\s+(?:будет\s+|вышло\s+|получилось\s+|выглядит\s+)?(?:таким\s+|такое\s+|очень\s+|слишком\s+)?долг\p{L}*/u,
	/(?<![\p{L}])(?:скорее|поскорее)\s+бы\s+\p{L}+/u,
	/(?<![\p{L}])ждать\s+с\s+нетерпением/u,
	/(?<![\p{L}])(?:жду|ждем)\s+с\s+нетерпением/u,
	/(?<![\p{L}])с\s+нетерпением\s+(?:жду|ждем|ждать|жди|ждите)/u,
	/(?<![\p{L}])вечность\s+(?:ждать|ждем|жду|подождать|дожидаться|дождаться)/u,
]

const QUESTION_START =
	/^(?:а\s+|ну\s+|и\s+)?(?:кто|что|где|куда|откуда|когда|почему|зачем|сколько|какой|какая|какое|какие|каков|какова|каковы|стоит\s+(?:ли\s+)?(?:смотреть|читать|играть|качать|пробовать|идти|брать|покупать)|можно\s+ли|нужно\s+ли|надо\s+ли|будет\s+ли|будут\s+ли|правда\s+ли|разве|неужели|как\s+(?:ты|вы|он|она|они|оно|это|так|там|тут|у\s+тебя|у\s+вас|тебе|вам|дела|твои|ваши|твой|ваш|с\s+чем|с\s+кем|насчет|по\s+поводу|же\s+(?!долго)))(?![\p{L}])/u

const PRAISE_PATTERNS = [
	/^звучит\s+(?:мило|здорово|круто|классно|отлично|интересно|потрясающе|прекрасно|хорошо|неплохо|мощно|сильно|стильно|модно)$/u,
	/^(?:ну\s+)?наконец[- ]?то$/u,
	/^(?:обязательно\s+(?:посмотрю|гляну|прочитаю|послушаю|поиграю|попробую|схожу|дождусь)|(?:посмотрю|гляну|прочитаю|послушаю|поиграю|попробую)\s+обязательно)$/u,
	/^выглядит\s+(?:потрясающе|круто|отлично|классно|здорово|прекрасно|мило|интересно|невероятно|шикарно|супер|стильно|красиво)$/u,
	/^вот\s+это\s+(?:новость|постер|трейлер|кадр|анонс|выбор|находка|красота|событие|новинка)$/u,
	/^классн(?:ый|ое|ая|ые)\s+(?:постер|трейлер|кадр|анонс|выбор|арт|дизайн|идея|новинка)$/u,
	/^(?:мило|потрясающе|шикарно|невероятно|восхитительно)$/u,
]

/** Signal A score: 2 for AI-like anticipation, 1 for generic praise, 0 otherwise. */
export function spamBotCommentScore(text?: string | null): number {
	const raw = normalize(text)
	if (!raw) return 0
	if (/[?？]/u.test(raw)) return 0
	if (STRONG_COMMENT_PATTERNS.some((pattern) => pattern.test(raw))) return 2
	if (QUESTION_START.test(raw)) return 0
	const core = raw.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")
	if (!core) return 0
	return PRAISE_PATTERNS.some((pattern) => pattern.test(core)) ? 1 : 0
}

// Signal B: plain female first name (or first+last with a listed female first
// name) is the strong bot-style name pattern. Any other plain two-word name is a
// weaker signal; stylized handles, digits, underscores, ALL CAPS and single
// unknown words stay clear. A trailing emoji/symbol suffix (e.g. "Элина 🌸") is
// tolerated and ignored.
const FEMALE_NAMES = new Set(
	`алиса алина элина полина тата анна аня алена александра саша альбина анастасия настя ангелина анжела анжелика анфиса ариана арина агата аглая аида аиша амина анита антонина тоня валентина валерия лера варвара василиса вера вероника виктория вика виолетта влада владислава галина галя глафира дарья даша диана доминика ева евгения екатерина катя есения жанна зинаида злата зоя инга инна ирина ира камила карина каролина кира клавдия кристина ксения ксюша лада лариса лейла лена елена лидия лиза елизавета лилия лилиана лиана лика лина любовь людмила мадина майя маргарита рита марианна марина мария маша мила милана милена мирослава надежда наталья наташа нелли нина ника николь оксана олеся ольга оля пелагея регина римма роза ростислава руслана сабина светлана света серафима снежана софия софья соня станислава стелла таисия тамара таня татьяна ульяна юлиана фаина эвелина элеонора эльвира эльмира эмилия эмма эрика юлия юля яна ярослава ясмина alisa alice alina elina polina tata anna ann anne anastasia nastya alexandra sasha alyona alena albina angelina angela angie anfisa ariana arina agata agatha aglaya aida aisha amina anita antonina tonya valentina valeria lera barbara varvara vasilisa vera veronica veronika victoria viktoria vika violet violetta vladislava galina daria darya dasha diana dominika eva evgenia ekaterina kate katya yesenia esenia zhanna zinaida zlata zoya inga inna irina ira camila kamila karina carolina karolina kira claudia kristina christina ksenia kseniya ksusha lada larisa leila layla lena elena lydia lisa elizabeth elizaveta lilia liliana liana lika lina love lyubov lyudmila madina maya maia margarita rita marianna marina maria mary masha mila milana milena miroslava nadezhda natalia natalya natalie natasha nellie nelly nina nika nicole nikole oksana olesya olga olia olya pelageya regina rimma rosa rose ruslana sabina svetlana sveta serafima snezhana sofia sophia sophie sonya sonia sofya stanislava stella taisia tamara tanya tatiana tatyana juliana uliana ulyana faina evelina eleonora elvira elmira emilia emma erika yuliana julia yulia yulya jana yana yaroslava yasmina avital tamar yael noa shira lior orit rina nadia nadya jessica jennifer ashley emily olivia mia ava isabella charlotte amelia harper evelyn abigail ella scarlett grace chloe lily hannah zoe nora`.split(
		" ",
	),
)

const NAME_WORD = /^\p{Lu}\p{Ll}+(?:-\p{Lu}\p{Ll}+)?$/u
// Only corroborates an already plain display name; never rescues a stylized handle.
const AUTO_USERNAME = /^(?:user|id|acc|tg|anon)\d{5,}$/u

function plainNameWords(firstName?: string | null, lastName?: string | null): string[] | undefined {
	const clean = (value?: string | null) =>
		(value ?? "").normalize("NFKC").trim().replace(/\s+/gu, " ")
	const combined = [clean(firstName), clean(lastName)]
		.filter(Boolean)
		.join(" ")
		.replace(/(?:[\p{S}\p{M}\u200d]|\s)+$/gu, "")
	if (!combined) return
	const words = combined.split(" ")
	if (words.length === 0 || words.length > 2) return
	if (!words.every((word) => NAME_WORD.test(word))) return
	return words
}

/** Signal B score: 2 for a bot-style female name, 1 for other plain first+last names. */
export function spamBotNameScore(
	firstName?: string | null,
	lastName?: string | null,
	username?: string | null,
): number {
	const words = plainNameWords(firstName, lastName)
	if (!words) return 0
	const keys = words.map((word) => word.toLowerCase().replaceAll("ё", "е"))
	const firstParts = keys[0].split("-")
	const listed = FEMALE_NAMES.has(keys[0]) || firstParts.every((part) => FEMALE_NAMES.has(part))
	let score = listed ? 2 : keys.length === 2 ? 1 : 0
	if (score > 0) {
		const handle = normalize(username).replace(/^@/, "")
		if (AUTO_USERNAME.test(handle)) score = Math.min(2, score + 1)
	}
	return score
}

export type SpamBotProfileInput = {
	commentText?: string | null
	firstName?: string | null
	lastName?: string | null
	username?: string | null
	bio?: string | null
	channelTitle?: string | null
	channelAbout?: string | null
	channelPostText?: string | null
	commonChatsCount?: number | null
	premium?: boolean | null
	hasPhoto?: boolean | null
	personalPhoto?: boolean | null
	linkedChannel?: boolean | null
}

/**
 * Composite spam-bot verdict over verified profile facts and the live
 * channel-discussion comment. A strong channel/bio match is always true.
 * Composite requires a STRONG AI-like comment (Signal A === 2); weak generic
 * praise (score 1) never triggers an automatic ban.
 * Composite score = comment (2) + name (Signal B 1..2) + profile risk:
 * +1 non-premium, +1 linked channel, +1 commonChatsCount === 0 (waived when a
 * verified personal photo is present), -1 premium.
 * With the threshold 6:
 * - non-premium + listed female name (2) + strong AI comment (2) + linked
 *   channel marks regardless of commonChatsCount and personal photo (6);
 * - without a linked channel it marks only when commonChatsCount === 0
 *   (2+2+2=6); commonChatsCount >= 1 stays clear (5) as a conservative
 *   limitation against banning real non-premium women on one weak fact;
 * - premium users stay below the threshold in composite (max 5) and are only
 *   marked by an immediate strong channel/bio match.
 */
export function spamBotProfile(input: SpamBotProfileInput): boolean {
	const context = [input.bio, input.channelAbout, input.channelPostText]
		.filter((part): part is string => typeof part === "string" && part.trim().length > 0)
		.join("\n")
	if (spamBotChannel(input.channelTitle ?? "", context)) return true
	const comment = spamBotCommentScore(input.commentText)
	if (comment < 2) return false
	const name = spamBotNameScore(input.firstName, input.lastName, input.username)
	if (name === 0) return false
	const personalPhoto = input.hasPhoto !== false && input.personalPhoto === true
	let risk = input.premium === true ? -1 : 1
	if (input.linkedChannel === true) risk += 1
	// A verified personal photo only offsets the new-account point; it never
	// cancels the linked-channel + non-premium signals.
	if (input.commonChatsCount === 0 && !personalPhoto) risk += 1
	return comment + name + risk >= SPAM_BOT_COMPOSITE_THRESHOLD
}

// Candidate prefilter for the isolated LLM spam-bot judge. It only decides
// whether a comment is worth one short model request; the deterministic rules
// above still run first and win on their own. Ordinary short replies, questions
// and long substantive comments never reach the judge.
const MAX_JUDGE_COMMENT_WORDS = 8
const MAX_JUDGE_COMMENT_CHARS = 100

// Generic praise/anticipation wording. These stems are deliberately narrower
// than a sentiment list: exact template praise is already covered by
// spamBotCommentScore >= 1, while here we only catch short generic compliments
// ("очень красиво", "какой чудесный арт", "очень мило") that a bot may reuse.
const GENERIC_COMMENT_CUE = new RegExp(
	[
		String.raw`(?<![\p{L}])(?:мил|мил(?:о|ый|ая|ое|ые|ого|ому|ым|ыми|ых|еньк\p{L}*|от\p{L}*)|красив\p{L}*|красот\p{L}*|классн\p{L}*|класс(?![\p{L}])|крут(?:о|ой|ая|ое|ые|ого|ому|ым|ыми|ых|ю|як\p{L}*)?|здоров(?:о|ск\p{L}*)?|супер(?:ск\p{L}*)?|потряс\p{L}*|восхит\p{L}*|прекрасн\p{L}*|интересн\p{L}*|обязательн\p{L}*|посмотр\p{L}*|глян\p{L}*|прочита\p{L}*|жд\p{L}*|ожидан\p{L}*|нетерпен\p{L}*|наконец(?![\p{L}])|шикар\p{L}*|невероятн\p{L}*|стильн\p{L}*|чудесн\p{L}*|великолепн\p{L}*|очаровательн\p{L}*|прелестн\p{L}*|няшн\p{L}*|лапочк\p{L}*|лучш\p{L}*|хорош(?:ий|ая|ее|ие|его|ему|им|ими|их)(?![\p{L}])|замечательн\p{L}*|идеальн\p{L}*|волшебн\p{L}*|сказочн\p{L}*|уютн\p{L}*|атмосферн\p{L}*|мощн\p{L}*|нежн\p{L}*|кайф\p{L}*|молодец\p{L}*|красав\p{L}*|шедевр\p{L}*|рекоменд\p{L}*|подпис\p{L}*|вау(?![\p{L}])|топ(?![\p{L}])|огонь(?![\p{L}])|бомба(?![\p{L}]))(?![\p{L}])`,
		String.raw`(?<![\p{L}])(?:beautiful|amazing|awesome|gorgeous|stunning|lovely|perfect|incredible|wonderful|fantastic|great|nice|so\s+good|can'?t\s+wait|looking\s+forward\s+to|so\s+excited|excited|love\s+(?:it|this)|best\s+(?:art|post|anime))(?![\p{L}])`,
	].join("|"),
	"u",
)

// Soft promo/CTA vocabulary in a linked channel or bio. Explicit NSFW/VPN promo
// is already handled by spamBotChannel; these words only make a short comment
// on that channel worth a judge look. Common benign CTAs (bare links, "ссылка
// в описании", "подпишись") are intentionally not listed here.
const SUSPICIOUS_CHANNEL_CONTEXT =
	/(?<![\p{L}])(?:промокод\p{L}*|бесплатн\p{L}*|скидк\p{L}*|заработ\p{L}*|доход\p{L}*|инвест\p{L}*|крипт\p{L}*|казино|ставк\p{L}*|букмекер\p{L}*|переход\p{L}*|заходи\p{L}*|жми(?:те)?(?![\p{L}])|халяв\p{L}*|пиши(?:те)?\s+в\s+лс)(?![\p{L}])/u

function shortJudgeComment(comment: string): boolean {
	return (
		comment.length <= MAX_JUDGE_COMMENT_CHARS &&
		comment.split(" ").filter(Boolean).length <= MAX_JUDGE_COMMENT_WORDS
	)
}

/**
 * Pure prefilter for the isolated LLM judge. True only for a non-empty comment
 * that deterministic spamBotProfile does not already mark, and that matches one
 * of:
 * - spamBotCommentScore >= 1 (strong AI-like anticipation or template praise);
 * - a short (<= 8 words, <= 100 chars), non-question comment with generic
 *   praise/anticipation wording (covers bot-style name + generic short praise);
 * - a short comment on a linked channel whose title/about/post or bio carries
 *   soft promo/CTA vocabulary that the deterministic rules do not flag.
 * Ordinary short chat ("Спасибо", "Привет", "Зайки", "Ураа", "Ебат так
 * быстро?"), questions, concrete remarks and long substantive comments stay
 * non-candidates. Profile-only inputs (no commentText) are never candidates.
 */
export function spamBotJudgeCandidate(input: SpamBotProfileInput): boolean {
	const comment = normalize(input.commentText)
	if (!comment) return false
	if (spamBotProfile(input)) return false
	if (spamBotCommentScore(comment) >= 1) return true
	if (!shortJudgeComment(comment)) return false
	if (!/[?？]/u.test(comment) && GENERIC_COMMENT_CUE.test(comment)) return true
	if (input.linkedChannel === true) {
		const context = normalize(
			[input.channelTitle, input.channelAbout, input.channelPostText, input.bio]
				.filter((part): part is string => typeof part === "string" && part.trim().length > 0)
				.join("\n"),
		)
		if (context && SUSPICIOUS_CHANNEL_CONTEXT.test(context)) return true
	}
	return false
}
