import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
	spamBotBio,
	spamBotChannel,
	spamBotCommentScore,
	spamBotJudgeCandidate,
	spamBotNameScore,
	spamBotProfile,
} from "../spam-bots.js"

describe("spam-bot channel and bio classifier", () => {
	it("catches the confirmed NSFW and VPN screenshot examples", () => {
		for (const [title, bio] of [
			["ИИ РАЗДЕНЕТ 👀", "Эксперт в своей области. Делюсь практическим опытом."],
			["твоя похотливая дырка", ""],
			["Byte VPN | попробуй", "для телефона, ноутбука и планшета"],
			["Byte VPN ⚡ 10 дней бесплатно", "для телефона, ноутбука и планшета"],
		]) {
			assert.equal(spamBotChannel(title, bio), true, `${title} / ${bio}`)
		}
	})

	it("recognizes strongly bounded NSFW promo and VPN promo variants", () => {
		for (const title of [
			"Порно бот",
			"шлюхобот",
			"Шлюхи рядом",
			"AI Undress",
			"Секс-бот",
			"Слив голых фото",
			"OnlyFans 18+",
			"VPN бесплатно",
			"ВПН 10 дней",
			"VPN | промокод внутри",
			"VPN подписка",
			"VPN тариф",
			"Byte VPN — попробуй бесплатно",
			"AI Undress",
			"Undress AI",
			"Undress bot",
			"Nudes 18+",
			"Byte VPN — скидка, переходи t.me/byte",
		]) {
			assert.equal(spamBotChannel(title), true, title)
		}
		for (const bio of [
			"твоя похотливая дырка",
			"порно бот",
			"Byte VPN ⚡ 10 дней бесплатно",
			"VPN безлимит, промокод YUKI",
			"хентай, бесплатно, переходи t.me/x",
			"люблю хентай, жми ссылку",
		]) {
			assert.equal(spamBotBio(bio), true, bio)
		}
	})

	it("requires a real promo/CTA token for soft NSFW bio stems", () => {
		for (const bio of [
			"Мне 18+, люблю хентай и аниме",
			"люблю хентай, @anya",
			"люблю аниме, хентай, 18+",
			"люблю хентай, пишите в лс",
			"NSFW, люблю хентай",
			"люблю хентай, канал про аниме",
			"люблю хентай, чат",
			"люблю хентай, сайт",
			"порно 18+",
			"undress, 18+",
			"nudes, @anya",
		]) {
			assert.equal(spamBotBio(bio), false, bio)
		}
	})

	it("does not flag ordinary channels, artist/tech channels or normal bios", () => {
		for (const [title, bio] of [
			["Nyan канал", "Мой блог об аниме"],
			["Astrea | Аниме Новости", "Мне 18+"],
			["Мой блог об аниме", "18+ студент"],
			["Художник | Арт", "18+ арт"],
			["Python | Разработка", "18+ игры"],
			["NSFW", "NSFW"],
			["VPN обсуждение", "для телефона, ноутбука и планшета"],
			["Как настроить VPN", ""],
			["Про VPN и безопасность", "VPN обсуждение"],
			["Блог о путешествиях", "18+ лет, люблю котиков"],
			["Кулинария", "для телефона, ноутбука и планшета"],
			["Byte VPN", "для телефона, ноутбука и планшета"],
			["Сливки фото", "торт на заказ"],
			["Nudes", "фотограф"],
			["Undress", "театральный блог"],
			["VPN", "25 лет"],
			["VPN и безопасность", "мне 25 лет"],
			["VPN", "люблю VPN и скидки"],
			["Обычный канал", "Эксперт в своей области. Делюсь практическим опытом."],
		] as const) {
			assert.equal(spamBotChannel(title, bio), false, `${title} / ${bio}`)
		}
		for (const bio of [
			"",
			undefined,
			"Мне 18+",
			"18+ студент",
			"18+ игры",
			"18+ арт",
			"художник 18+ арт",
			"Эксперт в своей области. Делюсь практическим опытом.",
			"для телефона, ноутбука и планшета",
			"VPN для телефона, ноутбука и планшета",
			"VPN, 25 лет",
			"Разбираюсь в VPN, 30 лет, пишу код",
			"люблю VPN и скидки",
			"VPN, free",
			"VPN, бонус",
			"VPN trial",
			"люблю секс и рок-н-ролл",
			"люблю хентай и аниме",
			"порно",
			"NSFW",
		]) {
			assert.equal(spamBotBio(bio), false, String(bio))
		}
	})

	it("does not flag normal VPN bloggers or anime/hentai art channels without promo or bot context", () => {
		for (const [title, bio] of [
			["VPN обзор", "Обзоры VPN. Пишите @admin"],
			["Безопасность в сети", "VPN, t.me/x"],
			["Хентай арт", "художник, рисую аниме"],
			["Porn art", "художник, рисую аниме"],
			["Хентай клуб", ""],
			["Дрочильня", ""],
		] as const) {
			assert.equal(spamBotChannel(title, bio), false, `${title} / ${bio}`)
		}
		for (const bio of ["VPN, t.me/x", "Обзоры VPN. Пишите @admin", "люблю VPN, вот ссылка"]) {
			assert.equal(spamBotBio(bio), false, bio)
		}
		for (const title of ["VPN 2 месяца", "VPN 3 недели", "ВПН на месяц"]) {
			assert.equal(spamBotChannel(title), false, title)
		}
	})

	it("still flags generic NSFW stems when paired with a bot or real promo context", () => {
		for (const title of ["Хентай бот", "Porn bot", "Порно бот"]) {
			assert.equal(spamBotChannel(title), true, title)
		}
	})

	it("folds case, ё and invisible characters before matching", () => {
		assert.equal(spamBotChannel("ИИ РАЗДЕ\u200bНЕТ 👀", ""), true)
		assert.equal(spamBotChannel("ТВОЯ ПОХОТЛИВАЯ ДЫРКА"), true)
		assert.equal(spamBotChannel("БИТРИКС ВПН | ПОПРОБУЙ"), true)
		assert.equal(spamBotChannel("Byte\u00a0VPN\t⚡\u00a010\u00a0дней\u00a0бесплатно"), true)
	})
})

