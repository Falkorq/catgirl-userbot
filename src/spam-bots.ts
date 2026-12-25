// Deterministic classifier for spam-bot profiles (NSFW promo and VPN ads).
// It inspects only the linked channel title and the profile bio, never the
// comment text or username. The vocabulary is deliberately bounded so ordinary
// age/hobby bios and normal topic channels stay clear.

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