describe("composite spam-bot profile classifier", () => {
	it("scores AI-like anticipation comments higher than short generic praise and ignores normal replies", () => {
		for (const [text, score] of [
			["Ждать до 2027 года слишком долго.", 2],
			["Вот это ожидание будет долгим но интересным 2027 жди нас", 2],
			["Как же долго ждать", 2],
			["Скорее бы вышло", 2],
			["Буду ждать с нетерпением", 2],
			["Подождать до 2027 года", 2],
			["Дождаться 2027 года", 2],
			["Дождаться выхода в 2027 году", 2],
			["2027 года дождаться", 2],
			["Звучит мило", 1],
			["Ну наконец-то", 1],
			["Обязательно посмотрю", 1],
			["Выглядит потрясающе", 1],
			["Вот это новость!", 1],
			["Классный постер", 1],
			["Стоит смотреть?", 0],
			["Когда выйдет?", 0],
			["Когда выйдет", 0],
			["Спасибо", 0],
			["Зайки", 0],
			["Ураа", 0],
			["О комменты добавили", 0],
			["Как ты так быстро пишешь", 0],
			["Ебат так быстро?", 0],
			["Мне понравилась рисовка", 0],
			["Я был на море в Сочи", 0],
			["Классный пост", 0],
			["", 0],
		] as const) {
			assert.equal(spamBotCommentScore(text), score, text)
		}
		assert.equal(spamBotCommentScore(undefined), 0)
	})

	it("scores plain female names strong, plain first+last names weak and stylized names clear", () => {
		for (const [firstName, lastName, username, score] of [
			["Элина", "", undefined, 2],
			["Элина", "Мартинова", undefined, 2],
			["Элина Мартинова", "", undefined, 2],
			["Алиса", "", undefined, 2],
			["Полина", "", undefined, 2],
			["Тата", "Магнит", undefined, 2],
			["Avital", "Green", undefined, 2],
			["Анна-Мария", "Смирнова", undefined, 2],
			["Элина 🌸", "", undefined, 2],
			["Элина", "Мартинова 🌸", undefined, 2],
			["Алиса ✨", "", undefined, 2],
			["Иван", "Петров", undefined, 1],
			["Peter", "Parker", undefined, 1],
			["Иван", "Петров", "user1234567", 2],
			["_BeStVoRgJi_", "", undefined, 0],
			["Rocky209", "", undefined, 0],
			["Peter", "", undefined, 0],
			["Eliss", "", undefined, 0],
			["RENSUKE", "", undefined, 0],
			["Элина2", "", undefined, 0],
			["Элина_", "", undefined, 0],
			["Элина 🌸2", "", undefined, 0],
			["ЭЛИНА", "", undefined, 0],
			["Элина 2", "", undefined, 0],
			["", "", undefined, 0],
		] as const) {
			assert.equal(
				spamBotNameScore(firstName, lastName, username),
				score,
				`${firstName} ${lastName} @${username}`,
			)
		}
	})

	it("marks low-trust bots with strong AI anticipation comments even without a linked channel", () => {
		for (const commentText of [
			"Ждать до 2027 года слишком долго.",
			"Вот это ожидание будет долгим но интересным 2027 жди нас",
		]) {
			for (const [firstName, lastName] of [
				["Элина", ""],
				["Элина", "Мартинова"],
			] as const) {
				assert.equal(
					spamBotProfile({
						commentText,
						firstName,
						lastName,
						commonChatsCount: 0,
						premium: false,
						linkedChannel: false,
					}),
					true,
					`${firstName} ${lastName}: ${commentText}`,
				)
			}
		}
	})

	it("marks linked-channel bots with a strong AI comment even when commonChatsCount is 1", () => {
		for (const [firstName, commentText] of [
			["Элина", "Ждать до 2027 года слишком долго."],
			["Алиса", "Ждать до 2027 года слишком долго."],
			["Полина", "Вот это ожидание будет долгим но интересным 2027 жди нас"],
			["Алиса", "Подождать до 2027 года"],
		] as const) {
			for (const commonChatsCount of [0, 1]) {
				for (const personalPhoto of [false, true]) {
					assert.equal(
						spamBotProfile({
							commentText,
							firstName,
							commonChatsCount,
							premium: false,
							linkedChannel: true,
							channelTitle: "Мой канал",
							hasPhoto: personalPhoto,
							personalPhoto,
						}),
						true,
						`${firstName}: ${commentText} / chats=${commonChatsCount} / photo=${personalPhoto}`,
					)
				}
			}
		}
	})

	it("never marks from weak generic praise alone, even for a low-trust listed name with a benign linked channel", () => {
		for (const [firstName, commentText] of [
			["Элина", "Звучит мило"],
			["Алиса", "Звучит мило"],
			["Алиса", "Классный постер"],
			["Полина", "Выглядит потрясающе"],
		] as const) {
			for (const commonChatsCount of [0, 1]) {
				for (const linkedChannel of [false, true]) {
					assert.equal(
						spamBotProfile({
							commentText,
							firstName,
							commonChatsCount,
							premium: false,
							linkedChannel,
							channelTitle: linkedChannel ? "Мой канал" : undefined,
						}),
						false,
						`${firstName}: ${commentText} / chats=${commonChatsCount} / linked=${linkedChannel}`,
					)
				}
			}
		}
	})

	it("keeps no-channel listed names with strong AI comments clear when commonChatsCount is 1", () => {
		for (const [firstName, lastName] of [
			["Элина", ""],
			["Элина", "Мартинова"],
			["Алиса", ""],
			["Полина", ""],
		] as const) {
			for (const commentText of ["Ждать до 2027 года слишком долго.", "Подождать до 2027 года"]) {
				assert.equal(
					spamBotProfile({
						commentText,
						firstName,
						lastName,
						commonChatsCount: 1,
						premium: false,
						linkedChannel: false,
					}),
					false,
					`${firstName} ${lastName}: ${commentText}`,
				)
			}
		}
	})

	it("keeps premium users clear from composite matches unless a strong channel or bio matches", () => {
		for (const commonChatsCount of [0, 1]) {
			for (const linkedChannel of [false, true]) {
				assert.equal(
					spamBotProfile({
						commentText: "Ждать до 2027 года слишком долго.",
						firstName: "Элина",
						lastName: "Мартинова",
						commonChatsCount,
						premium: true,
						linkedChannel,
						channelTitle: linkedChannel ? "Мой канал" : undefined,
					}),
					false,
					`chats=${commonChatsCount} linked=${linkedChannel}`,
				)
			}
		}
		assert.equal(
			spamBotProfile({
				commentText: "Спасибо",
				firstName: "Элина",
				premium: true,
				linkedChannel: true,
				channelTitle: "ИИ РАЗДЕНЕТ 👀",
			}),
			true,
		)
	})

	it("marks strong channel or bio matches immediately through spamBotProfile", () => {
		for (const input of [
			{ channelTitle: "ИИ РАЗДЕНЕТ 👀", commentText: "Спасибо" },
			{
				channelTitle: "Мой канал",
				channelAbout: "хентай, бесплатно, переходи t.me/x",
				commentText: "Спасибо",
			},
			{
				channelTitle: "Мой канал",
				channelPostText: "Byte VPN ⚡ 10 дней бесплатно",
				commentText: "Спасибо",
			},
			{ bio: "твоя похотливая дырка", commentText: "Спасибо" },
		]) {
			assert.equal(spamBotProfile(input), true, JSON.stringify(input))
		}
	})

	it("keeps real users, active chatters, questions and concrete comments clear", () => {
		for (const [label, input] of [
			[
				"premium with many chats",
				{
					firstName: "Элина",
					lastName: "Мартинова",
					commentText: "Ждать до 2027 года слишком долго.",
					commonChatsCount: 24,
					premium: true,
				},
			],
			[
				"no channel generic only",
				{
					firstName: "Элина",
					commentText: "Звучит мило",
					commonChatsCount: 0,
					premium: false,
				},
			],
			[
				"linked channel but high trust",
				{
					firstName: "Полина",
					commentText: "Ждать до 2027 года слишком долго.",
					commonChatsCount: 18,
					premium: true,
					linkedChannel: true,
					channelTitle: "Мой блог",
				},
			],
			[
				"personal photo protects no-channel borderline",
				{
					firstName: "Алиса",
					commentText: "Ждать до 2027 года слишком долго.",
					commonChatsCount: 0,
					premium: false,
					hasPhoto: true,
					personalPhoto: true,
				},
			],
			[
				"benign linked channel generic praise with zero chats",
				{
					firstName: "Алиса",
					commentText: "Звучит мило",
					commonChatsCount: 0,
					premium: false,
					linkedChannel: true,
					channelTitle: "Мой канал",
				},
			],
			[
				"benign linked channel generic praise with one chat",
				{
					firstName: "Элина",
					commentText: "Классный постер",
					commonChatsCount: 1,
					premium: false,
					linkedChannel: true,
					channelTitle: "Мой канал",
				},
			],
			[
				"Eliss chatter",
				{
					firstName: "Eliss",
					commentText: "Ураа",
					commonChatsCount: 0,
					premium: false,
					linkedChannel: true,
					channelTitle: "Airborne Crew",
				},
			],
			[
				"Eliss normal reply",
				{
					firstName: "Eliss",
					commentText: "О комменты добавили",
					commonChatsCount: 0,
					premium: false,
					linkedChannel: true,
					channelTitle: "Airborne Crew",
				},
			],
			[
				"Rocky209",
				{
					firstName: "Rocky209",
					commentText: "Ебат так быстро?",
					commonChatsCount: 0,
					premium: false,
					linkedChannel: true,
					channelTitle: "Airborne Crew",
				},
			],
			[
				"question",
				{
					firstName: "Элина",
					commentText: "Стоит смотреть?",
					commonChatsCount: 0,
					premium: false,
					linkedChannel: true,
				},
			],
			[
				"question when",
				{
					firstName: "Элина",
					commentText: "Когда выйдет?",
					commonChatsCount: 0,
					premium: false,
					linkedChannel: true,
				},
			],
			[
				"thanks",
				{
					firstName: "Элина",
					commentText: "Спасибо",
					commonChatsCount: 0,
					premium: false,
					linkedChannel: true,
				},
			],
			[
				"зайки",
				{
					firstName: "Элина",
					commentText: "Зайки",
					commonChatsCount: 0,
					premium: false,
					linkedChannel: true,
				},
			],
			[
				"concrete personal comment",
				{
					firstName: "Элина",
					commentText: "Мне понравилась рисовка",
					commonChatsCount: 0,
					premium: false,
					linkedChannel: true,
				},
			],
			[
				"plain first+last without channel",
				{
					firstName: "Дмитрий",
					lastName: "Соколов",
					commentText: "Как же долго ждать",
					commonChatsCount: 0,
					premium: false,
				},
			],
			[
				"plain first+last with generic praise and channel",
				{
					firstName: "Дмитрий",
					lastName: "Соколов",
					commentText: "Звучит мило",
					commonChatsCount: 0,
					premium: false,
					linkedChannel: true,
				},
			],
			[
				"normal VPN review channel active user",
				{
					firstName: "Eliss",
					commentText: "Звучит мило",
					commonChatsCount: 0,
					premium: false,
					linkedChannel: true,
					channelTitle: "VPN обзор",
					channelAbout: "Обзоры VPN. Пишите @admin",
					bio: "VPN, t.me/x",
				},
			],
			[
				"normal art channel active user",
				{
					firstName: "Eliss",
					commentText: "Звучит мило",
					commonChatsCount: 0,
					premium: false,
					linkedChannel: true,
					channelTitle: "Хентай арт",
					channelAbout: "художник, рисую аниме",
					bio: "люблю хентай и аниме",
				},
			],
			[
				"stylized name",
				{
					firstName: "_BeStVoRgJi_",
					commentText: "Звучит мило",
					commonChatsCount: 0,
					premium: false,
					linkedChannel: true,
				},
			],
			[
				"premium real user with normal review channel",
				{
					firstName: "Элина",
					commentText: "Ждать до 2027 года слишком долго.",
					commonChatsCount: 14,
					premium: true,
					linkedChannel: true,
					channelTitle: "VPN обзор",
					channelAbout: "Обзоры VPN. Пишите @admin",
				},
			],
		] as const) {
			assert.equal(spamBotProfile(input), false, label)
		}
	})
})

describe("spam-bot judge candidate prefilter", () => {
	const benignChannel = {
		linkedChannel: true,
		channelTitle: "Мой канал",
		channelAbout: "Заметки о сериалах",
		commonChatsCount: 1,
		premium: false,
	} as const

	it("selects strong AI comments, template praise and short generic compliments", () => {
		for (const [label, input] of [
			[
				"strong anticipation",
				{
					commentText: "Ждать до 2027 года слишком долго.",
					firstName: "Алиса",
					linkedChannel: false,
					commonChatsCount: 1,
					premium: false,
				},
			],
			["template praise", { commentText: "Звучит мило" }],
			["generic praise with bot-style name", { commentText: "Очень красиво!", firstName: "Алиса" }],
			[
				"short generic praise on benign linked channel",
				{ commentText: "Звучит мило", firstName: "Алиса", ...benignChannel },
			],
			[
				"generic anticipation with stylized name",
				{ commentText: "Какой чудесный постер, жду", firstName: "_BeStVoRgJi_" },
			],
			[
				"seven-word generic praise on benign linked channel",
				{
					commentText: "Какая прекрасная работа, обязательно посмотрю новую серию",
					firstName: "Алиса",
					...benignChannel,
				},
			],
			[
				"generic praise without channel",
				{
					commentText: "Очень мило и красиво",
					firstName: "Алиса",
					commonChatsCount: 1,
					premium: false,
				},
			],
		] as const) {
			assert.equal(spamBotProfile(input), false, `${label}: deterministic rules stay clear`)
			assert.equal(spamBotJudgeCandidate(input), true, label)
		}
	})

	it("selects a short comment on a linked profile with soft promo vocabulary", () => {
		for (const input of [
			{
				commentText: "Спасибо",
				linkedChannel: true,
				channelTitle: "Промокоды и скидки",
				commonChatsCount: 1,
				premium: false,
			},
			{
				commentText: "Спасибо",
				linkedChannel: true,
				channelTitle: "Мой канал",
				channelAbout: "Бесплатный заработок онлайн",
				commonChatsCount: 1,
				premium: false,
			},
			{
				commentText: "Спасибо",
				linkedChannel: true,
				channelTitle: "Мой канал",
				channelPostText: "Заработок онлайн, пишите в лс",
				commonChatsCount: 1,
				premium: false,
			},
			{
				commentText: "Спасибо",
				linkedChannel: true,
				channelTitle: "Мой канал",
				bio: "промокод в лс",
				commonChatsCount: 1,
				premium: false,
			},
		] as const) {
			assert.equal(spamBotProfile(input), false, JSON.stringify(input))
			assert.equal(spamBotJudgeCandidate(input), true, JSON.stringify(input))
		}
	})

	it("keeps ordinary short chat, questions, concrete remarks and long comments out", () => {
		for (const [label, input] of [
			["thanks", { commentText: "Спасибо", firstName: "Алиса", ...benignChannel }],
			["greeting", { commentText: "Привет", firstName: "Элина", ...benignChannel }],
			["question", { commentText: "Ебат так быстро?", firstName: "Rocky209", ...benignChannel }],
			["zayki", { commentText: "Зайки", firstName: "Элина", ...benignChannel }],
			["uraa", { commentText: "Ураа", firstName: "Алиса", ...benignChannel }],
			[
				"concrete remark",
				{ commentText: "О комменты добавили", firstName: "Алиса", ...benignChannel },
			],
			[
				"concrete art remark",
				{ commentText: "Мне понравилась рисовка", firstName: "Элина", ...benignChannel },
			],
			[
				"ordinary chat",
				{ commentText: "Я был на море в Сочи", firstName: "Алиса", ...benignChannel },
			],
			[
				"thanks on normal channel with a link in bio",
				{
					commentText: "Спасибо",
					firstName: "Eliss",
					linkedChannel: true,
					channelTitle: "VPN обзор",
					channelAbout: "Обзоры VPN. Пишите @admin",
					bio: "VPN, t.me/x",
					commonChatsCount: 0,
					premium: false,
				},
			],
			["question about praise", { commentText: "Почему так красиво?", firstName: "Алиса" }],
			["question about watching", { commentText: "Стоит смотреть?", firstName: "Элина" }],
			["question when", { commentText: "Когда выйдет?", firstName: "Элина" }],
			[
				"long substantive comment",
				{
					commentText:
						"Мне очень понравилась новая рисовка, особенно свет и глаза персонажа, обязательно посмотрю серию в выходные вместе с друзьями",
					firstName: "Алиса",
					...benignChannel,
				},
			],
			[
				"long substantive comment without channel",
				{
					commentText:
						"Давно жду продолжения этой арки, в манге момент с поездом был намного сильнее и эмоциональнее",
					firstName: "Элина",
				},
			],
			[
				"nine-plus-word comment with a praise word",
				{
					commentText:
						"Очень красивая рисовка и музыка, но сюжет в этой серии мне показался скучноватым",
					firstName: "Алиса",
					...benignChannel,
				},
			],
		] as const) {
			assert.equal(spamBotProfile(input), false, label)
			assert.equal(spamBotJudgeCandidate(input), false, label)
		}
	})

	it("never selects profile-only inputs or comments already marked deterministically", () => {
		for (const input of [
			{},
			{ commentText: "", firstName: "Алиса", ...benignChannel },
			{ commentText: "   ", firstName: "Элина" },
			{
				commentText: undefined,
				firstName: "Элина",
				linkedChannel: true,
				channelTitle: "ИИ РАЗДЕНЕТ 👀",
			},
			{
				commentText: "Ждать до 2027 года слишком долго.",
				firstName: "Элина",
				commonChatsCount: 0,
				premium: false,
			},
			{
				commentText: "Звучит мило",
				linkedChannel: true,
				channelTitle: "ИИ РАЗДЕНЕТ 👀",
			},
			{
				commentText: "Звучит мило",
				bio: "твоя похотливая дырка",
			},
		] as const) {
			assert.equal(spamBotJudgeCandidate(input), false, JSON.stringify(input))
		}
	})
})
